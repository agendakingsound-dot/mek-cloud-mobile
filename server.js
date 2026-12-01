import crypto from "crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { generateMessageIDV2 } from "@whiskeysockets/baileys";
import { createPool, databaseStatus, ensureSchema } from "./db.js";
import { PostgresAuthStore } from "./auth-store.js";
import { normalizePairingPhone, WhatsAppManager } from "./whatsapp.js";
import { MessageStore, generateRequestId, normalizePhone, phoneToJid } from "./message-store.js";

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
const messageStore = pool ? new MessageStore(pool) : null;
let schemaReady = false;
let whatsappReady = false;
let whatsapp = null;
let pairingInProgress = false;

app.disable("x-powered-by");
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

function publicWhatsAppStatus() {
  if (whatsapp) return whatsapp.getPublicStatus();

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
    return res.status(401).json({ error: "UNAUTHORIZED" });
  }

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
    WHATSAPP_ACCOUNT_MISMATCH: [409, "A sessão pertence a outro número ou não pôde ser confirmada. Use uma nova sessão para parear o número cadastrado."],
  };
  const failure = failures[error.code];
  if (failure) return res.status(failure[0]).json({ error: error.code, message: failure[1] });
  return res.status(500).json({ error: fallback });
}

async function waitForPairingReady(timeoutMs = 15000) {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    if (whatsapp.status === "ACCOUNT_MISMATCH") {
      const error = new Error("WHATSAPP_ACCOUNT_MISMATCH");
      error.code = error.message;
      throw error;
    }
    if (
      whatsapp?.socket &&
      (whatsapp?.qrDataUrl || whatsapp?.status === "QR" || whatsapp?.status === "CONNECTED")
    ) {
      return true;
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  return false;
}

async function bootstrapDatabaseAndWhatsApp() {
  if (!pool) {
    schemaReady = false;
    return;
  }

  try {
    await ensureSchema(pool);
    schemaReady = true;

    if (!whatsappReady) {
      const authStore = new PostgresAuthStore(pool, SESSION_ID);
      whatsapp = new WhatsAppManager(pool, authStore, messageStore, { pairingPhone: PAIRING_PHONE });
      whatsappReady = true;
      await whatsapp.initialize();
    }
  } catch (error) {
    schemaReady = false;
    console.error("[BOOTSTRAP]", error.message);
  }
}

await bootstrapDatabaseAndWhatsApp();

setInterval(() => {
  if (!schemaReady || !whatsappReady) {
    bootstrapDatabaseAndWhatsApp().catch((error) => {
      console.error("[BOOTSTRAP][RETRY]", error.message);
    });
  }
}, 15000).unref();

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

app.get("/api/v1/status", requireApi, (_req, res) => {
  res.json({
    ok: true,
    version: VERSION,
    whatsapp: publicWhatsAppStatus(),
    databaseReady: schemaReady,
    timestamp: new Date().toISOString(),
  });
});

async function sendTextMessage(req, res) {
  if (DRY_RUN_ENABLED) {
    return res.status(409).json({ error: "MEK_DRY_RUN_BLOCKED" });
  }
  if (!schemaReady || !messageStore || !whatsapp) {
    return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  }

  const text = String(req.body?.message || req.body?.text || "").trim();

  if (!text || text.length > 4000) {
    return res.status(400).json({
      error: "INVALID_MESSAGE",
      message: "A mensagem deve conter entre 1 e 4000 caracteres.",
    });
  }

  let phone;
  let requestId;

  try {
    phone = normalizePhone(req.body?.phone);
    requestId = validateRequestId(req.body?.requestId);
  } catch (error) {
    if (error.message === "INVALID_PHONE_NUMBER") {
      return res.status(400).json({ error: "INVALID_PHONE_NUMBER" });
    }
    return res.status(400).json({ error: "INVALID_REQUEST_ID" });
  }

  const remoteJid = phoneToJid(req.body?.phone);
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
    console.error("[MESSAGING][RESERVE]", error.message);
    return res.status(503).json({ ok: false, requestId, error: "MESSAGE_STORE_UNAVAILABLE" });
  }

  if (reservation.duplicate) {
    const previous = reservation.message;
    if (previous.phone !== phone || previous.content !== text) {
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
    console.error("[MESSAGING][SEND]", error.message);
    try { await messageStore.markError(requestId, messageId, error); }
    catch (storeError) { console.error("[MESSAGING][STORE_ERROR]", storeError.message); }
    return res.status(error.code === "WHATSAPP_NOT_CONNECTED" ? 503 : 500).json({
      ok: false,
      requestId,
      error: error.code || "SEND_FAILED",
      message: error.message,
    });
  }

  try {
    const stored = await messageStore.markSent(requestId, messageId, sendResult);
    if (!stored) throw new Error("Reserva da mensagem indisponível.");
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
    console.error("[MESSAGING][CONFIRM]", error.message);
    return res.status(503).json({
      ok: false,
      requestId,
      whatsappMessageId: sendResult.id,
      error: "MESSAGE_STATE_UNAVAILABLE",
    });
  }
}

app.post("/api/v1/messages/text", requireApi, sendTextMessage);
app.post("/api/admin/messages/text", requireAdmin, sendTextMessage);

app.get("/api/v1/messages/:requestId", requireApi, async (req, res) => {
  if (!messageStore) return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  const item = await messageStore.getByRequestId(String(req.params.requestId || ""));
  if (!item) return res.status(404).json({ error: "MESSAGE_NOT_FOUND" });
  res.json({ ok: true, message: item });
});

app.get("/api/v1/messages", requireApi, async (req, res) => {
  if (!messageStore) return res.status(503).json({ error: "MESSAGING_NOT_READY" });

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

function conversationPage(query, defaultLimit) {
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  const before = query.before ?? null;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      (query.limit !== undefined && typeof query.limit !== "string") ||
      (before !== null && (typeof before !== "string" || !/^[1-9]\d{0,18}$/.test(before) ||
        BigInt(before) > 9223372036854775807n))) {
    return null;
  }
  return { limit, before };
}

app.get("/api/admin/conversations", requireAdmin, async (req, res) => {
  if (!schemaReady || !messageStore) return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  const page = conversationPage(req.query, 40);
  const search = req.query.search ?? "";
  if (!page || typeof search !== "string" || search.length > 100) {
    return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
  }

  try {
    res.json(await messageStore.listConversations({ ...page, search: search.trim() }));
  } catch (error) {
    console.error("[CONVERSATIONS][LIST]", error.message);
    res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  }
});

app.get("/api/admin/conversations/:key/messages", requireAdmin, async (req, res) => {
  if (!schemaReady || !messageStore) return res.status(503).json({ error: "MESSAGING_NOT_READY" });
  const page = conversationPage(req.query, 50);
  const key = req.params.key;
  if (!page || !/^(?:phone:[1-9]\d{9,14}|jid:[^\s/\\]{1,145})$/.test(key)) {
    return res.status(400).json({ error: "INVALID_CONVERSATION_QUERY" });
  }

  try {
    res.json(await messageStore.listConversationMessages(key, page));
  } catch (error) {
    console.error("[CONVERSATIONS][MESSAGES]", error.message);
    res.status(503).json({ error: "MESSAGE_STORE_UNAVAILABLE" });
  }
});

app.get("/api/whatsapp/admin-status", requireAdmin, (_req, res) => {
  if (!whatsapp) {
    return res.status(503).json({ error: "WHATSAPP_NOT_READY" });
  }

  res.json(whatsapp.getAdminStatus());
});

app.get("/api/whatsapp/qr", requireAdmin, (_req, res) => {
  if (!whatsapp) {
    return res.status(503).json({ error: "WHATSAPP_NOT_READY" });
  }

  res.json(whatsapp.getQr());
});

app.post("/api/whatsapp/connect", requireAdmin, async (_req, res) => {
  if (!whatsapp) {
    return res.status(503).json({ error: "WHATSAPP_NOT_READY" });
  }

  try {
    res.json(await whatsapp.connect());
  } catch (error) {
    console.error("[WHATSAPP][CONNECT]", error.message);
    whatsappActionError(res, error, "WHATSAPP_CONNECT_FAILED");
  }
});

app.post("/api/whatsapp/pairing-code", requireAdmin, async (req, res) => {
  if (!whatsapp) {
    return res.status(503).json({ error: "WHATSAPP_NOT_READY" });
  }

  let phoneNumber;
  try {
    const input = req.body?.phoneNumber ?? "";
    phoneNumber = normalizePairingPhone(input === "" && PAIRING_PHONE ? PAIRING_PHONE : input);
  } catch {
    return res.status(400).json({
      error: "INVALID_PHONE_NUMBER",
      message: "Informe o DDD e o número brasileiro ou inclua o DDI com + para outro país.",
    });
  }

  if (PAIRING_PHONE && phoneNumber !== PAIRING_PHONE) {
    return res.status(409).json({
      error: "PAIRING_PHONE_MISMATCH",
      message: "Use o número cadastrado neste serviço.",
    });
  }
  if (pairingInProgress) {
    return res.status(409).json({ error: "PAIRING_IN_PROGRESS", message: "Já existe uma solicitação de pareamento em andamento." });
  }
  if (whatsapp.getPublicStatus().connected) {
    return res.status(409).json({
      error: "WHATSAPP_ALREADY_CONNECTED",
      message: "O WhatsApp já está conectado.",
    });
  }

  pairingInProgress = true;
  try {
    await whatsapp.connect();

    const ready = await waitForPairingReady();
    if (whatsapp.getPublicStatus().connected) {
      return res.status(409).json({ error: "WHATSAPP_ALREADY_CONNECTED", message: "O WhatsApp já está conectado." });
    }

    if (!ready || !whatsapp.socket?.requestPairingCode) {
      return res.status(503).json({
        error: "PAIRING_NOT_READY",
        message: "O WhatsApp ainda não ficou pronto para gerar o código. Tente novamente em alguns segundos.",
      });
    }

    const code = await whatsapp.socket.requestPairingCode(phoneNumber);

    console.log(`[WHATSAPP] Código de pareamento solicitado para ${phoneNumber.slice(0, 4)}******`);

    res.json({
      ok: true,
      code,
      phoneNumber,
      expiresSoon: true,
    });
  } catch (error) {
    console.error("[WHATSAPP][PAIRING_CODE]", error.message);
    whatsappActionError(res, error, "PAIRING_CODE_FAILED");
  } finally {
    pairingInProgress = false;
  }
});

app.post("/api/whatsapp/logout", requireAdmin, async (_req, res) => {
  if (!whatsapp) {
    return res.status(503).json({ error: "WHATSAPP_NOT_READY" });
  }

  try {
    res.json(await whatsapp.logoutAndClear());
  } catch (error) {
    console.error("[WHATSAPP][LOGOUT]", error.message);
    whatsappActionError(res, error, "WHATSAPP_LOGOUT_FAILED");
  }
});

app.use("/assets", express.static(fileURLToPath(new URL("./public/assets/", import.meta.url)), { index: false }));

function sendPanel(file, res) {
  res.set("Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(file, { root: publicDirectory });
}

app.get("/", (_req, res) => sendPanel("admin.html", res));
app.get("/conversas", (_req, res) => sendPanel("conversations.html", res));

app.use((_req, res) => {
  res.status(404).json({ error: "NOT_FOUND" });
});

app.listen(PORT, "0.0.0.0", () => {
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
