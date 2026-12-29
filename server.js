import crypto from "crypto";
import { readFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import express from "express";
import { generateMessageIDV2 } from "@whiskeysockets/baileys";
import { createPool, databaseStatus, ensureSchema } from "./db.js";
import { AccountError, PRIMARY_ACCOUNT_ID } from "./accounts-store.js";
import { AccountRegistry } from "./account-registry.js";
import { accountsRouter } from "./accounts-routes.js";
import { normalizePairingPhone } from "./whatsapp.js";
import { generateRequestId, MessageStore, normalizePhone, phoneToJid } from "./message-store.js";
import {
  getInboxConversation, isInboxConversationKey, isInboxCursor, listInboxConversations,
  listInboxConversationLabels, listInboxLabels, setInboxConversationLabel, setInboxConversationsArchived,
} from "./inbox-store.js";
import { OutboundQueue } from "./outbound-queue.js";
import { ensureOperationsSchema } from "./operations-store.js";
import { parseMetaWebhook, verifyMetaWebhookSignature } from "./meta-channels.js";
import { operationsRouter } from "./operations-routes.js";
import { automationRoutes } from "./automation-routes.js";
import { getQuickReplyMedia, listQuickReplies, MAX_QUICK_REPLY_MEDIA_BYTES, removeQuickReplyMedia,
  replaceQuickReplyMedia, setQuickReplyCta } from "./quick-replies.js";
import { normalizeMessageCta } from "./public/assets/message-cta.js";
import { getQuickReplyLinkPreview } from "./quick-reply-link-preview.js";

const app = express();
const { version: VERSION } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const publicDirectory = fileURLToPath(new URL("./public/", import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || "");
const API_TOKEN = String(process.env.API_TOKEN || "");
const SESSION_ID = String(process.env.WHATSAPP_SESSION_ID || "primary");
const configuredPhone = (process.env.WHATSAPP_PHONE_NUMBER || "").trim();
const PAIRING_PHONE = configuredPhone ? normalizePairingPhone(configuredPhone) : null;
const DRY_RUN_ENABLED = /^(1|true|yes|on)$/i.test(
  String(process.env.MEK_DRY_RUN || "").trim()
);
const startedAt = new Date();
const pool = createPool();
const registry = pool ? new AccountRegistry(pool, {
  dryRun: DRY_RUN_ENABLED, ready: () => schemaReady && operationsReady, onInbound: recordWhatsAppLead,
}) : null;
const requestedOutboxAttempts = Number(process.env.MEK_OUTBOX_MAX_ATTEMPTS || 4);
const outbox = pool ? new OutboundQueue(pool, {
  maxAttempts: Number.isInteger(requestedOutboxAttempts) && requestedOutboxAttempts >= 1 && requestedOutboxAttempts <= 10
    ? requestedOutboxAttempts : 4,
  retryDelayMs: 10_000,
  getAccounts: () => [...registry.entries.values()],
  onSent: ({ account, message, sendResult }) => recordOutboundEvent(account, message, sendResult, message.request_id),
}) : null;
let schemaReady = false;
let operationsReady = false;
let refreshing = false;

app.disable("x-powered-by");
app.set("trust proxy", "loopback, linklocal, uniquelocal");
app.get("/webhooks/meta", verifyMetaWebhook);
app.post("/webhooks/meta", express.raw({ type: "application/json", limit: "1mb", inflate: false }), receiveMetaWebhook);
app.use(express.json({ limit: "1mb" }));
app.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});

function uptimeSeconds() {
  return Math.floor((Date.now() - startedAt.getTime()) / 1000);
}

function publicWhatsAppStatus(account = registry?.entries.get(PRIMARY_ACCOUNT_ID)) {
  if (account) return account.whatsappStatus();

  if (DRY_RUN_ENABLED) {
    return {
      status: "DRY_RUN",
      connected: false,
      qrAvailable: false,
      reconnecting: false,
      lastConnectedAt: null,
      dryRun: true,
      socketBlocked: true,
    };
  }

  return {
    status: "INITIALIZING",
    connected: false,
    qrAvailable: false,
    reconnecting: false,
    lastConnectedAt: null,
  };
}

function constantTimeEqual(a, b) {
  const aBuffer = Buffer.from(String(a));
  const bBuffer = Buffer.from(String(b));
  if (aBuffer.length !== bBuffer.length) return false;
  return crypto.timingSafeEqual(aBuffer, bBuffer);
}

async function recordWhatsAppLead(accountId, { phone, whatsappMessageId, content, rawPayload, occurredAt, message }) {
  if (!operationsReady) return;
  const seconds = Number(rawPayload?.messageTimestamp);
  const timestamp = Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= Date.now() + 60_000
    ? new Date(seconds * 1000) : occurredAt;
  const optOut = /^(?:sair|stop|parar|cancelar)[.!]?$/i.test(content?.trim() || "");
  const account = registry.entries.get(accountId);
  if (!account) return;
  const name = String(rawPayload?.pushName || "").slice(0, 120);
  if (/^[1-9]\d{9,14}$/.test(phone || "")) {
    await account.operationsStore.recordInboundLead({ phone, messageId: whatsappMessageId, occurredAt: timestamp, optOut, name });
  }
  if (!message?.customer_id || !whatsappMessageId || optOut || new Date(timestamp).getTime() <= Date.now() - 86400000) return;
  const event = { id: `wa-in:${whatsappMessageId}`, type: "WHATSAPP_MESSAGE_RECEIVED",
    customerId: `mek:${message.customer_id}`, timestamp: new Date(timestamp).toISOString(),
    metadata: { customer: { ...(name ? { name } : {}), ...(phone ? { phone } : {}) },
      message: { text: String(content || "").slice(0, 1500) }, conversationId: message.chat_id,
      ...(message.direction === "INBOUND" && message.id ? { whatsappMessageRowId: String(message.id) } : {}) } };
  await account.automationStore.transaction(async client => {
    await account.automationStore.ingestEvent(event, client);
    const { rowCount: previous } = await client.query(`SELECT 1 FROM mek_whatsapp_messages
      WHERE account_id=$1 AND customer_id=$2 AND id<$3 AND direction='INBOUND' LIMIT 1`,
    [accountId, message.customer_id, message.id]);
    if (!previous) await account.automationStore.ingestEvent({
      ...event, id: `wa-first:${message.customer_id}`, type: "WHATSAPP_FIRST_MESSAGE",
    }, client);
  });
}

