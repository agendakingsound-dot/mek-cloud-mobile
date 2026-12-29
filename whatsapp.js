import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  isHostedLidUser,
  isLidUser,
  jidDecode,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { Agent } from "undici";
import { MAX_MEDIA_BYTES } from "./media-storage.js";
import { extractMessageContent, providerMessageTime, safeWhatsAppMediaUrl } from "./whatsapp-message.js";
import { saveWhatsAppQuickReply } from "./quick-replies.js";

const logger = pino({ level: "silent" });
// A versão incluída no Baileys rc14 recebe 405 antes do QR. Esta revisão foi
// verificada com um socket sem pareamento usando a mesma versão da biblioteca.
const VERIFIED_WEB_VERSION = [2, 3000, 1056491763];
const PAIRING_TIMEOUT_MS = 180_000;
const MAX_RECONNECT_ATTEMPTS = 6;
const RECONNECT_DELAY_MS = 5_000;
const RESTART_DELAY_MS = 250;
const LABEL_CHAT_SERVERS = new Set(["s.whatsapp.net", "c.us", "hosted", "lid", "hosted.lid"]);

function configuredWhatsAppWebVersion() {
  const value = process.env.WHATSAPP_WEB_VERSION?.trim();
  if (!value) return VERIFIED_WEB_VERSION;

  const parts = value.split(".");
  if (parts.length !== 3 || parts.some(part => !/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)))) {
    throw new Error("WHATSAPP_WEB_VERSION deve conter três números separados por ponto.");
  }
  return parts.map(Number);
}

class SimpleCache {
  constructor() {
    this.map = new Map();
  }

  get(key) {
    return this.map.get(key);
  }

  set(key, value) {
    this.map.set(key, value);
    return true;
  }

  del(key) {
    return this.map.delete(key);
  }

  flushAll() {
    this.map.clear();
  }
}

// Mantido fora do socket para evitar loops de retry em reconexões.
const msgRetryCounterCache = new SimpleCache();

function extractStatusCode(error) {
  return (
    error?.output?.statusCode ??
    error?.data?.statusCode ??
    error?.statusCode ??
    null
  );
}

export function normalizePairingPhone(value) {
  if (typeof value !== "string" || !/^\+?[\d\s().-]+$/.test(value.trim())) {
    throw new Error("INVALID_PHONE_NUMBER");
  }

  let digits = value.replace(/\D/g, "");
  if (!value.trim().startsWith("+") && /^\d{10,11}$/.test(digits)) digits = `55${digits}`;
  if (!/^[1-9]\d{9,14}$/.test(digits)) throw new Error("INVALID_PHONE_NUMBER");
  return digits;
}

function getAccountPhone(id) {
  const jid = jidDecode(id);
  if (!jid || !["s.whatsapp.net", "c.us", "hosted"].includes(jid.server)) return null;
  return /^\d+$/.test(jid.user) ? jid.user : null;
}

function pairingError(code, message) {
  return Object.assign(new Error(message), { code });
}

function validProviderLabelId(value) {
  return typeof value === "string" && /^[^\s\x00-\x1f\x7f]{1,128}$/u.test(value);
}

function labelChatJid(value) {
  if (typeof value !== "string" || value.length > 100) return null;
  const jid = jidDecode(value);
  if (!jid || !LABEL_CHAT_SERVERS.has(jid.server) || !/^\d+$/.test(jid.user)) return null;
  return jidNormalizedUser(value);
}

// rc14 assigns the requested phone to creds.me before sending the pairing code.
// A companion code can also set registered before the signed pairing identity arrives.
function isCodePlaceholder(creds) {
  return Boolean(creds.me && creds.me.name === "~" && !creds.account);
}

function hasSignedPairingIdentity(creds) {
  return Boolean(creds.account && creds.me?.id);
}

function verifiedPhone(id) {
  const phone = getAccountPhone(id);
  return phone && /^[1-9]\d{9,14}$/.test(phone) ? phone : null;
}

function registeredPhone(creds) {
  if ((!creds.registered && !hasSignedPairingIdentity(creds)) || isCodePlaceholder(creds)) return null;
  return verifiedPhone(creds.me?.id);
}

// Mascara números/LIDs para que screenshots dos logs não exponham os identificadores completos.
function maskJid(jid) {
  if (!jid) return null;

  const raw = String(jid);
  const at = raw.lastIndexOf("@");

  if (at < 0) {
    const digits = raw.replace(/\D/g, "");
    return digits ? `***${digits.slice(-4)}` : raw;
  }

  const local = raw.slice(0, at);
  const server = raw.slice(at + 1);
  const colon = local.indexOf(":");
  const user = colon >= 0 ? local.slice(0, colon) : local;
  const device = colon >= 0 ? local.slice(colon + 1) : null;
  const suffix = user.length > 4 ? user.slice(-4) : user;

  return `***${suffix}${device ? `:${device}` : ""}@${server}`;
}

function diag(event, payload = {}) {
  if (process.env.MEK_WA_DIAGNOSTICS !== "1") return;
  try {
    console.log(`[WA-DIAG][${event}] ${JSON.stringify(payload)}`);
  } catch {
    console.log(`[WA-DIAG][${event}]`, payload);
  }
}

function summarizeKey(key = {}) {
  return {
    id: key?.id || null,
    fromMe: Boolean(key?.fromMe),
    remoteJid: maskJid(key?.remoteJid),
    remoteJidAlt: maskJid(key?.remoteJidAlt),
    participant: maskJid(key?.participant),
    participantAlt: maskJid(key?.participantAlt),
  };
}

