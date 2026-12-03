import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  isHostedLidUser,
  isLidUser,
  jidDecode,
  makeCacheableSignalKeyStore,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { Agent } from "undici";
import { MAX_MEDIA_BYTES } from "./media-storage.js";
import { extractMessageContent, providerMessageTime, safeWhatsAppMediaUrl } from "./whatsapp-message.js";

const logger = pino({ level: "silent" });
// A versão incluída no Baileys rc14 recebe 405 antes do QR. Esta revisão foi
// verificada com um socket sem pareamento usando a mesma versão da biblioteca.
const VERIFIED_WEB_VERSION = [2, 3000, 1056491763];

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
  constructor(pool, authStore, messageStore = null, { socketFactory = makeWASocket, pairingPhone = null } = {}) {
    this.pool = pool;
    this.authStore = authStore;
    this.messageStore = messageStore;
    // Ponto de instrumentação usado pelo teste de segurança do dry-run.
    // Em produção, preserva exatamente a fábrica padrão do Baileys.
    this.socketFactory = socketFactory;
    this.pairingPhone = pairingPhone;
    this.socket = null;
    this.connectionAttempt = null;
    this.logoutAttempt = null;
    this.generation = 0;
    this.reconnectTimer = null;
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
        if (error.code !== "WHATSAPP_ACCOUNT_MISMATCH") throw error;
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
        [this.authStore.sessionId, this.status, this.phone, this.displayName, this.lastConnectedAt, this.lastDisconnectReason]
      );
    } catch (error) {
      console.error("[WHATSAPP][STATE]", error.code || error.name);
    }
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

  scheduleReconnect(delayMs = 5000) {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((error) => {
        console.error("[WHATSAPP][RECONNECT]", error.code || error.name);
        this.scheduleReconnect(10000);
      });
    }, delayMs);
  }

  async connect() {
    if (this.logoutAttempt) {
      const error = new Error("A sessão está sendo encerrada.");
      error.code = "WHATSAPP_SESSION_BUSY";
      throw error;
    }
    if (["CONNECTING", "QR", "CONNECTED"].includes(this.status) && this.socket) {
      return this.getAdminStatus();
    }

    if (!this.connectionAttempt) {
      this.connectionAttempt = this.openSocket().finally(() => { this.connectionAttempt = null; });
    }
    return this.connectionAttempt;
  }

  async openSocket() {
    this.clearReconnectTimer();
    this.clearQr();
    const currentGeneration = ++this.generation;

    await this.setStatus("CONNECTING", { lastDisconnectReason: null });
    const { state, saveCreds } = await this.authStore.load();
    if (currentGeneration !== this.generation) return this.getAdminStatus();

    if (this.pairingPhone && state.creds.registered && getAccountPhone(state.creds.me?.id) !== this.pairingPhone) {
      await this.setStatus("ACCOUNT_MISMATCH", { lastDisconnectReason: "WHATSAPP_ACCOUNT_MISMATCH" });
      const error = new Error("A sessão salva pertence a outra conta ou o número não pôde ser confirmado.");
      error.code = "WHATSAPP_ACCOUNT_MISMATCH";
      throw error;
    }

    const sock = this.socketFactory({
      version: configuredWhatsAppWebVersion(),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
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

    diag("SOCKET_CREATED", {
      sessionId: this.authStore.sessionId,
      configuredMeId: maskJid(state?.creds?.me?.id),
      configuredMeLid: maskJid(state?.creds?.me?.lid),
    });

    sock.ev.on("creds.update", async () => {
      if (currentGeneration !== this.generation) return;
      if (this.pairingPhone && state.creds.me && getAccountPhone(state.creds.me.id) !== this.pairingPhone) {
        this.rejectAccount(sock);
        return;
      }
      try { await saveCreds(); }
      catch (error) { console.error("[WHATSAPP][CREDS]", error.code || error.name); }
    });

    const saveIdentityMapping = async (lid, pn) => {
      if (currentGeneration !== this.generation) return;
      try { await this.messageStore?.recordIdentityMapping?.(lid, pn); }
      catch (error) { console.error("[WHATSAPP][IDENTITY_STORE]", error.code || error.name); }
    };
    sock.ev.on("lid-mapping.update", ({ lid, pn }) => saveIdentityMapping(lid, pn));
    sock.ev.on("labels.edit", label => {
      if (currentGeneration === this.generation) void this.onLabelEvent?.({ label });
    });
    sock.ev.on("labels.association", event => {
      if (currentGeneration === this.generation) void this.onLabelEvent?.(event);
    });
    sock.ev.on("chats.phoneNumberShare", ({ lid, jid }) => saveIdentityMapping(lid, jid));

    sock.ev.on("connection.update", async (update) => {
      if (currentGeneration !== this.generation) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const dataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 360, errorCorrectionLevel: "M" });
          if (currentGeneration !== this.generation || this.status === "CONNECTED") return;
          this.qrDataUrl = dataUrl;
          this.qrGeneratedAt = new Date().toISOString();
          await this.setStatus("QR");
          console.log("[WHATSAPP] QR Code disponível no painel.");
        } catch (error) {
          console.error("[WHATSAPP][QR]", error.code || error.name);
          await this.setStatus("ERROR", { lastDisconnectReason: "QR_GENERATION_ERROR" });
        }
      }

      if (connection === "connecting") await this.setStatus(qr ? "QR" : "CONNECTING");

      if (connection === "open") {
        const accountPhone = getAccountPhone(sock.user?.id) ?? getAccountPhone(state.creds.me?.id);
        if (this.pairingPhone && accountPhone !== this.pairingPhone) {
          this.rejectAccount(sock);
          return;
        }
        this.clearQr();
        const now = new Date();
        const displayName = sock.user?.name || null;
        await this.setStatus("CONNECTED", { phone: accountPhone, displayName, lastConnectedAt: now, lastDisconnectReason: null });

        diag("CONNECTION_OPEN", {
          socketUserId: maskJid(sock.user?.id),
          socketUserLid: maskJid(sock.user?.lid),
          displayName: displayName || null,
        });
        console.log("[WHATSAPP] Conectado.");
      }

      if (connection === "close") {
        this.clearQr();
        const statusCode = extractStatusCode(lastDisconnect?.error);
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        this.socket = null;

        diag("CONNECTION_CLOSE", {
          statusCode,
          loggedOut,
          error: lastDisconnect?.error?.message || null,
        });

        if (loggedOut) {
          console.log("[WHATSAPP] Sessão desconectada pelo WhatsApp.");
          ++this.generation;
          try { await this.authStore.clear(); }
          catch (error) { console.error("[WHATSAPP][CLEAR]", error.code || error.name); }
          this.phone = null;
          this.displayName = null;
          this.lastConnectedAt = null;
          await this.setStatus("LOGGED_OUT", {
            phone: null,
            displayName: null,
            lastConnectedAt: null,
            lastDisconnectReason: "LOGGED_OUT",
          });
          return;
        }

        const reason = statusCode ? `DISCONNECT_${statusCode}` : "CONNECTION_CLOSED";
        await this.setStatus("RECONNECTING", { lastDisconnectReason: reason });
        console.log("[WHATSAPP] Conexão fechada. Tentando reconectar...");
        this.scheduleReconnect(5000);
      }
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

  rejectAccount(sock) {
    ++this.generation;
    this.socket = null;
    this.clearQr();
    this.clearReconnectTimer();
    void this.setStatus("ACCOUNT_MISMATCH", {
      phone: null,
      displayName: null,
      lastConnectedAt: null,
      lastDisconnectReason: "WHATSAPP_ACCOUNT_MISMATCH",
    });
    sock.end?.(new Error("WHATSAPP_ACCOUNT_MISMATCH"));
  }

  async sendText({ remoteJid, text, messageId }) {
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
      textLength: String(text || "").length,
    });

    const result = await socket.sendMessage(remoteJid, { text }, messageId ? { messageId } : {});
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
    this.clearQr();
    ++this.generation;
    const sock = this.socket;
    this.socket = null;
    this.status = "DISCONNECTING";
    await this.connectionAttempt?.catch(() => {});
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