function verifyMetaWebhook(req, res) {
  const token = process.env.META_WEBHOOK_VERIFY_TOKEN;
  const { "hub.mode": mode, "hub.verify_token": presented, "hub.challenge": challenge } = req.query;
  if (!token || mode !== "subscribe" || typeof presented !== "string" ||
      typeof challenge !== "string" || !/^\d{1,64}$/.test(challenge) ||
      !constantTimeEqual(presented, token)) return res.sendStatus(403);
  res.set("Cache-Control", "no-store").type("text/plain").send(challenge);
}

async function receiveMetaWebhook(req, res) {
  const signature = req.get("x-hub-signature-256") || "";
  if (!verifyMetaWebhookSignature(req.body, signature, process.env.META_APP_SECRET)) return res.sendStatus(403);
  if (DRY_RUN_ENABLED) return res.sendStatus(200);
  if (!operationsReady || !registry) return res.sendStatus(503);
  let payload;
  try { payload = JSON.parse(req.body.toString("utf8")); } catch { return res.sendStatus(400); }
  try {
    const { messageStore, operationsStore, automationStore } = await registry.get();
    const { messages, receipts } = parseMetaWebhook(payload);
    const active = new Map();
    for (const message of messages) {
      const isWhatsApp = message.channel === "WHATSAPP";
      const expectedId = isWhatsApp ? process.env.META_WHATSAPP_PHONE_NUMBER_ID : process.env.META_PAGE_ID;
      if (!expectedId || message.destinationId !== expectedId) continue;
      const phone = isWhatsApp ? message.sender : null;
      const stored = await messageStore.recordInbound({
        remoteJid: isWhatsApp ? `${message.sender}@s.whatsapp.net` : `${message.sender}@messenger`,
        phone, whatsappMessageId: message.id, messageType: message.type,
        content: message.text, occurredAt: message.timestamp,
        rawPayload: { channel: message.channel, pageId: isWhatsApp ? null : message.destinationId, pushName: message.name },
      });
      if (isWhatsApp) await recordWhatsAppLead(PRIMARY_ACCOUNT_ID, {
        phone, whatsappMessageId: message.id, content: message.text, occurredAt: message.timestamp,
        rawPayload: { pushName: message.name }, message: stored,
      });
      active.set(isWhatsApp ? "whatsappBusiness" : "messenger", expectedId);
    }
    for (const receipt of receipts) {
      if (receipt.destinationId === process.env.META_WHATSAPP_PHONE_NUMBER_ID) {
        await operationsStore.recordReceipt(receipt);
        await automationStore.recordReceipt(receipt);
        active.set("whatsappBusiness", receipt.destinationId);
      }
    }
    for (const [channel, destinationId] of active) await operationsStore.recordChannelActivity(channel, destinationId);
    res.sendStatus(200);
  } catch (error) {
    console.error("[OPERATIONS][WEBHOOK]", error.code || error.name);
    res.sendStatus(503);
  }
}

const rateLimits = new Map();

function limited(req, res, scope, limit) {
  const now = Date.now();
  const key = `${scope}:${req.ip}`;
  if (rateLimits.size >= 2048) {
    for (const [entry, item] of rateLimits) if (item.expires <= now) rateLimits.delete(entry);
    if (rateLimits.size >= 2048 && !rateLimits.has(key)) rateLimits.delete(rateLimits.keys().next().value);
  }
  let item = rateLimits.get(key);
  if (!item || item.expires <= now) {
    item = { count: 0, expires: now + 60_000 };
    rateLimits.set(key, item);
  }
  if (++item.count <= limit) return false;
  res.set("Retry-After", String(Math.ceil((item.expires - now) / 1000))).status(429).json({ error: "RATE_LIMITED" });
  return true;
}

function sensitive(scope, limit) {
  return (req, res, next) => { if (!limited(req, res, scope, limit)) next(); };
}

function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) {
    return res.status(503).json({
      error: "ADMIN_TOKEN_NOT_CONFIGURED",
      message: "Defina ADMIN_TOKEN no Secret Group/Environment da Northflank.",
    });
  }

  const authorization = req.get("authorization") || "";
  const expected = `Bearer ${ADMIN_TOKEN}`;

  if (!constantTimeEqual(authorization, expected)) {
    if (limited(req, res, "admin-auth", 20)) return;
    return res.status(401).json({ error: "UNAUTHORIZED" });
  }

  next();
}

function requireApi(req, res, next) {
  if (!API_TOKEN) {
    return res.status(503).json({
      error: "API_TOKEN_NOT_CONFIGURED",
      message: "Defina API_TOKEN no Secret Group/Environment da Northflank.",
    });
  }

  const authorization = req.get("authorization") || "";
  const expected = `Bearer ${API_TOKEN}`;

  if (!constantTimeEqual(authorization, expected)) {
    if (limited(req, res, "api-auth", 30)) return;
    return res.status(401).json({ error: "UNAUTHORIZED" });
  }

  next();
}

async function selectAccount(req, res, next) {
  if (!schemaReady || !registry) return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  const id = req.get("X-MEK-Account") || PRIMARY_ACCOUNT_ID;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: "INVALID_ACCOUNT" });
  req.mekAccount = await registry.get(id);
  next();
}

function validateRequestId(value) {
  const requestId = String(value || "").trim();
  if (!requestId) return generateRequestId();
  if (requestId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(requestId)) {
    throw new Error("INVALID_REQUEST_ID");
  }
  return requestId;
}

function whatsappActionError(res, error, fallback) {
  const failures = {
    MEK_DRY_RUN_BLOCKED: [409, "A ação está bloqueada enquanto MEK_DRY_RUN estiver habilitado."],
    WHATSAPP_SESSION_LOCKED: [503, "Aguarde a instância ativa liberar a sessão do WhatsApp."],
    WHATSAPP_SESSION_BUSY: [409, "Aguarde o encerramento da sessão atual."],
    WHATSAPP_ACCOUNT_MISMATCH: [409, "Vincule o número cadastrado para reconectar. Para usar outro, escolha Substituir número."],
    WHATSAPP_ACCOUNT_UNVERIFIED: [409, "O WhatsApp ainda não confirmou o número. Tente novamente com código ou QR Code."],
    WHATSAPP_ACCOUNT_NUMBER_IN_USE: [409, "Este número já está associado a outra conta MEK."],
    PAIRING_NOT_READY: [503, "Tente gerar o código novamente ou use o QR Code."],
    PAIRING_IN_PROGRESS: [409, "Já existe uma solicitação de pareamento em andamento."],
  };
  const failure = failures[error.code];
  if (failure) return res.status(failure[0]).json({ error: error.code, message: failure[1] });
  return res.status(500).json({ error: fallback });
}