const historyTypes = new Set(["TEXT", "IMAGE", "VIDEO", "DOCUMENT", "AUDIO", "PTT", "STICKER", "CONTACT", "LOCATION"]);
const mediaAgent = new Agent({ connections: 4, headersTimeout: 15000, bodyTimeout: 20000,
  maxResponseSize: MAX_MEDIA_BYTES + 64 * 1024 });

async function openBaileysAttachment(packet, callerSignal) {
  const deadline = AbortSignal.timeout(45000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  signal.throwIfAborted();
  let fault;
  let attachment;
  const dispatcher = {
    dispatch(options, handler) {
      if (signal.aborted || options.method !== "GET" || !safeWhatsAppMediaUrl(options.origin)) {
        handler.onError(signal.aborted ? signal.reason : new Error("WHATSAPP_MEDIA_ORIGIN_BLOCKED"));
        return false;
      }
      let abortRequest;
      let bodyStarted = false;
      const detach = () => { if (abortRequest) signal.removeEventListener("abort", abortRequest); };
      return mediaAgent.dispatch({ ...options, maxRedirections: 0 }, {
        onConnect(abort, context) {
          abortRequest = () => abort(signal.reason);
          handler.onConnect(abort, context);
          if (signal.aborted) abortRequest();
          else signal.addEventListener("abort", abortRequest, { once: true });
        },
        onHeaders(status, ...rest) {
          bodyStarted = status >= 200 && status < 300;
          return handler.onHeaders(status, ...rest);
        },
        onData(chunk) { return handler.onData(chunk); },
        onComplete(trailers) { detach(); handler.onComplete(trailers); },
        onError(error) {
          detach();
          if (!bodyStarted) return handler.onError(error);
          // rc14 pipes the fetch body internally without forwarding its errors.
          // End that source cleanly and propagate the fault on the returned stream.
          fault = error;
          attachment?.destroy(error);
          handler.onComplete([]);
        },
      });
    },
  };
  attachment = await downloadMediaMessage(packet, "stream", { options: { dispatcher } });
  attachment.on("error", () => {});
  if (fault || signal.aborted) {
    attachment.destroy();
    throw fault ?? signal.reason;
  }
  return attachment;
}

function mapDeliveryStatus(status) {
  if (status == null) return null;
  const value = Number(status);
  if (value === 0) return "ERROR";
  if (value === 1) return "PENDING";
  if (value === 2) return "SERVER_ACK";
  if (value === 3) return "DELIVERED";
  if (value === 4) return "READ";
  if (value === 5) return "PLAYED";
  return null;
}

export class WhatsAppManager {
  constructor(pool, authStore, messageStore = null, {
    socketFactory = makeWASocket, pairingPhone = null, pendingPairing = false,
    onSessionConfirmed, pairingTimeoutMs = PAIRING_TIMEOUT_MS,
  } = {}) {
    this.pool = pool;
    this.authStore = authStore;
    this.messageStore = messageStore;
    // Ponto de instrumentação usado pelo teste de segurança do dry-run.
    // Em produção, preserva exatamente a fábrica padrão do Baileys.
    this.socketFactory = socketFactory;
    this.pairingPhone = pairingPhone;
    this.pendingPairing = pendingPairing;
    this.onSessionConfirmed = onSessionConfirmed;
    this.pairingTimeoutMs = pairingTimeoutMs;
    this.socket = null;
    this.socketContext = null;
    this.attempt = null;
    this.connectionAttempt = null;
    this.connectionTransition = null;
    this.openConfirmation = null;
    this.logoutAttempt = null;
    this.generation = 0;
    this.reconnectTimer = null;
    this.pairingTimer = null;
    this.credentialWrites = Promise.resolve();
    this.statusWrites = Promise.resolve();
    this.pendingKeyWrites = new Set();
    this.status = "DISCONNECTED";
    this.phone = null;
    this.displayName = null;
    this.lastConnectedAt = null;
    this.lastDisconnectReason = null;
    this.qrDataUrl = null;
    this.qrGeneratedAt = null;

    // Cache das mensagens recém-enviadas para atender retry de descriptografia.
    this.outboundMessageCache = new Map();
    this.maxOutboundCacheItems = 500;
  }

  cacheOutboundMessage(messageId, content) {
    if (!messageId || !content) return;

    this.outboundMessageCache.set(String(messageId), content);

    while (this.outboundMessageCache.size > this.maxOutboundCacheItems) {
      const oldestKey = this.outboundMessageCache.keys().next().value;
      if (!oldestKey) break;
      this.outboundMessageCache.delete(oldestKey);
    }
  }

  async getMessageForRetry(key) {
    const messageId = String(key?.id || "");
    if (!messageId) return undefined;

    diag("RETRY_REQUEST", summarizeKey(key));

    const cached = this.outboundMessageCache.get(messageId);
    if (cached) {
      diag("RETRY_CACHE_HIT", {
        id: messageId,
        messageKeys: Object.keys(cached || {}),
      });
      return cached;
    }

    if (this.messageStore) {
      try {
        const stored = await this.messageStore.getRetryContentByWhatsAppId(messageId);
        if (stored) {
          this.cacheOutboundMessage(messageId, stored);
          diag("RETRY_DB_HIT", {
            id: messageId,
            messageKeys: Object.keys(stored || {}),
          });
          return stored;
        }
      } catch (error) {
        console.error("[WHATSAPP][RETRY_STORE]", error.code || error.name);
      }
    }

    diag("RETRY_MISS", { id: messageId });
    return undefined;
  }

  async initialize() {
    const hasSession = await this.authStore.hasRegisteredCreds();
    if (hasSession) {
      console.log("[WHATSAPP] Sessão persistente encontrada. Reconectando...");
      try {
        await this.connect();
      } catch (error) {
        if (this.status !== "PAIRING_FAILED") throw error;
      }
    } else {
      await this.setStatus("DISCONNECTED");
    }
  }

  async setStatus(status, extra = {}) {
    this.status = status;
    if (Object.prototype.hasOwnProperty.call(extra, "phone")) this.phone = extra.phone;
    if (Object.prototype.hasOwnProperty.call(extra, "displayName")) this.displayName = extra.displayName;
    if (Object.prototype.hasOwnProperty.call(extra, "lastConnectedAt")) this.lastConnectedAt = extra.lastConnectedAt;
    if (Object.prototype.hasOwnProperty.call(extra, "lastDisconnectReason")) this.lastDisconnectReason = extra.lastDisconnectReason;

    const values = [this.authStore.sessionId, status, this.phone, this.displayName, this.lastConnectedAt, this.lastDisconnectReason];
    this.statusWrites = this.statusWrites.then(async () => {
      try {
        await this.pool.query(
        `INSERT INTO mek_whatsapp_state
          (session_id, status, phone, display_name, last_connected_at, last_disconnect_reason, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (session_id)
         DO UPDATE SET
           status = EXCLUDED.status,
           phone = EXCLUDED.phone,
           display_name = EXCLUDED.display_name,
           last_connected_at = EXCLUDED.last_connected_at,
           last_disconnect_reason = EXCLUDED.last_disconnect_reason,
           updated_at = NOW()`,
          values
        );
      } catch (error) {
        console.error("[WHATSAPP][STATE]", error.code || error.name);
      }
    });
    await this.statusWrites;
  }

  clearQr() {
    this.qrDataUrl = null;
    this.qrGeneratedAt = null;
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  clearPairingTimer() {
    clearTimeout(this.pairingTimer);
    this.pairingTimer = null;
  }

  async waitForAuthWrites() {
    await Promise.allSettled([this.credentialWrites, ...this.pendingKeyWrites]);
  }

  async waitForConnectionTasks() {
    await Promise.allSettled([this.connectionAttempt, this.connectionTransition, this.openConfirmation]);
    await this.waitForAuthWrites();
    await this.statusWrites;
  }

  trackTransition(task) {
    const transition = task.finally(() => {
      if (this.connectionTransition === transition) this.connectionTransition = null;
    });
    this.connectionTransition = transition;
    return transition;
  }

  schedulePairingTimeout(context) {
    this.clearPairingTimer();
    if (!context.attempt.temporary) return;

    this.pairingTimer = setTimeout(() => {
      this.pairingTimer = null;
      if (context.generation !== this.generation) return;
      void this.trackTransition(this.failAttempt(context.attempt, context.generation, "WHATSAPP_PAIRING_TIMEOUT"));
    }, Math.max(0, context.attempt.deadline - Date.now()));
    this.pairingTimer.unref?.();
  }

  async scheduleReconnect(attempt, generation, restartRequired = false) {
    if (attempt !== this.attempt || generation !== this.generation) return;
    if (attempt.temporary && Date.now() >= attempt.deadline) {
      await this.failAttempt(attempt, generation, "WHATSAPP_PAIRING_TIMEOUT");
      return;
    }
    if (attempt.retries >= MAX_RECONNECT_ATTEMPTS) {
      await this.failAttempt(attempt, generation, "WHATSAPP_RECONNECT_EXHAUSTED");
      return;
    }

    const delay = restartRequired ? RESTART_DELAY_MS : Math.min(RECONNECT_DELAY_MS * 2 ** attempt.retries, 30_000);
    ++attempt.retries;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (attempt !== this.attempt || generation !== this.generation) return;
      try {
        await this.connect();
      } catch (error) {
        console.error("[WHATSAPP][RECONNECT]", error.code || error.name);
        if (this.attempt !== attempt || this.status === "WAITING_LOCK") return;
        const currentGeneration = this.generation;
        await this.setStatus("RECONNECTING");
        await this.scheduleReconnect(attempt, currentGeneration);
      }
    }, attempt.temporary ? Math.min(delay, Math.max(0, attempt.deadline - Date.now())) : delay);
    this.reconnectTimer.unref?.();
  }

  async connect() {
    if (this.logoutAttempt) {
      const error = new Error("A sessão está sendo encerrada.");
      error.code = "WHATSAPP_SESSION_BUSY";
      throw error;
    }
    await Promise.all([this.connectionTransition, this.openConfirmation]);
    if (this.logoutAttempt) {
      throw pairingError("WHATSAPP_SESSION_BUSY", "A sessão está sendo encerrada.");
    }
    if (["CONNECTING", "PAIRING", "CONNECTED"].includes(this.status) && this.socket) {
      return this.getAdminStatus();
    }

    if (!this.connectionAttempt) {
      this.connectionAttempt = this.openSocket().finally(() => { this.connectionAttempt = null; });
    }
    return this.connectionAttempt;
  }

  async openSocket() {
    const continuingAttempt = this.status === "RECONNECTING" ? this.attempt : null;
    this.clearReconnectTimer();
    this.clearPairingTimer();
    this.clearQr();
    const currentGeneration = ++this.generation;

    await this.setStatus("CONNECTING", { lastDisconnectReason: null });
    if (currentGeneration !== this.generation) return this.getAdminStatus();
    const { state, saveCreds } = await this.authStore.load();
    if (currentGeneration !== this.generation) return this.getAdminStatus();

    const { creds } = state;
    const temporary = this.pendingPairing || (!creds.registered && !hasSignedPairingIdentity(creds));
    const attempt = continuingAttempt ?? {
      temporary, deadline: temporary ? Date.now() + this.pairingTimeoutMs : null,
      retries: 0, requestedPhone: null, registeredPhone: temporary ? null : registeredPhone(creds),
    };
    this.attempt = attempt;
    if (attempt.temporary && Date.now() >= attempt.deadline) {
      await this.failAttempt(attempt, currentGeneration, "WHATSAPP_PAIRING_TIMEOUT");
      return this.getAdminStatus();
    }

    const storedPhone = registeredPhone(creds);
    if (this.pairingPhone && storedPhone && storedPhone !== this.pairingPhone) {
      await this.failAttempt(attempt, currentGeneration, "WHATSAPP_ACCOUNT_MISMATCH");
      throw pairingError("WHATSAPP_ACCOUNT_MISMATCH", "A sessão salva pertence a outro número.");
    }

    // A stale code placeholder has no signed device identity for the login
    // handshake. Clear it in memory so the new socket can offer a fresh QR.
    if (attempt.temporary && isCodePlaceholder(creds)) {
      delete creds.me;
      delete creds.pairingCode;
      creds.registered = false;
    }

    const writeKey = (operation) => {
      if (currentGeneration !== this.generation) return Promise.resolve();
      const write = Promise.resolve().then(operation);
      this.pendingKeyWrites.add(write);
      const forget = () => this.pendingKeyWrites.delete(write);
      write.then(forget, forget);
      return write;
    };
    const keys = {
      ...state.keys,
      set: (data) => writeKey(() => state.keys.set(data)),
      clear: () => writeKey(() => state.keys.clear?.()),
    };
    const sock = this.socketFactory({
      version: configuredWhatsAppWebVersion(),
      auth: {
        creds,
        keys: makeCacheableSignalKeyStore(keys, logger),
      },
      logger,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      msgRetryCounterCache,
      getMessage: async (key) => this.getMessageForRetry(key),
    });

    this.socket = sock;
    const context = {
      socket: sock, generation: currentGeneration, attempt, creds, saveCreds,
      persistError: null, confirmationError: null, opening: false, pairingCodePending: false, qrRevision: 0,
      labelEventWrites: Promise.resolve(), chatLabelRefresh: null,
    };
    this.socketContext = context;
    this.schedulePairingTimeout(context);

    diag("SOCKET_CREATED", {
      sessionId: this.authStore.sessionId,
      configuredMeId: maskJid(state?.creds?.me?.id),
      configuredMeLid: maskJid(state?.creds?.me?.lid),
    });

    sock.ev.on("creds.update", () => {
      if (currentGeneration !== this.generation) return;
      if (isCodePlaceholder(creds)) return;
      if (hasSignedPairingIdentity(creds)) creds.registered = true;
      return this.queueCredentialSave(context);
    });

    const saveIdentityMapping = async (lid, pn) => {
      if (currentGeneration !== this.generation) return;
      try { await this.messageStore?.recordIdentityMapping?.(lid, pn); }
      catch (error) { console.error("[WHATSAPP][IDENTITY_STORE]", error.code || error.name); }
    };
    sock.ev.on("lid-mapping.update", ({ lid, pn }) => saveIdentityMapping(lid, pn));
    const labelAccountId = this.messageStore?.accountId;
    const logLabelEvent = labelAccountId && process.env.MEK_WA_LABEL_DIAGNOSTICS === labelAccountId
      ? (event, fields = {}) => {
        if (currentGeneration === this.generation && this.socket === sock) {
          console.info(`[WHATSAPP][LABEL_DIAG] ${JSON.stringify({ accountId: labelAccountId, event, ...fields })}`);
        }
      }
      : null;
    const forwardLabelEvent = (event) => {
      const observedAt = new Date();
      context.labelEventWrites = context.labelEventWrites.then(() => {
        if (currentGeneration !== this.generation || this.socket !== sock) return;
        return this.onLabelEvent?.({ ...event, observedAt });
      }).catch(error => console.error("[WHATSAPP][LABEL_EVENT]", error?.code || error?.name || "ERROR"));
      return context.labelEventWrites;
    };
    sock.ev.on("labels.edit", label => {
      logLabelEvent?.("labels.edit", { id: label?.id, name: label?.name, color: label?.color, deleted: label?.deleted });
      if (validProviderLabelId(label?.id)) return forwardLabelEvent({ label });
    });
    sock.ev.on("labels.association", event => {
      const association = event?.association;
      logLabelEvent?.("labels.association", { labelId: association?.labelId,
        chatId: maskJid(labelChatJid(association?.chatId)), type: event?.type, associationType: association?.type });
      if ((event?.type === "add" || event?.type === "remove") && association?.type === "label_jid"
        && validProviderLabelId(association.labelId) && labelChatJid(association.chatId)) {
        return forwardLabelEvent(event);
      }
    });
    logLabelEvent?.("listeners.ready");
    if (labelAccountId && this.authStore.sessionId) {
      let pendingQuickReply = Promise.resolve();
      sock.ev.on("quick-replies.update", (event) => {
        pendingQuickReply = pendingQuickReply.then(() => {
          if (currentGeneration === this.generation && this.socket === sock) {
            return saveWhatsAppQuickReply(this.pool, labelAccountId, this.authStore.sessionId, event);
          }
        }).catch(error => console.error("[WHATSAPP][QUICK_REPLY]", error?.code || error?.name || "ERROR"));
        return pendingQuickReply;
      });
    }
    sock.ev.on("chats.phoneNumberShare", ({ lid, jid }) => saveIdentityMapping(lid, jid));

    sock.ev.on("connection.update", async (update) => {
      if (currentGeneration !== this.generation) return;
      const { connection, lastDisconnect, qr, isNewLogin } = update;

      if (connection === "close") {
        return this.trackTransition(this.handleConnectionClose(context, lastDisconnect));
      }

      if (connection === "open" && !context.opening) {
        context.opening = true;
        const confirmation = this.confirmConnection(context).finally(() => {
          if (this.openConfirmation === confirmation) this.openConfirmation = null;
        });
        this.openConfirmation = confirmation;
        return confirmation;
      }
      if (context.opening) return;

      if (isNewLogin) {
        ++context.qrRevision;
        this.clearQr();
        return this.setStatus("CONNECTING");
      }

      if (qr) {
        const revision = ++context.qrRevision;
        try {
          const dataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 360, errorCorrectionLevel: "M" });
          if (currentGeneration !== this.generation || revision !== context.qrRevision || context.opening) return;
          this.qrDataUrl = dataUrl;
          this.qrGeneratedAt = new Date().toISOString();
          await this.setStatus("PAIRING");
          console.log("[WHATSAPP] QR Code disponível no painel.");
        } catch (error) {
          console.error("[WHATSAPP][QR]", error.code || error.name);
          if (currentGeneration === this.generation && !this.qrDataUrl && !context.opening) {
            await this.trackTransition(this.failAttempt(attempt, currentGeneration, "WHATSAPP_QR_GENERATION_FAILED"));
          }
        }
      } else if (connection === "connecting" && !this.qrDataUrl) await this.setStatus("CONNECTING");
    });

    sock.ev.on("messages.upsert", async ({ messages, type, requestId }) => {
      if (currentGeneration !== this.generation) return;
      // Diagnóstico ocorre ANTES dos filtros atuais; não altera a persistência.
      for (const message of messages || []) {
        diag("MESSAGE_UPSERT", {
          type,
          requestId: requestId || null,
          key: summarizeKey(message?.key),
          messageKeys: Object.keys(message?.message || {}),
          status: message?.status ?? null,
        });
      }

      if (!this.messageStore || !["notify", "append"].includes(type)) return;

      for (const message of messages || []) {
        const key = message?.key;
        const remoteJid = key?.remoteJid;
        const direction = key?.fromMe ? "OUTBOUND" : "INBOUND";
        if (!remoteJid || !message.message || ((type === "append" || direction === "OUTBOUND") && !key.id)) continue;

        let phone = getAccountPhone(remoteJid) ?? getAccountPhone(key.remoteJidAlt);
        if (!phone && (isLidUser(remoteJid) || isHostedLidUser(remoteJid))) {
          try {
            const mapped = await sock.signalRepository?.lidMapping?.getPNForLID(remoteJid);
            phone = getAccountPhone(mapped);
          } catch (error) {
            console.error("[WHATSAPP][INBOUND_PHONE]", error.code || error.name);
          }
        }
        if (currentGeneration !== this.generation) return;

        const extracted = extractMessageContent(message, (packet, signal) => {
          if (currentGeneration !== this.generation) throw new Error("WHATSAPP_MEDIA_SESSION_CHANGED");
          return openBaileysAttachment(packet, signal);
        });
        if ((type === "append" || direction === "OUTBOUND") && !historyTypes.has(extracted.type)) continue;
        const timestamp = providerMessageTime(message.messageTimestamp);
        try {
          await this.messageStore.recordInbound({
            remoteJid,
            phone,
            direction,
            notifyInbound: type === "notify",
            whatsappMessageId: key.id || null,
            messageType: extracted.type,
            content: extracted.text,
            details: extracted.details,
            media: extracted.media,
            occurredAt: timestamp?.occurredAt ?? null,
            rawPayload: {
              key: {
                id: key.id || null,
                remoteJid,
                remoteJidAlt: key.remoteJidAlt || null,
                participant: key.participant || null,
              },
              pushName: direction === "INBOUND" && typeof message.pushName === "string"
                ? message.pushName.replace(/\0/g, "").slice(0, 120).toWellFormed() : null,
              messageTimestamp: timestamp?.seconds ?? null,
              sessionId: this.authStore.sessionId,
            },
          });
        } catch (error) {
            console.error("[WHATSAPP][INBOUND_STORE]", error.code || error.name);
        }
      }
    });

    sock.ev.on("messages.update", async (updates) => {
      if (currentGeneration !== this.generation) return;
      for (const item of updates || []) {
        diag("MESSAGE_UPDATE", {
          key: summarizeKey(item?.key),
          statusRaw: item?.update?.status ?? null,
          statusMapped: mapDeliveryStatus(item?.update?.status),
          updateKeys: Object.keys(item?.update || {}),
        });
      }

      if (!this.messageStore) return;

      for (const item of updates || []) {
        const whatsappMessageId = item?.key?.id || null;
        const status = mapDeliveryStatus(item?.update?.status);
        if (!whatsappMessageId || !status) continue;

        try {
          await this.messageStore.updateDeliveryByWhatsAppId(whatsappMessageId, status);
        } catch (error) {
          console.error("[WHATSAPP][DELIVERY_STORE]", error.code || error.name);
        }
      }
    });

    sock.ev.on("message-receipt.update", (updates) => {
      for (const item of updates || []) {
        diag("MESSAGE_RECEIPT", {
          key: summarizeKey(item?.key),
          receiptCount: Array.isArray(item?.receipt) ? item.receipt.length : null,
          receipts: Array.isArray(item?.receipt)
            ? item.receipt.slice(0, 10).map((receipt) => ({
                userJid: maskJid(receipt?.userJid),
                receiptTimestamp: receipt?.receiptTimestamp ?? null,
                readTimestamp: receipt?.readTimestamp ?? null,
                playedTimestamp: receipt?.playedTimestamp ?? null,
              }))
            : null,
        });
      }
    });

    return this.getAdminStatus();
  }

  queueCredentialSave(context) {
    const { creds, attempt } = context;
    this.credentialWrites = this.credentialWrites.then(async () => {
      if (isCodePlaceholder(creds)) return;
      const candidate = registeredPhone(creds);
      const existing = this.pairingPhone || attempt.registeredPhone;
      if (!attempt.temporary && existing && candidate && candidate !== existing) return;

      try {
        await context.saveCreds();
        context.persistError = null;
      } catch (error) {
        context.persistError = error;
        console.error("[WHATSAPP][CREDS]", error.code || error.name);
      }
    });
    return this.credentialWrites;
  }

  async requestPairingCode(phoneNumber) {
    if (typeof phoneNumber !== "string" || !/^[1-9]\d{9,14}$/.test(phoneNumber)) {
      throw pairingError("INVALID_PHONE_NUMBER", "Informe o número completo com DDI.");
    }
    if (this.pairingPhone && phoneNumber !== this.pairingPhone) {
      throw pairingError("PAIRING_PHONE_MISMATCH", "Use o número de pareamento desta conta.");
    }
    const context = this.socketContext;
    if (!context || !context.attempt.temporary || context.generation !== this.generation || this.status !== "PAIRING" || !this.qrDataUrl ||
        !context.socket.requestPairingCode || context.socket.ws?.isClosed || context.socket.ws?.isClosing ||
        hasSignedPairingIdentity(context.creds) || registeredPhone(context.creds)) {
      throw pairingError("PAIRING_NOT_READY", "O WhatsApp ainda não está pronto para gerar o código.");
    }
    if (context.pairingCodePending) {
      throw pairingError("PAIRING_IN_PROGRESS", "Já existe uma solicitação de código de pareamento.");
    }

    const { creds, attempt, socket, generation } = context;
    const previous = { me: creds.me, pairingCode: creds.pairingCode, registered: creds.registered };
    const previousPhone = attempt.requestedPhone;
    attempt.requestedPhone = phoneNumber;
    context.pairingCodePending = true;
    try {
      const code = await socket.requestPairingCode(phoneNumber);
      if (generation !== this.generation || !code) {
        throw pairingError("PAIRING_NOT_READY", "A tentativa de pareamento precisa de um novo código.");
      }
      return code;
    } catch (error) {
      if (generation === this.generation && !hasSignedPairingIdentity(creds)) {
        if (isCodePlaceholder(creds)) Object.assign(creds, previous);
        attempt.requestedPhone = previousPhone;
      }
      throw error;
    } finally {
      context.pairingCodePending = false;
    }
  }

  async confirmConnection(context) {
    const { socket, creds, generation, attempt } = context;
    const placeholder = isCodePlaceholder(creds) && socket.user?.id === creds.me?.id;
    const socketPhone = placeholder ? null : verifiedPhone(socket.user?.id);
    const credentialPhone = registeredPhone(creds);
    const phone = socketPhone ?? credentialPhone;
    const expected = this.pairingPhone || attempt.requestedPhone || attempt.registeredPhone;

    if ((socketPhone && credentialPhone && socketPhone !== credentialPhone) || (expected && phone && expected !== phone)) {
      await this.failAttempt(attempt, generation, "WHATSAPP_ACCOUNT_MISMATCH");
      return;
    }
    if (!phone) {
      await this.failAttempt(attempt, generation, "WHATSAPP_ACCOUNT_UNVERIFIED");
      return;
    }

    this.clearQr();
    this.clearPairingTimer();
    await this.setStatus("CONNECTING");
    if (generation !== this.generation) return;
    if (socketPhone && !credentialPhone && socket.user?.id) creds.me = socket.user;
    creds.registered = true;
    await this.queueCredentialSave(context);
    if (generation !== this.generation) return;
    if (context.persistError) {
      await this.failAttempt(attempt, generation, "WHATSAPP_SESSION_PERSIST_FAILED");
      return;
    }

    try {
      await this.onSessionConfirmed?.(phone);
    } catch (error) {
      console.error("[WHATSAPP][SESSION_CONFIRMATION]", error.code || error.name);
      const codes = {
        NUMBER_MISMATCH: "WHATSAPP_ACCOUNT_MISMATCH",
        NUMBER_IN_USE: "WHATSAPP_ACCOUNT_NUMBER_IN_USE",
      };
      const reason = codes[error.code] || "WHATSAPP_SESSION_PERSIST_FAILED";
      context.confirmationError = { reason, cleanup: Boolean(codes[error.code]) };
      await this.failAttempt(attempt, generation, reason, context.confirmationError);
      return;
    }

    if (attempt === this.attempt) this.pendingPairing = false;
    attempt.temporary = false;
    attempt.deadline = null;
    attempt.retries = 0;
    attempt.registeredPhone = phone;
    attempt.requestedPhone = null;
    if (generation !== this.generation) return;
    const now = new Date();
    const displayName = socket.user?.name || creds.me?.name || null;
    await this.setStatus("CONNECTED", { phone, displayName, lastConnectedAt: now, lastDisconnectReason: null });
    if (generation !== this.generation) return;
    diag("CONNECTION_OPEN", { socketUserId: maskJid(socket.user?.id), socketUserLid: maskJid(socket.user?.lid) });
    console.log("[WHATSAPP] Conectado.");
    if (this.onLabelEvent) void this.refreshChatLabels().catch(error => {
      if (error.code !== "WHATSAPP_LABELS_UNAVAILABLE") console.error("[WHATSAPP][LABEL_REFRESH]", error.code || error.name);
    });
  }

  async handleConnectionClose(context, lastDisconnect) {
    const { attempt, generation } = context;
    if (generation !== this.generation) return;
    const closedGeneration = ++this.generation;
    const statusCode = extractStatusCode(lastDisconnect?.error);
    const restartRequired = statusCode === DisconnectReason.restartRequired;
    const loggedOut = statusCode === DisconnectReason.loggedOut;
    const reason = statusCode ? `DISCONNECT_${statusCode}` : "CONNECTION_CLOSED";
    this.socket = null;
    this.socketContext = null;
    this.clearQr();
    this.clearPairingTimer();
    await this.setStatus("RECONNECTING", { lastDisconnectReason: reason });
    await this.waitForAuthWrites();
    await this.openConfirmation;
    if (closedGeneration !== this.generation) return;
    diag("CONNECTION_CLOSE", { statusCode, loggedOut, error: lastDisconnect?.error?.message || null });

    if (loggedOut) {
      await this.failAttempt(attempt, closedGeneration, "LOGGED_OUT", { status: attempt.temporary ? "PAIRING_FAILED" : "LOGGED_OUT" });
      return;
    }
    if (context.confirmationError) {
      await this.failAttempt(attempt, closedGeneration, context.confirmationError.reason, context.confirmationError);
      return;
    }
    if (statusCode === DisconnectReason.connectionReplaced) {
      await this.failAttempt(attempt, closedGeneration, "WHATSAPP_CONNECTION_REPLACED");
      return;
    }
    if (restartRequired && context.persistError) {
      await this.failAttempt(attempt, closedGeneration, "WHATSAPP_SESSION_PERSIST_FAILED");
      return;
    }
    const candidate = restartRequired ? registeredPhone(context.creds) : null;
    const expected = this.pairingPhone || attempt.requestedPhone || attempt.registeredPhone;
    if (candidate && expected && candidate !== expected) {
      await this.failAttempt(attempt, closedGeneration, "WHATSAPP_ACCOUNT_MISMATCH");
      return;
    }
    await this.scheduleReconnect(attempt, closedGeneration, restartRequired);
  }

  async failAttempt(attempt, generation, reason, { status = "PAIRING_FAILED", cleanup = true } = {}) {
    if (generation !== this.generation || attempt !== this.attempt) return;
    const failedGeneration = ++this.generation;
    const socket = this.socket;
    this.socket = null;
    this.socketContext = null;
    this.attempt = null;
    this.clearQr();
    this.clearPairingTimer();
    this.clearReconnectTimer();
    try { Promise.resolve(socket?.end?.(new Error(reason))).catch(() => {}); }
    catch { try { socket?.ws?.close?.(); } catch {} }
    await this.waitForAuthWrites();
    await this.statusWrites;
    if (failedGeneration !== this.generation) return;
    if (cleanup && (attempt.temporary || reason === "LOGGED_OUT")) {
      try { await this.authStore.clear(); }
      catch (error) { console.error("[WHATSAPP][CLEAR_PENDING]", error.code || error.name); }
    }
    if (failedGeneration !== this.generation) return;
    await this.setStatus(status, { phone: null, displayName: null, lastConnectedAt: null, lastDisconnectReason: reason });
  }

  isCurrentLabelContext(context) {
    return this.status === "CONNECTED" && this.socketContext === context
      && this.socket === context.socket && this.generation === context.generation;
  }

  requireLabelContext(method) {
    if (this.status === "DRY_RUN") {
      throw pairingError("MEK_DRY_RUN_BLOCKED", "A sincronização das etiquetas está desativada no modo de teste.");
    }
    const context = this.socketContext;
    if (!context || !this.isCurrentLabelContext(context)) {
      throw pairingError("WHATSAPP_NOT_CONNECTED", "Conecte o WhatsApp para sincronizar as etiquetas.");
    }
    if (typeof context.socket[method] !== "function" || !context.creds.myAppStateKeyId) {
      throw pairingError("WHATSAPP_LABELS_UNAVAILABLE", "A sessão do WhatsApp ainda não disponibilizou a sincronização de etiquetas.");
    }
    return context;
  }

  async setChatLabel({ remoteJid, labelId, assigned } = {}) {
    const jid = labelChatJid(remoteJid);
    if (!jid || !validProviderLabelId(labelId) || typeof assigned !== "boolean") {
      throw pairingError("WHATSAPP_LABEL_INVALID", "Informe uma conversa e a etiqueta original do WhatsApp.");
    }
    const method = assigned ? "addChatLabel" : "removeChatLabel";
    const context = this.requireLabelContext(method);
    const uncertain = () => pairingError("WHATSAPP_LABEL_PUSH_UNCERTAIN", "O WhatsApp não confirmou a alteração da etiqueta nesta sessão.");

    try {
      await context.socket[method](jid, labelId);
    } catch (error) {
      const status = extractStatusCode(error);
      if (!this.isCurrentLabelContext(context) || status === 408 || status == null || status >= 500) throw uncertain();
      throw pairingError("WHATSAPP_LABEL_PUSH_FAILED", "O WhatsApp recusou a alteração da etiqueta.");
    }
    if (!this.isCurrentLabelContext(context)) throw uncertain();
    return { status: "SUBMITTED" };
  }

  async refreshChatLabels() {
    const context = this.requireLabelContext("resyncAppState");
    if (!context.chatLabelRefresh) {
      const { socket } = context;
      const refresh = async () => {
        if (!this.isCurrentLabelContext(context)) {
          throw pairingError("WHATSAPP_NOT_CONNECTED", "A sessão do WhatsApp mudou durante a sincronização.");
        }
        // Labels use the regular collection. Baileys resumes from the persisted
        // version and emits the same edit/association events as live updates.
        await socket.resyncAppState(["regular"], false);
      };
      context.chatLabelRefresh = Promise.resolve().then(async () => {
        if (typeof socket.appStatePatchMutex?.mutex === "function") {
          await socket.appStatePatchMutex.mutex(refresh);
        } else {
          await refresh();
        }
        await context.labelEventWrites;
        if (!this.isCurrentLabelContext(context)) {
          throw pairingError("WHATSAPP_NOT_CONNECTED", "A sessão do WhatsApp mudou durante a sincronização.");
        }
        return { status: "RESYNC_REQUESTED" };
      }).catch((error) => {
        context.chatLabelRefresh = null;
        if (error.code === "WHATSAPP_NOT_CONNECTED") throw error;
        throw pairingError("WHATSAPP_LABEL_REFRESH_FAILED", "Não foi possível solicitar as atualizações de etiquetas ao WhatsApp.");
      });
    }
    return context.chatLabelRefresh;
  }

  sendText({ remoteJid, text, messageId, linkPreview }) {
    const content = linkPreview === undefined ? { text } : { text, linkPreview };
    return this.sendMessageContent(remoteJid, content, messageId);
  }

  sendImage({ remoteJid, text, messageId, bytes, mimeType }) {
    return this.sendMessageContent(remoteJid, { image: bytes, mimetype: mimeType, caption: text || undefined }, messageId);
  }

  sendCtaUrl({ remoteJid, text, messageId, cta, bytes, mimeType }) {
    const interactive = {
      ...(text ? { body: text } : {}),
      ...(bytes ? { header: { image: bytes, mimetype: mimeType } } : {}),
      nativeFlow: { buttons: [{ type: "cta_url", text: cta.title, url: cta.url }] },
    };
    return this.sendMessageContent(remoteJid, { interactive }, messageId);
  }

  async sendMessageContent(remoteJid, content, messageId) {
    const socket = this.socket;
    if (this.status !== "CONNECTED" || !socket) {
      const error = new Error("WhatsApp não está conectado.");
      error.code = "WHATSAPP_NOT_CONNECTED";
      throw error;
    }

    diag("SEND_BEGIN", {
      requestedRemoteJid: maskJid(remoteJid),
      socketUserId: maskJid(socket.user?.id),
      socketUserLid: maskJid(socket.user?.lid),
      textLength: String(content.text || content.caption || "").length,
    });

    const result = await socket.sendMessage(remoteJid, content, messageId ? { messageId } : {});
    const id = result?.key?.id;
    if (!id || (messageId && id !== messageId)) {
      const error = new Error("O WhatsApp não confirmou o identificador esperado para a mensagem.");
      error.code = id ? "WHATSAPP_MESSAGE_ID_MISMATCH" : "WHATSAPP_MESSAGE_ID_MISSING";
      throw error;
    }
    if (result.message) this.cacheOutboundMessage(id, result.message);

    diag("SEND_RESULT", {
      key: summarizeKey(result?.key),
      messageKeys: Object.keys(result?.message || {}),
      messageTimestamp: result?.messageTimestamp ?? null,
      status: result?.status ?? null,
    });

    return {
      id,
      remoteJid: result?.key?.remoteJid || remoteJid,
      fromMe: Boolean(result?.key?.fromMe),
      timestamp: new Date().toISOString(),
    };
  }

  async logoutAndClear() {
    if (!this.logoutAttempt) {
      this.logoutAttempt = this.clearSession().finally(() => { this.logoutAttempt = null; });
    }
    return this.logoutAttempt;
  }

  async clearSession() {
    this.clearReconnectTimer();
    this.clearPairingTimer();
    this.clearQr();
    ++this.generation;
    const sock = this.socket;
    this.socket = null;
    this.socketContext = null;
    this.attempt = null;
    this.status = "DISCONNECTING";
    await this.waitForConnectionTasks();
    this.outboundMessageCache.clear();
    msgRetryCounterCache.flushAll();

    if (sock) {
      try { await sock.logout(); }
      catch { try { sock.end?.(); } catch {} }
    }

    await this.authStore.clear();
    this.phone = null;
    this.displayName = null;
    this.lastConnectedAt = null;
    this.lastDisconnectReason = null;
    await this.setStatus("DISCONNECTED", {
      phone: null,
      displayName: null,
      lastConnectedAt: null,
      lastDisconnectReason: null,
    });
    return this.getAdminStatus();
  }

  getPublicStatus() {
    return {
      status: this.status,
      connected: this.status === "CONNECTED",
      qrAvailable: Boolean(this.qrDataUrl),
      reconnecting: this.status === "RECONNECTING",
      lastConnectedAt: this.lastConnectedAt,
    };
  }

  getAdminStatus() {
    return {
      ...this.getPublicStatus(),
      pairingPhone: this.pairingPhone,
      phone: this.phone,
      displayName: this.displayName,
      qrGeneratedAt: this.qrGeneratedAt,
      lastDisconnectReason: this.lastDisconnectReason,
    };
  }

  getQr() {
    return {
      available: Boolean(this.qrDataUrl),
      dataUrl: this.qrDataUrl,
      generatedAt: this.qrGeneratedAt,
    };
  }
}