async function waitForPairingReady(whatsapp, timeoutMs = 15000) {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    if (whatsapp.status === "PAIRING_FAILED" || whatsapp.status === "ACCOUNT_MISMATCH") {
      const reason = whatsapp.lastDisconnectReason;
      if (["WHATSAPP_ACCOUNT_MISMATCH", "WHATSAPP_ACCOUNT_UNVERIFIED", "WHATSAPP_ACCOUNT_NUMBER_IN_USE"].includes(reason)) {
        throw Object.assign(new Error(reason), { code: reason });
      }
      return false;
    }
    if (
      whatsapp?.socket &&
      (whatsapp.qrDataUrl || whatsapp.status === "CONNECTED")
    ) {
      return true;
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  return false;
}

async function bootstrapDatabaseAndWhatsApp() {
  if (!pool || refreshing) return;
  refreshing = true;

  try {
    if (!schemaReady) {
      await ensureSchema(pool, { legacySession: SESSION_ID, legacyPhone: PAIRING_PHONE });
      schemaReady = true;
    }
    if (!operationsReady) {
      try {
        await ensureOperationsSchema(pool);
        operationsReady = true;
      } catch (error) {
        console.error("[OPERATIONS][BOOTSTRAP]", error.code || error.name);
      }
    }

    await registry.refresh();
  } catch (error) {
    console.error("[BOOTSTRAP]", error.code || error.name);
  } finally {
    refreshing = false;
  }
}

await bootstrapDatabaseAndWhatsApp();

setInterval(bootstrapDatabaseAndWhatsApp, 15000).unref();

if (outbox && !DRY_RUN_ENABLED) {
  let dispatching = false;
  setInterval(async () => {
    if (!schemaReady || dispatching) return;
    dispatching = true;
    try { await outbox.dispatch(); }
    catch (error) { console.error("[OUTBOX][DISPATCH]", error.code || error.name); }
    finally { dispatching = false; }
  }, 1000).unref();
}

app.get("/health", async (_req, res) => {
  const database = await databaseStatus(pool);

  res.status(database.connected && schemaReady ? 200 : 503).json({
    service: "MEK Cloud Mobile",
    version: VERSION,
    engine: "ONLINE",
    database,
    schemaReady,
    uptimeSeconds: uptimeSeconds(),
    timestamp: new Date().toISOString(),
  });
});

app.get("/ready", async (_req, res) => {
  const database = await databaseStatus(pool);
  const ready = Boolean(database.connected && schemaReady && operationsReady);
  res.status(ready ? 200 : 503).json({ ready, database: database.connected, schemaReady, operationsReady });
});

app.get("/api/status", async (_req, res) => {
  const database = await databaseStatus(pool);

  res.json({
    name: "MEK Cloud Mobile",
    version: VERSION,
    engine: {
      status: "ONLINE",
      uptimeSeconds: uptimeSeconds(),
    },
    database,
    whatsapp: publicWhatsAppStatus(),
    adminConfigured: Boolean(ADMIN_TOKEN),
    apiConfigured: Boolean(API_TOKEN),
    messagingApi: true,
    pairingCodeSupported: true,
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/v1/status", requireApi, selectAccount, (req, res) => {
  res.json({
    ok: true,
    version: VERSION,
    whatsapp: publicWhatsAppStatus(req.mekAccount),
    databaseReady: schemaReady,
    timestamp: new Date().toISOString(),
  });
});

async function recordOutboundEvent(account, message, sendResult, requestId) {
  if (!message.customer_id) return;
  await account.automationStore.ingestEvent({
    id: `wa-out:${requestId}`, type: "WHATSAPP_NO_RESPONSE",
    customerId: `mek:${message.customer_id}`, timestamp: sendResult.timestamp,
    metadata: { customer: message.phone ? { phone: message.phone } : {}, conversationId: message.chat_id },
  }).catch(error => console.error("[AUTOMATIONS][OUTBOUND_EVENT]", error.code || error.name));
}

async function enqueueAdminText(req, res, requestId, target, content, { quickReplyMedia, quickReplyLinkPreview, cta } = {}) {
  try {
    const queued = await outbox.enqueue({
      accountId: req.mekAccount.id, requestId, content, ...target,
      allowFailover: Boolean(target.conversationId && target.phone),
      quickReplyMedia, quickReplyLinkPreview, cta,
    });
    if (queued.conflict) return res.status(409).json({ ok: false, requestId, error: "REQUEST_ID_CONFLICT" });
    let message = queued.message;
    if (!queued.duplicate) {
      try { message = await outbox.dispatch(message.id) || message; }
      catch (error) { console.error("[OUTBOX][DISPATCH]", error.code || error.name); }
    }
    const waiting = ["PENDING", "PROCESSING", "RETRY_WAIT", "CTA_PENDING"].includes(message.status);
    res.status(queued.duplicate ? 200 : waiting ? 202 : 201).json({
      ok: !["FAILED", "ERROR"].includes(message.status), requestId, duplicate: queued.duplicate,
      status: message.status, whatsappMessageId: message.whatsapp_message_id ?? null,
      phone: message.phone, timestamp: message.sent_at || message.created_at,
      message: { id: message.id, status: message.status, error_code: message.error_code,
        account_id: message.account_id, origin_account_id: message.dispatch_original_account_id,
        conversation_id: message.crm_conversation_id },
    });
  } catch (error) {
    if (["QUICK_REPLY_MEDIA_NOT_FOUND", "QUICK_REPLY_MEDIA_CHANGED"].includes(error.code)) {
      return res.status(409).json({ ok: false, requestId, error: error.code });
    }
    console.error("[OUTBOX][ENQUEUE]", error.code || error.name);
    res.status(503).json({ ok: false, requestId, error: "MESSAGE_STORE_UNAVAILABLE" });
  }
}

async function sendTextMessage(req, res) {
  if (DRY_RUN_ENABLED) {
    return res.status(409).json({ error: "MEK_DRY_RUN_BLOCKED" });
  }
  const { messageStore, manager: whatsapp, initialized, retiring } = req.mekAccount;
  const nativeCta = req.path === "/api/admin/messages/cta-url";
  const admin = nativeCta || req.path === "/api/admin/messages/text";
  if (retiring || (!admin && !initialized)) {
    return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  }

  const text = String(req.body?.message || req.body?.text || "").trim();
  const sharedKey = req.body?.inboxConversationKey;
  const imageId = req.body?.quickReplyMediaId;
  const imageRevision = req.body?.quickReplyMediaRevision;
  const cta = nativeCta ? normalizeMessageCta(req.body?.cta) : null;
  if (nativeCta ? (!cta || req.mekAccount.provider !== "BAILEYS") : req.body?.cta !== undefined) {
    return res.status(400).json({ error: "INVALID_CTA_URL" });
  }
  const preview = admin && !cta && sharedKey !== undefined && req.body?.quickReplyLinkPreview === true;
  let quickReplyMedia;
  if (admin && (imageId !== undefined || imageRevision !== undefined)) {
    if (sharedKey === undefined || req.mekAccount.provider !== "BAILEYS" || !req.mekAccount.sessionId ||
        !databaseIdCursor(imageId) || !validQuickReplyRevision(imageRevision)) {
      return res.status(400).json({ error: "INVALID_QUICK_REPLY_MEDIA" });
    }
    quickReplyMedia = { id: imageId, revision: imageRevision, sessionId: req.mekAccount.sessionId };
  }

  if ((!text && !quickReplyMedia && !cta) || text.length > 4000) {
    return res.status(400).json({
      error: "INVALID_MESSAGE",
      message: "A mensagem deve conter entre 1 e 4000 caracteres.",
    });
  }

  let target;
  let requestId;

  try {
    requestId = validateRequestId(req.body?.requestId);
  } catch (error) {
    return res.status(400).json({ error: "INVALID_REQUEST_ID" });
  }

  const localKey = req.body?.conversationKey;
  if (admin && (sharedKey !== undefined || typeof localKey === "string")) {
    const selected = req.mekAccount;
    const key = sharedKey !== undefined ? sharedKey
      : localKey.startsWith("jid:") ? `account:${selected.id}:${localKey}` : localKey;
    if (!isInboxConversationKey(key)) return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
    const accountIds = sharedKey !== undefined ? await historicalInboxAccountIds() : [selected.id];
    const conversation = await getInboxConversation(pool, { accountIds, key, limit: 1 });
    if (!conversation) return res.status(404).json({ error: "CONVERSATION_NOT_FOUND" });
    const route = conversation.reply_route;
    if (!route || (!route.phone && (route.account_id !== selected.id || route.session_id !== selected.sessionId))) {
      return res.status(409).json({ error: "CONVERSATION_PHONE_UNAVAILABLE" });
    }
    target = {
      conversationId: conversation.key, phone: route.phone,
      remoteJid: route.phone ? phoneToJid("+" + route.phone) : route.remote_jid,
      requiredSessionId: route.session_id,
    };
  } else {
    try {
      target = { phone: normalizePhone(req.body?.phone), remoteJid: phoneToJid(req.body?.phone) };
    } catch {
      return res.status(400).json({ error: "INVALID_PHONE_NUMBER" });
    }
  }
  if (admin) return enqueueAdminText(req, res, requestId, target, text,
    { quickReplyMedia, quickReplyLinkPreview: preview && !quickReplyMedia, cta });
  const { phone, remoteJid } = target;
  const messageId = generateMessageIDV2();
  let reservation;

  try {
    reservation = await messageStore.reserveOutbound({
      requestId,
      phone,
      remoteJid,
      content: text,
      messageId,
    });
  } catch (error) {
    console.error("[MESSAGING][RESERVE]", error.code || error.name);
    return res.status(503).json({ ok: false, requestId, error: "MESSAGE_STORE_UNAVAILABLE" });
  }

  if (reservation.duplicate) {
    const previous = reservation.message;
    if (previous.phone !== phone || (!phone && previous.remote_jid !== remoteJid) || previous.content !== text) {
      return res.status(409).json({ ok: false, requestId, error: "REQUEST_ID_CONFLICT" });
    }
    return res.status(200).json({
      ok: previous.status !== "ERROR",
      duplicate: true,
      requestId,
      message: previous,
    });
  }

  let sendResult;
  try {
    sendResult = await whatsapp.sendText({ remoteJid, text, messageId });
  } catch (error) {
    console.error("[MESSAGING][SEND]", error.code || error.name);
    if (error.code === "WHATSAPP_NOT_CONNECTED") {
      try { await messageStore.markError(requestId, messageId, error); }
      catch (storeError) { console.error("[MESSAGING][STORE_ERROR]", storeError.code || storeError.name); }
      return res.status(503).json({ ok: false, requestId, error: error.code });
    }
    await messageStore.markUnconfirmed(requestId, messageId).catch(() => {});
    return res.status(502).json({ ok: false, requestId, error: "SEND_UNCONFIRMED" });
  }

  try {
    const stored = await messageStore.markSent(requestId, messageId, sendResult);
    if (!stored) throw new Error("Reserva da mensagem indisponível.");
    await recordOutboundEvent(req.mekAccount, stored, sendResult, requestId);
    return res.status(201).json({
      ok: stored.status !== "ERROR",
      duplicate: false,
      requestId,
      whatsappMessageId: sendResult.id,
      phone,
      status: stored.status,
      timestamp: sendResult.timestamp,
    });
  } catch (error) {
    console.error("[MESSAGING][CONFIRM]", error.code || error.name);
    await messageStore.markUnconfirmed(requestId, messageId, true).catch(() => {});
    return res.status(503).json({
      ok: false,
      requestId,
      whatsappMessageId: sendResult.id,
      error: "SENT_BUT_PERSISTENCE_UNCONFIRMED",
    });
  }
}

app.post("/api/v1/messages/text", requireApi, selectAccount, sendTextMessage);
app.post("/api/admin/messages/text", requireAdmin, selectAccount, sendTextMessage);
app.post("/api/admin/messages/cta-url", requireAdmin, selectAccount, sendTextMessage);

app.get("/api/admin/outbox/failures", requireAdmin, async (_req, res) => {
  if (!outbox || !schemaReady) return res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  res.json({ messages: await outbox.listFailures(25) });
});

app.post("/api/admin/outbox/:id/retry", requireAdmin, sensitive("outbox-retry", 12), async (req, res) => {
  if (DRY_RUN_ENABLED) return res.status(409).json({ error: "MEK_DRY_RUN_BLOCKED" });
  if (!outbox || !schemaReady) return res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  if (!databaseIdCursor(req.params.id)) return res.status(400).json({ error: "INVALID_MESSAGE_ID" });
  const queued = await outbox.retryFailed(req.params.id);
  if (!queued) return res.status(409).json({ error: "RETRY_NOT_AVAILABLE" });
  res.status(202).json({ id: queued.id, status: queued.status });
});

app.get("/api/v1/messages/:requestId", requireApi, selectAccount, async (req, res) => {
  const { messageStore } = req.mekAccount;
  const item = await messageStore.getByRequestId(String(req.params.requestId || ""));
  if (!item) return res.status(404).json({ error: "MESSAGE_NOT_FOUND" });
  res.json({ ok: true, message: item });
});

app.get("/api/v1/messages", requireApi, selectAccount, async (req, res) => {
  const { messageStore } = req.mekAccount;

  try {
    const items = await messageStore.list({
      phone: req.query.phone || null,
      direction: req.query.direction || null,
      limit: req.query.limit || 50,
    });
    res.json({ ok: true, count: items.length, messages: items });
  } catch (error) {
    res.status(400).json({ error: error.message || "INVALID_QUERY" });
  }
});

app.get("/api/admin/verify", requireAdmin, (_req, res) => {
  res.json({ ok: true });
});

function conversationPage(query, defaultLimit, validCursor = databaseIdCursor) {
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  const before = query.before ?? null;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      (query.limit !== undefined && typeof query.limit !== "string") ||
      (before !== null && !validCursor(before))) {
    return null;
  }
  return { limit, before };
}

function databaseIdCursor(value) {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

function inboxConnection(row) {
  const entry = registry.entries.get(row.id);
  return entry?.sessionId === row.sessionId ? entry.whatsappStatus() : { status: "DISCONNECTED", connected: false };
}

app.use("/api/admin/inbox", requireAdmin, (_req, res, next) => {
  if (!schemaReady || !registry) return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  next();
});

async function historicalInboxAccountIds() {
  return (await registry.store.list({ includeRetired: true })).map(row => row.id);
}

app.get("/api/admin/inbox/accounts", async (_req, res) => {
  const rows = await registry.store.list({ includeRetired: true });
  const historicalAccounts = rows.map(row => ({ id: row.id, name: row.name, retired: Boolean(row.retiredAt) }));
  res.json({ historicalAccounts, accounts: rows.filter(row => !row.retiredAt).map(row => {
    const { status, connected } = inboxConnection(row);
    return { id: row.id, name: row.name, phone: row.phone, provider: row.provider, status, connected,
      isPrimary: row.id === (registry.defaultAccountId ?? PRIMARY_ACCOUNT_ID) };
  }) });
});

const inboxLabelId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const inboxAccountId = /^[A-Za-z0-9_-]{1,64}$/;
const validQuickReplyRevision = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validInboxAccount = value => typeof value === "string" && inboxAccountId.test(value);

app.get("/api/admin/inbox/quick-replies", async (req, res) => {
  const { accountId } = req.query;
  if (!validInboxAccount(accountId)) {
    return res.status(400).json({ error: "INVALID_ACCOUNT" });
  }
  res.json({ quickReplies: await listQuickReplies(pool, accountId) });
});

app.patch("/api/admin/inbox/quick-replies/:id/cta", sensitive("quick-reply-cta", 15), async (req, res) => {
  const { accountId } = req.query;
  const input = req.body?.cta;
  const cta = normalizeMessageCta(input);
  if (!validInboxAccount(accountId) || !databaseIdCursor(req.params.id) || (input !== null && !cta)) {
    return res.status(400).json({ error: "INVALID_QUICK_REPLY_CTA" });
  }
  const quickReply = await setQuickReplyCta(pool, accountId, req.params.id, cta);
  if (!quickReply) return res.status(404).json({ error: "QUICK_REPLY_NOT_FOUND" });
  res.json({ quickReply });
});

app.post("/api/admin/inbox/quick-replies/link-preview", sensitive("quick-reply-preview", 18), async (req, res) => {
  const { accountId, message } = req.body ?? {};
  if (!validInboxAccount(accountId) || typeof message !== "string" || message.length > 4000) {
    return res.status(400).json({ error: "INVALID_QUICK_REPLY_PREVIEW" });
  }
  res.json({ preview: await getQuickReplyLinkPreview(message) });
});

function quickReplyMediaRoute(req, res, next) {
  if (!validInboxAccount(req.query.accountId) || !databaseIdCursor(req.params.id)) {
    return res.status(400).json({ error: "INVALID_QUICK_REPLY_MEDIA" });
  }
  next();
}

const quickReplyMediaPath = "/api/admin/inbox/quick-replies/:id/media";
const quickReplyImageTypes = ["image/jpeg", "image/png", "image/webp"];
app.get(quickReplyMediaPath, quickReplyMediaRoute, async (req, res) => {
  const { accountId, revision } = req.query;
  if (revision !== undefined && !validQuickReplyRevision(revision)) {
    return res.status(400).json({ error: "INVALID_QUICK_REPLY_MEDIA" });
  }
  const media = await getQuickReplyMedia(pool, accountId, req.params.id);
  if (!media) return res.status(404).json({ error: "QUICK_REPLY_MEDIA_NOT_FOUND" });
  if (revision && revision !== media.sha256) return res.status(409).json({ error: "QUICK_REPLY_MEDIA_CHANGED" });
  res.set("X-Content-Type-Options", "nosniff").type(media.mimeType).send(media.buffer);
});

app.put(quickReplyMediaPath, quickReplyMediaRoute, sensitive("quick-reply-media", 15),
  express.raw({ type: quickReplyImageTypes, limit: MAX_QUICK_REPLY_MEDIA_BYTES, inflate: false }), async (req, res) => {
    const mimeType = req.is(quickReplyImageTypes);
    if (!mimeType || !Buffer.isBuffer(req.body)) return res.status(415).json({ error: "INVALID_QUICK_REPLY_MEDIA" });
    let fileName;
    try { fileName = decodeURIComponent(req.get("X-File-Name") || ""); } catch { /* Use the default filename. */ }
    try {
      const quickReply = await replaceQuickReplyMedia(pool, req.query.accountId, req.params.id,
        { buffer: req.body, mimeType, fileName });
      if (!quickReply) return res.status(404).json({ error: "QUICK_REPLY_MEDIA_NOT_FOUND" });
      res.json({ quickReply });
    } catch (error) {
      if (![400, 413, 415].includes(error.status)) throw error;
      res.status(error.status).json({ error: error.code });
    }
  });

app.delete(quickReplyMediaPath, quickReplyMediaRoute, sensitive("quick-reply-media", 15), async (req, res) => {
  const quickReply = await removeQuickReplyMedia(pool, req.query.accountId, req.params.id);
  if (!quickReply) return res.status(404).json({ error: "QUICK_REPLY_MEDIA_NOT_FOUND" });
  res.json({ quickReply });
});

app.get("/api/admin/inbox/labels", async (req, res) => {
  const filter = req.query.accountId ?? "all";
  if (typeof filter !== "string" || !inboxAccountId.test(filter)) return res.status(400).json({ error:"INVALID_ACCOUNT" });
  const visibleAccountIds = await historicalInboxAccountIds();
  if (filter !== "all" && !visibleAccountIds.includes(filter)) return res.status(404).json({ error:"ACCOUNT_NOT_FOUND" });
  const accountIds = filter === "all" ? visibleAccountIds : [filter];
  res.json(await listInboxLabels(pool,{accountIds,visibleAccountIds}));
});

app.get("/api/admin/inbox/conversations", async (req, res) => {
  const page = conversationPage(req.query, 40, isInboxCursor);
  const search = req.query.search ?? "";
  const filter = req.query.account ?? "all";
  const archiveFlag = req.query.archived ?? "0";
  const originAccountId = req.query.originAccountId || null;
  const rawLabels = req.query.labels ?? "";
  const labelIds = typeof rawLabels === "string" && rawLabels.length <= 3699
    ? [...new Set(rawLabels.split(",").filter(Boolean))] : null;
  if (!page || typeof search !== "string" || search.length > 100 ||
      typeof filter !== "string" || !inboxAccountId.test(filter) ||
      !["0", "1"].includes(archiveFlag) ||
      (originAccountId !== null && (archiveFlag !== "1" || !validInboxAccount(originAccountId))) ||
      !labelIds || labelIds.some(id => !inboxLabelId.test(id))) {
    return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
  }
  try {
    const visibleAccountIds = await historicalInboxAccountIds();
    if ((filter !== "all" && !visibleAccountIds.includes(filter)) ||
        (originAccountId && !visibleAccountIds.includes(originAccountId))) {
      return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
    }
    const accountIds = filter === "all" ? visibleAccountIds : [filter];
    res.json(await listInboxConversations(pool, { ...page, accountIds, visibleAccountIds, search: search.trim(), labelIds,
      archived: archiveFlag === "1", originAccountId }));
  } catch (error) {
    console.error("[INBOX][LIST]", error.code || error.name);
    res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  }
});

app.patch("/api/admin/inbox/conversations/archive", sensitive("conversation-archive", 20), async (req, res) => {
  const { keys, archived } = req.body ?? {};
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100 ||
      !keys.every(isInboxConversationKey) || typeof archived !== "boolean") {
    return res.status(400).json({ error: "INVALID_CONVERSATION_ARCHIVE" });
  }
  const accountIds = await historicalInboxAccountIds();
  res.json(await setInboxConversationsArchived(pool, { keys: [...new Set(keys)], accountIds, archived }));
});

async function inboxLabelConversation(req,res,next) {
  const key = req.params.key;
  if (!isInboxConversationKey(key)) return res.status(400).json({ error:"INVALID_CONVERSATION_QUERY" });
  const accountIds = await historicalInboxAccountIds();
  const conversation = await getInboxConversation(pool,{accountIds,key,limit:1});
  if (!conversation) return res.status(404).json({ error:"CONVERSATION_NOT_FOUND" });
  req.labelConversation = { accountIds,conversation };
  next();
}

app.get("/api/admin/inbox/conversations/:key/labels", inboxLabelConversation, async (req,res) => {
  res.json({ labels:await listInboxConversationLabels(pool,req.labelConversation) });
});

app.patch("/api/admin/inbox/conversations/:key/labels", inboxLabelConversation, async (req,res) => {
  const { accountId,labelId,assigned } = req.body ?? {};
  if (typeof accountId !== "string" || !inboxAccountId.test(accountId) ||
      typeof labelId !== "string" || !inboxLabelId.test(labelId) || typeof assigned !== "boolean") {
    return res.status(400).json({ error:"INVALID_LABEL" });
  }
  const { conversation } = req.labelConversation;
  if (!(await registry.store.list()).some(account => account.id === accountId)) {
    return res.status(404).json({ error:"ACCOUNT_NOT_FOUND" });
  }
  const label = await setInboxConversationLabel(pool,{ accountId,labelId,assigned,conversation,context:registry.entries.get(accountId) });
  if (!label) return res.status(404).json({ error:"LABEL_NOT_AVAILABLE" });
  res.json({ label });
});

app.get("/api/admin/inbox/conversations/:key/messages", async (req, res) => {
  const page = conversationPage(req.query, 50, isInboxCursor);
  const key = req.params.key;
  if (!page || !isInboxConversationKey(key)) return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
  try {
    const accountIds = await historicalInboxAccountIds();
    const result = await getInboxConversation(pool, { ...page, accountIds, key });
    if (!result) return res.status(404).json({ error: "CONVERSATION_NOT_FOUND" });
    if (result.reply_route?.account_id &&
        registry.entries.get(result.reply_route.account_id)?.sessionId !== result.reply_route.session_id) {
      result.reply_route = null;
    }
    if (/^jid:[1-9]\d{3,29}@messenger$/.test(result.conversationKey)) {
      const owner = registry.entries.get(result.ownerAccountId);
      result.messengerReplyAvailable = Boolean(owner && await messengerReplyAllowed(owner, result.conversationKey.slice(4)));
    }
    res.json(result);
  } catch (error) {
    console.error("[INBOX][MESSAGES]", error.code || error.name);
    res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  }
});

app.get("/api/admin/conversations", requireAdmin, selectAccount, async (req, res) => {
  const { messageStore } = req.mekAccount;
  const page = conversationPage(req.query, 40);
  const search = req.query.search ?? "";
  if (!page || typeof search !== "string" || search.length > 100) {
    return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
  }

  try {
    res.json(await messageStore.listConversations({ ...page, search: search.trim() }));
  } catch (error) {
    console.error("[CONVERSATIONS][LIST]", error.code || error.name);
    res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  }
});

const conversationKeyPattern = /^(?:phone:[1-9]\d{9,14}|chat:[1-9]\d{0,17}|jid:[^\s/\\]{1,145})$/;

app.get("/api/admin/conversations/:key/messages", requireAdmin, selectAccount, async (req, res) => {
  const { messageStore } = req.mekAccount;
  const page = conversationPage(req.query, 50);
  const key = req.params.key;
  if (!page || !conversationKeyPattern.test(key)) {
    return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
  }

  try {
    const result = await messageStore.listConversationMessages(key, page);
    if (/^jid:[1-9]\d{3,29}@messenger$/.test(key)) {
      result.messengerReplyAvailable = await messengerReplyAllowed(req.mekAccount, key.slice(4));
    }
    res.json(result);
  } catch (error) {
    console.error("[CONVERSATIONS][MESSAGES]", error.code || error.name);
    res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  }
});

app.get("/api/admin/conversations/:key/messages/:messageId/media", requireAdmin, async (req, res) => {
  if (!schemaReady || !registry) return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  const accountId = req.get("X-MEK-Account") || PRIMARY_ACCOUNT_ID;
  if (!validInboxAccount(accountId)) return res.status(400).json({ error: "INVALID_ACCOUNT" });
  const { key, messageId } = req.params;
  if (!conversationKeyPattern.test(key) || !/^[1-9]\d{0,18}$/.test(messageId) || BigInt(messageId) > 9223372036854775807n) {
    return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
  }
  try {
    if (!(await historicalInboxAccountIds()).includes(accountId)) {
      return res.status(404).json({ error: "ACCOUNT_NOT_FOUND" });
    }
    const messageStore = new MessageStore(pool, { accountId });
    const file = await messageStore.openConversationMedia(key, messageId);
    if (!file) return res.status(404).json({ error: "MEDIA_NOT_FOUND" });
    if (file.media_type === "DOCUMENT") res.attachment(file.file_name || "arquivo");
    res.set({
      "Content-Type": file.mime_type,
      "Content-Length": String(file.size),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    });
    await pipeline(file.stream, res);
  } catch (error) {
    if (res.destroyed) return;
    console.error("[CONVERSATIONS][MEDIA]", error.code || error.name);
    if (res.headersSent) return res.destroy();
    res.status(503).json({ error: "MEDIA_UNAVAILABLE" });
  }
});

async function messengerReplyAllowed({ meta, metaEnv, messageStore }, remoteJid) {
  return !DRY_RUN_ENABLED && meta.getChannelStatus().messenger.status === "CONFIGURED" &&
    await messageStore.hasRecentMessengerInbound(remoteJid, metaEnv.META_PAGE_ID);
}

app.post("/api/admin/messages/messenger", requireAdmin, selectAccount, async (req, res) => {
  if (DRY_RUN_ENABLED) return res.status(409).json({ error: "MEK_DRY_RUN_BLOCKED" });
  const { messageStore, meta } = req.mekAccount;
  const recipient = req.body?.recipient;
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (typeof recipient !== "string" || !/^[1-9]\d{3,29}$/.test(recipient) || !message || [...message].length > 2000) {
    return res.status(400).json({ error: "INVALID_MESSENGER_MESSAGE" });
  }
  let requestId;
  try { requestId = validateRequestId(req.body?.requestId); }
  catch { return res.status(400).json({ error: "INVALID_REQUEST_ID" }); }

  const remoteJid = `${recipient}@messenger`;
  const temporaryId = generateRequestId();
  try {
    const previous = await messageStore.getByRequestId(requestId);
    if (previous) return existingMessengerMessage(res, previous, remoteJid, message);
    if (!await messengerReplyAllowed(req.mekAccount, remoteJid)) return res.status(409).json({ error: "MESSENGER_REPLY_UNAVAILABLE" });
    const reservation = await messageStore.reserveOutbound({
      requestId, phone: null, remoteJid, content: message, messageId: temporaryId,
    });
    if (reservation.duplicate) return existingMessengerMessage(res, reservation.message, remoteJid, message);
    let messageId;
    try {
      ({ messageId } = await meta.sendMessengerText({ recipient, text: message }));
    } catch (error) {
      if (error.uncertain) await messageStore.markUnconfirmed(requestId, temporaryId).catch(() => {});
      else await messageStore.markError(requestId, temporaryId, error);
      const code = error.uncertain ? "MESSENGER_SEND_UNCONFIRMED" : "MESSENGER_SEND_FAILED";
      return res.status(502).json({ error: code, requestId });
    }
    let record;
    try {
      record = await messageStore.markSent(requestId, temporaryId, { channel: "MESSENGER" }, messageId);
      if (!record) throw new Error("MESSENGER_STATE_UNAVAILABLE");
    } catch (error) {
      console.error("[MESSENGER][CONFIRM]", error.code || error.name);
      await messageStore.markUnconfirmed(requestId, temporaryId, true).catch(() => {});
      return res.status(503).json({ error: "SENT_BUT_PERSISTENCE_UNCONFIRMED", requestId });
    }
    res.status(201).json({ ok: true, requestId, status: record.status });
  } catch (error) {
    console.error("[MESSENGER][SEND]", error.code || error.name);
    res.status(503).json({ error: "MESSAGE_STATE_UNAVAILABLE", requestId });
  }
});

function existingMessengerMessage(res, previous, remoteJid, message) {
  if (previous.remote_jid !== remoteJid || previous.content !== message) {
    return res.status(409).json({ error: "REQUEST_ID_CONFLICT" });
  }
  return res.json({ ok: previous.status !== "ERROR", duplicate: true, status: previous.status, message: previous });
}

app.get("/api/whatsapp/admin-status", requireAdmin, selectAccount, (req, res) => {
  res.json(req.mekAccount.manager.getAdminStatus());
});

app.get("/api/whatsapp/qr", requireAdmin, sensitive("qr", 60), selectAccount, (req, res) => {
  res.json(req.mekAccount.manager.getQr());
});

app.post("/api/whatsapp/connect", requireAdmin, sensitive("connect", 12), selectAccount, async (req, res) => {
  if (DRY_RUN_ENABLED) return res.status(409).json({ error: "MEK_DRY_RUN_BLOCKED" });
  let account = req.mekAccount;
  const reconnect = req.body?.reconnect === true;
  const expectedPhone = (reconnect && account.phone) || account.pendingPhone || account.phone;
  if (req.body?.phoneNumber !== undefined) {
    let requested;
    try { requested = normalizePairingPhone(req.body.phoneNumber); }
    catch { return res.status(400).json({ error: "INVALID_PHONE_NUMBER" }); }
    if (expectedPhone && requested !== expectedPhone) return wrongPairingPhone(res);
  }

  try {
    if (reconnect) account = await registry.reconnect(account);
    if (account) account = await registry.recoverPairing(account);
    if (!account) return res.status(409).json({ error: "PAIRING_IN_PROGRESS" });
    res.json(await account.manager.connect());
  } catch (error) {
    console.error("[WHATSAPP][CONNECT]", error.code || error.name);
    whatsappActionError(res, error, "WHATSAPP_CONNECT_FAILED");
  }
});

function wrongPairingPhone(res) {
  return res.status(409).json({
    error: "PAIRING_PHONE_MISMATCH",
    message: "Use o número previsto para esta conta. Para associar outro número, escolha Substituir número.",
  });
}

app.post("/api/whatsapp/pairing-code", requireAdmin, sensitive("pair", 8), selectAccount, async (req, res) => {
  if (DRY_RUN_ENABLED) return res.status(409).json({ error: "MEK_DRY_RUN_BLOCKED" });
  let account = req.mekAccount;
  const pairingPhone = account.pendingPhone || account.phone;

  let phoneNumber;
  try {
    const input = req.body?.phoneNumber ?? "";
    phoneNumber = normalizePairingPhone(input === "" && pairingPhone ? "+" + pairingPhone : input);
  } catch {
    return res.status(400).json({
      error: "INVALID_PHONE_NUMBER",
      message: "Informe o DDD e o número brasileiro ou inclua o DDI com + para outro país.",
    });
  }

  if (pairingPhone && phoneNumber !== pairingPhone) return wrongPairingPhone(res);
  account = await registry.recoverPairing(account);
  if (!account) return res.status(409).json({ error: "PAIRING_IN_PROGRESS" });
  const {manager: whatsapp} = account;
  if (account.retiring || account.pairingInProgress) {
    return res.status(409).json({ error: "PAIRING_IN_PROGRESS", message: "Já existe uma solicitação de pareamento em andamento." });
  }
  if (whatsapp.getPublicStatus().connected) {
    return res.status(409).json({
      error: "WHATSAPP_ALREADY_CONNECTED",
      message: "O WhatsApp já está conectado.",
    });
  }

  account.pairingInProgress = true;
  try {
    await whatsapp.connect();

    const ready = await waitForPairingReady(whatsapp);
    if (whatsapp.getPublicStatus().connected) {
      return res.status(409).json({ error: "WHATSAPP_ALREADY_CONNECTED", message: "O WhatsApp já está conectado." });
    }

    if (!ready || !whatsapp.socket?.requestPairingCode) {
      return res.status(503).json({
        error: "PAIRING_NOT_READY",
        message: "O WhatsApp ainda não ficou pronto para gerar o código. Tente novamente em alguns segundos.",
      });
    }

    const code = await whatsapp.requestPairingCode(phoneNumber);

    res.json({
      ok: true,
      code,
      phoneNumber,
      expiresSoon: true,
    });
  } catch (error) {
    console.error("[WHATSAPP][PAIRING_CODE]", error.code || error.name);
    whatsappActionError(res, error, "PAIRING_CODE_FAILED");
  } finally {
    account.pairingInProgress = false;
  }
});

app.post("/api/whatsapp/logout", requireAdmin, sensitive("logout", 6), selectAccount, async (req, res) => {
  if (DRY_RUN_ENABLED) return res.status(409).json({ error: "MEK_DRY_RUN_BLOCKED" });
  const {manager: whatsapp} = req.mekAccount;

  try {
    res.json(await whatsapp.logoutAndClear());
  } catch (error) {
    console.error("[WHATSAPP][LOGOUT]", error.code || error.name);
    whatsappActionError(res, error, "WHATSAPP_LOGOUT_FAILED");
  }
});

app.use(automationRoutes({ registry, requireAdmin, requireApi, selectAccount,
  ready: () => schemaReady && operationsReady, limitEvents: sensitive("erp-events", 240) }));
app.use("/api/admin", accountsRouter({ registry, requireAdmin, selectAccount, sensitive, ready: () => schemaReady && operationsReady }));
app.use("/api/admin", operationsRouter({
  requireAdmin, ready: () => operationsReady && schemaReady,
  resolveAccount: req => registry.get(req.get("X-MEK-Account") || PRIMARY_ACCOUNT_ID),
  dryRun: DRY_RUN_ENABLED, listAccounts: () => [...registry.entries.values()],
}));

app.use("/assets", express.static(fileURLToPath(new URL("./public/assets/", import.meta.url)), { index: false }));

function sendPanel(file, res) {
  const mediaSources = file === "conversations.html" ? " blob:; media-src 'self' blob:" : "";
  res.set("Content-Security-Policy",
    `default-src 'self'; img-src 'self' data:${mediaSources}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(file, { root: publicDirectory });
}

app.get("/", (_req, res) => sendPanel("admin.html", res));
app.get("/conversas", (_req, res) => sendPanel("conversations.html", res));
app.get("/operacao", (_req, res) => sendPanel("operations.html", res));

app.use((_req, res) => {
  res.status(404).json({ error: "NOT_FOUND" });
});

app.use((error, _req, res, _next) => {
  if (error instanceof AccountError) return res.status(error.status).json({ error: error.code, message: error.message });
  if (error.status === 400 || error.status === 413 || error.status === 415) {
    return res.status(error.status).json({ error: "INVALID_REQUEST_BODY" });
  }
  console.error("[MEK][REQUEST]", error.code || error.name);
  res.status(503).json({ error: "SERVICE_UNAVAILABLE" });
});

app.listen(PORT, "0.0.0.0", error => {
  if (error) {
    console.error("[MEK][LISTEN]", error.code || error.name);
    process.exit(1);
  }
  console.log(`[MEK] Cloud Mobile v${VERSION} online na porta ${PORT}`);
  console.log(`[MEK] DATABASE_URL: ${pool ? "configurada" : "não configurada"}`);
  console.log(`[MEK] ADMIN_TOKEN: ${ADMIN_TOKEN ? "configurado" : "não configurado"}`);
  console.log(`[MEK] API_TOKEN: ${API_TOKEN ? "configurado" : "não configurado"}`);
  console.log("[MEK] Pairing Code: habilitado");
  console.log("[MEK] Messaging API v1: habilitada");
});

async function gracefulShutdown(signal) {
  console.log(`[MEK] Encerrando por ${signal}...`);

  try {
    await pool?.end();
  } catch {}

  process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
