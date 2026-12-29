import { randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { generateMessageIDV2 } from "@whiskeysockets/baileys";
import { parseIdentity } from "./identity-resolver.js";
import { generateRequestId, MessageStore } from "./message-store.js";
import { createMediaStorage } from "./media-storage.js";
import { getQuickReplyMedia } from "./quick-replies.js";
import { getQuickReplyLinkPreview, toWhatsAppLinkPreview } from "./quick-reply-link-preview.js";

export async function ensureOutboundQueueSchema(pool) {
  await pool.query(
    "ALTER TABLE mek_whatsapp_messages" +
    " ADD COLUMN IF NOT EXISTS dispatch_original_account_id text REFERENCES mek_accounts(id)," +
    " ADD COLUMN IF NOT EXISTS dispatch_request_id text," +
    " ADD COLUMN IF NOT EXISTS dispatch_required_session_id text," +
    " ADD COLUMN IF NOT EXISTS dispatch_allow_failover boolean NOT NULL DEFAULT false," +
    " ADD COLUMN IF NOT EXISTS dispatch_attempts integer NOT NULL DEFAULT 0," +
    " ADD COLUMN IF NOT EXISTS dispatch_retry_base integer NOT NULL DEFAULT 0," +
    " ADD COLUMN IF NOT EXISTS dispatch_next_at timestamptz," +
    " ADD COLUMN IF NOT EXISTS dispatch_claim_token uuid," +
    " ADD COLUMN IF NOT EXISTS dispatch_claim_until timestamptz," +
    " ADD COLUMN IF NOT EXISTS dispatch_audit jsonb NOT NULL DEFAULT '[]'::jsonb;" +
    " CREATE UNIQUE INDEX IF NOT EXISTS mek_outbound_queue_request ON mek_whatsapp_messages" +
    " (dispatch_original_account_id,dispatch_request_id) WHERE dispatch_original_account_id IS NOT NULL;" +
    " CREATE INDEX IF NOT EXISTS mek_outbound_queue_due ON mek_whatsapp_messages (dispatch_next_at,id)" +
    " WHERE dispatch_original_account_id IS NOT NULL AND status IN ('PENDING','RETRY_WAIT');" +
    " CREATE INDEX IF NOT EXISTS mek_outbound_cta_due ON mek_whatsapp_messages (dispatch_next_at,id)" +
    " WHERE dispatch_original_account_id IS NOT NULL AND status='CTA_PENDING';" +
    " CREATE INDEX IF NOT EXISTS mek_outbound_queue_leases ON mek_whatsapp_messages (dispatch_claim_until,id)" +
    " WHERE dispatch_original_account_id IS NOT NULL AND status='PROCESSING';",
  );
}

function configurationNumber(value, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError("INVALID_OUTBOUND_QUEUE_CONFIGURATION");
  }
  return value;
}

function targetForQueue(phone, remoteJid, conversationId, requiredSessionId) {
  const target = parseIdentity(remoteJid);
  if (target?.kind === "PN" && target.value === phone) {
    const key = "phone:" + phone;
    if (!conversationId || key === conversationId) {
      return { remoteJid: phone + "@s.whatsapp.net", phone, conversationId: key, requiredSessionId: null };
    }
  }
  if (target?.kind === "LID" && !phone && typeof requiredSessionId === "string" && requiredSessionId) {
    return { remoteJid, phone: null, conversationId: null, requiredSessionId };
  }
  throw Object.assign(new Error("O destinatário não tem uma rota WhatsApp verificada."), {
    code: "WHATSAPP_RECIPIENT_UNVERIFIED",
  });
}

function canSend(account) {
  return Boolean(account && account.initialized !== false && !account.retiring &&
    (!account.provider || account.provider === "BAILEYS") &&
    account.sessionId && account.messageStore && account.manager?.getPublicStatus().connected);
}

function sendWithDeadline(send, timeout) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("WHATSAPP_SEND_TIMEOUT")), timeout);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(send), deadline])
    .finally(() => clearTimeout(timer));
}

export class OutboundQueue {
  constructor(pool, { getAccounts, onSent, maxAttempts = 4, retryDelayMs = 1000,
    claimMs = 45000, sendTimeoutMs, mediaStorage = createMediaStorage() } = {}) {
    if (typeof getAccounts !== "function") throw new TypeError("OUTBOUND_ACCOUNTS_REQUIRED");
    this.pool = pool;
    this.getAccounts = getAccounts;
    this.onSent = onSent;
    this.mediaStorage = mediaStorage;
    this.maxAttempts = configurationNumber(maxAttempts, 1, 10);
    this.retryDelayMs = configurationNumber(retryDelayMs, 0, 60000);
    this.claimMs = configurationNumber(claimMs, 10, 900000);
    this.sendTimeoutMs = configurationNumber(sendTimeoutMs ?? Math.min(15000, this.claimMs - 1), 1, this.claimMs - 1);
  }

  async enqueue({ accountId, requestId, phone, remoteJid, content, conversationId, allowFailover = false,
    requiredSessionId = null, quickReplyMedia = null, quickReplyLinkPreview = false, cta = null }) {
    const target = targetForQueue(phone, remoteJid, conversationId, requiredSessionId);
    const sessionId = quickReplyMedia?.sessionId ?? target.requiredSessionId;
    const messageType = quickReplyMedia ? "IMAGE" : "TEXT";
    const details = quickReplyMedia ? {
      quickReplyId: quickReplyMedia.id, quickReplyMediaRevision: quickReplyMedia.revision, caption: content,
    } : quickReplyLinkPreview && !cta ? { quickReplyLinkPreview: true } : {};
    // CTA_PENDING keeps older workers from claiming native messages during a rollback.
    if (cta) details.cta = cta;
    const store = new MessageStore(this.pool, { accountId });
    return store.identity.transaction(async client => {
      await store.identity.lock(client);
      const { rows: [existing] } = await client.query(
        "SELECT * FROM mek_whatsapp_messages WHERE" +
        " (dispatch_original_account_id=$1 AND dispatch_request_id=$2) OR" +
        " (account_id=$1 AND request_id=$2 AND dispatch_original_account_id IS NULL)" +
        " ORDER BY dispatch_original_account_id IS NULL LIMIT 1",
        [accountId, requestId],
      );
      if (existing) {
        const conflict = existing.direction !== "OUTBOUND" || existing.message_type !== messageType ||
          existing.content !== content || existing.remote_jid !== target.remoteJid ||
          (existing.dispatch_original_account_id && existing.dispatch_required_session_id !== sessionId) ||
          (quickReplyMedia && (existing.message_details?.quickReplyId !== quickReplyMedia.id ||
            existing.message_details?.quickReplyMediaRevision !== quickReplyMedia.revision)) ||
          Boolean(existing.message_details?.cta) !== Boolean(cta) ||
          (cta && (existing.message_details?.cta?.title !== cta.title || existing.message_details?.cta?.url !== cta.url)) ||
          (!quickReplyMedia && Boolean(existing.message_details?.quickReplyLinkPreview) !== Boolean(quickReplyLinkPreview && !cta));
        return { message: existing, duplicate: true, conflict: Boolean(conflict) };
      }

      let file;
      if (quickReplyMedia) {
        const media = await getQuickReplyMedia(client, accountId, quickReplyMedia.id);
        if (!media || media.sessionId !== sessionId) {
          throw Object.assign(new Error("Anexo indisponível."), { code: "QUICK_REPLY_MEDIA_NOT_FOUND" });
        }
        if (media.sha256 !== quickReplyMedia.revision) {
          throw Object.assign(new Error("Anexo atualizado."), { code: "QUICK_REPLY_MEDIA_CHANGED" });
        }
        if (!this.mediaStorage) throw Object.assign(new Error("Armazenamento indisponível."), { code: "MEDIA_STORAGE_UNAVAILABLE" });
        file = await this.mediaStorage.put({ accountId, messageId: "quick-reply:" + quickReplyMedia.id,
          mediaType: messageType, mimeType: media.mimeType, fileName: media.fileName, caption: content,
          declaredSize: media.size, download: () => media.buffer });
      }

      const { rows: [inserted] } = await client.query(
        "INSERT INTO mek_whatsapp_messages" +
        " (account_id,session_id,request_id,direction,remote_jid,phone,message_type,content,whatsapp_message_id,status," +
        "  crm_conversation_id,dispatch_original_account_id,dispatch_request_id,dispatch_required_session_id," +
        "  dispatch_allow_failover,dispatch_next_at,message_details)" +
        " SELECT a.id,COALESCE(a.pending_session_id,a.session_id),$2,'OUTBOUND',$3,$4,$11,$5,$6,$14," +
        "  $7,a.id,$8,$9,$10,now(),$12::jsonb FROM mek_accounts a WHERE a.id=$1 AND a.retired_at IS NULL" +
        " AND (NOT $13::boolean OR (a.session_id=$9 AND a.pending_session_id IS NULL)) RETURNING *",
        [accountId, generateRequestId(), target.remoteJid, target.phone, content, generateMessageIDV2(),
          target.conversationId, requestId, sessionId, !quickReplyMedia && allowFailover === true && Boolean(target.phone),
          messageType, JSON.stringify(details), Boolean(quickReplyMedia), cta ? "CTA_PENDING" : "PENDING"],
      );
      if (!inserted) throw Object.assign(new Error("Conta indisponível."),
        { code: quickReplyMedia ? "QUICK_REPLY_MEDIA_NOT_FOUND" : "ACCOUNT_NOT_FOUND" });

      if (file) await client.query(`INSERT INTO mek_message_media
        (account_id,message_id,object_key,mime_type,file_name,size,caption,media_type,sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [accountId, inserted.id, file.objectKey, file.mimeType, file.fileName, file.size, file.caption, file.mediaType, file.sha256]);

      const message = await store.linkMessageIdentityWithClient(client, inserted.id, target.remoteJid, target);
      return { message: message || inserted, duplicate: false, conflict: false };
    });
  }

  async claim(id) {
    const values = [id, randomUUID(), this.claimMs];
    const { rows: [row] } = await this.pool.query(
      "WITH selected AS (" +
      " SELECT id FROM mek_whatsapp_messages WHERE dispatch_original_account_id IS NOT NULL" +
      " AND status IN ('PENDING','RETRY_WAIT','CTA_PENDING') AND dispatch_next_at<=now()" +
      " AND ($1::bigint IS NULL OR id=$1) ORDER BY dispatch_next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED" +
      ") UPDATE mek_whatsapp_messages m SET status='PROCESSING',updated_at=now()," +
      " error_code=NULL,error_message=NULL," +
      " dispatch_attempts=dispatch_attempts+1,dispatch_claim_token=$2," +
      " dispatch_claim_until=now()+($3::integer*interval '1 millisecond')," +
      " dispatch_audit=dispatch_audit || jsonb_build_object('attempt',dispatch_attempts+1,'outcome','CLAIMED','at',now())" +
      " FROM selected WHERE m.id=selected.id RETURNING m.*", values,
    );
    return row || null;
  }

  async get(id) {
    const { rows: [row] } = await this.pool.query(
      "SELECT * FROM mek_whatsapp_messages WHERE id=$1 AND dispatch_original_account_id IS NOT NULL", [id],
    );
    return row || null;
  }

  async expireClaims(id = null) {
    await this.pool.query(
      "WITH expired AS (" +
      " SELECT id FROM mek_whatsapp_messages WHERE dispatch_original_account_id IS NOT NULL" +
      " AND status='PROCESSING' AND dispatch_claim_until<=now() AND ($1::bigint IS NULL OR id=$1)" +
      " ORDER BY dispatch_claim_until,id LIMIT 100 FOR UPDATE SKIP LOCKED" +
      ") UPDATE mek_whatsapp_messages m SET status='SEND_UNCONFIRMED',error_code='SEND_UNCONFIRMED'," +
      " dispatch_claim_token=NULL,dispatch_claim_until=NULL,dispatch_next_at=NULL,updated_at=now()," +
      " dispatch_audit=dispatch_audit || jsonb_build_object('attempt',dispatch_attempts,'outcome','CLAIM_EXPIRED','at',now())" +
      " FROM expired WHERE m.id=expired.id", [id],
    );
  }

  async prepare(row, account) {
    const store = account.messageStore;
    return store.identity.transaction(async client => {
      // Identity writers take this lock before touching a message row.
      await store.identity.lock(client);
      const { rows: [prepared] } = await client.query(
        "UPDATE mek_whatsapp_messages m SET account_id=$3,session_id=$4," +
        " customer_id=CASE WHEN m.account_id=$3 THEN m.customer_id END," +
        " chat_id=CASE WHEN m.account_id=$3 THEN m.chat_id END," +
        " lid=CASE WHEN m.account_id=$3 THEN m.lid END,updated_at=now()," +
        " dispatch_audit=m.dispatch_audit || jsonb_build_object('attempt',m.dispatch_attempts," +
        " 'outcome','SELECTED','accountId',$3::text,'at',now()," +
        " 'failoverReason',CASE WHEN m.dispatch_original_account_id<>$3 THEN 'ORIGINAL_ACCOUNT_OFFLINE' END)" +
        " FROM mek_accounts a WHERE m.id=$1 AND m.dispatch_claim_token=$2 AND m.status='PROCESSING'" +
        " AND m.dispatch_claim_until>now() AND m.sent_at IS NULL AND a.id=$3 AND a.retired_at IS NULL" +
        " AND COALESCE(a.pending_session_id,a.session_id)=$4" +
        " AND (m.dispatch_required_session_id IS NULL OR (m.dispatch_required_session_id=$4 AND m.account_id=$3))" +
        " RETURNING m.*",
        [row.id, row.dispatch_claim_token, account.id, account.sessionId],
      );
      if (!prepared) return null;
      if (prepared.account_id === row.account_id) return prepared;
      return await store.linkMessageIdentityWithClient(client, prepared.id, prepared.remote_jid, { phone: prepared.phone }) || prepared;
    });
  }

  async finish(row, status, errorCode, outcome, nextDelayMs = null) {
    const { rows: [finished] } = await this.pool.query(
      "UPDATE mek_whatsapp_messages SET" +
      " status=CASE WHEN status='PROCESSING' THEN $3 ELSE status END," +
      " error_code=CASE WHEN status='PROCESSING' THEN $4 ELSE error_code END," +
      " error_message=CASE WHEN status='PROCESSING' THEN NULL ELSE error_message END," +
      " dispatch_claim_token=NULL,dispatch_claim_until=NULL," +
      " dispatch_next_at=CASE WHEN status='PROCESSING' AND $6::integer IS NOT NULL" +
      " THEN now()+($6::integer*interval '1 millisecond') END,updated_at=now()," +
      " dispatch_audit=dispatch_audit || jsonb_build_object('attempt',dispatch_attempts,'outcome',$5::text," +
      " 'accountId',account_id,'at',now()) WHERE id=$1 AND dispatch_claim_token=$2 RETURNING *",
      [row.id, row.dispatch_claim_token, status, errorCode, outcome, nextDelayMs],
    );
    return finished || this.get(row.id);
  }

  retry(row, reason) {
    const usedAttempts = row.dispatch_attempts - row.dispatch_retry_base;
    if (usedAttempts >= this.maxAttempts) {
      return this.finish(row, "FAILED", row.message_details?.cta ? "CTA_RETRY_EXHAUSTED" : "RETRY_EXHAUSTED", reason + "_EXHAUSTED");
    }
    const delay = Math.min(this.retryDelayMs * 2 ** (usedAttempts - 1), 60000);
    return this.finish(row, row.message_details?.cta ? "CTA_PENDING" : "RETRY_WAIT", reason, reason, delay);
  }

  async dispatch(id = null) {
    await this.expireClaims(id);
    const row = await this.claim(id);
    if (!row) return id === null ? null : this.get(id);

    const accounts = await this.getAccounts();
    const original = accounts.find(account => account.id === row.dispatch_original_account_id);
    const requiredSession = row.dispatch_required_session_id;
    if (requiredSession) {
      const { rowCount } = await this.pool.query(
        "SELECT 1 FROM mek_accounts WHERE id=$1 AND COALESCE(pending_session_id,session_id)=$2",
        [row.dispatch_original_account_id, requiredSession],
      );
      if (!rowCount || (original && original.sessionId !== requiredSession)) {
        return this.finish(row, "FAILED", "WHATSAPP_IDENTITY_SESSION_CHANGED", "IDENTITY_SESSION_CHANGED");
      }
    }

    const account = canSend(original) ? original : row.dispatch_allow_failover && accounts.find(canSend);
    if (!account) return this.retry(row, "WHATSAPP_NOT_CONNECTED");
    const prepared = await this.prepare(row, account);
    if (!prepared) {
      await this.expireClaims(row.id);
      return this.retry(row, "WHATSAPP_NOT_CONNECTED");
    }
    const cta = prepared.message_details?.cta;
    if (cta && typeof account.manager.sendCtaUrl !== "function") {
      return this.finish(prepared, "FAILED", "CTA_UNSUPPORTED_PROVIDER", "CTA_UNSUPPORTED_PROVIDER");
    }
    let send;
    const input = { remoteJid: prepared.remote_jid, text: prepared.content, messageId: prepared.whatsapp_message_id };
    if (prepared.message_type === "IMAGE") {
      const { rows: [file] } = await this.pool.query(`SELECT object_key,mime_type,size FROM mek_message_media
        WHERE account_id=$1 AND message_id=$2 AND media_type='IMAGE'`, [prepared.account_id, prepared.id]);
      const image = file && await this.mediaStorage?.open(prepared.account_id, file.object_key);
      if (!image || image.size !== file.size) {
        image?.stream.destroy();
        return this.finish(prepared, "FAILED", "QUICK_REPLY_MEDIA_NOT_FOUND", "MEDIA_UNAVAILABLE");
      }
      let bytes;
      try { bytes = await buffer(image.stream); }
      catch { return this.finish(prepared, "FAILED", "QUICK_REPLY_MEDIA_NOT_FOUND", "MEDIA_UNAVAILABLE"); }
      if (bytes.length !== file.size) return this.finish(prepared, "FAILED", "QUICK_REPLY_MEDIA_NOT_FOUND", "MEDIA_UNAVAILABLE");
      const imageInput = { ...input, bytes, mimeType: file.mime_type };
      send = cta ? () => account.manager.sendCtaUrl({ ...imageInput, cta }) : () => account.manager.sendImage(imageInput);
    } else if (cta) {
      send = () => account.manager.sendCtaUrl({ ...input, cta });
    } else {
      if (prepared.message_details?.quickReplyLinkPreview) {
        input.linkPreview = toWhatsAppLinkPreview(await getQuickReplyLinkPreview(prepared.content));
      }
      send = () => account.manager.sendText(input);
    }

    const remainingMs = prepared.dispatch_claim_until.getTime() - Date.now();
    if (remainingMs <= 0) {
      return this.finish(prepared, "SEND_UNCONFIRMED", "SEND_UNCONFIRMED", "CLAIM_EXPIRED");
    }
    if (!canSend(account)) return this.retry(prepared, "WHATSAPP_NOT_CONNECTED");

    let result;
    try {
      result = await sendWithDeadline(send, Math.min(this.sendTimeoutMs, remainingMs));
      if (result?.id !== prepared.whatsapp_message_id) throw new Error("WHATSAPP_MESSAGE_ID_UNCONFIRMED");
    } catch (error) {
      if (error?.code === "WHATSAPP_NOT_CONNECTED") {
        return this.retry(prepared, "WHATSAPP_NOT_CONNECTED");
      }
      if (error?.safeToRetry === true) return this.retry(prepared, "WHATSAPP_TEMPORARY_UNAVAILABLE");
      if (error?.definitelyNotSent === true) {
        return this.finish(prepared, "FAILED", "WHATSAPP_PERMANENT_REJECTION", "PERMANENT_REJECTION");
      }
      return this.finish(prepared, "SEND_UNCONFIRMED", "SEND_UNCONFIRMED", "PROVIDER_UNCONFIRMED");
    }

    let message;
    try {
      message = await account.messageStore.markSent(prepared.request_id, prepared.whatsapp_message_id, result);
      if (!message) throw new Error("OUTBOUND_RESERVATION_UNAVAILABLE");
    } catch {
      return this.finish(prepared, "SEND_UNCONFIRMED", "SENT_BUT_PERSISTENCE_UNCONFIRMED", "ACCEPTED_PERSISTENCE_UNCONFIRMED");
    }

    const finished = await this.finish(prepared, "SENT", null, "ACCEPTED");
    try {
      await this.onSent?.({ message, account, sendResult: result, requestId: prepared.dispatch_request_id });
    } catch (error) {
      console.error("[OUTBOUND_QUEUE][ON_SENT]", error.code || error.name);
    }
    return finished;
  }

  async listFailures(limit = 50) {
    const capped = Math.min(100, Math.max(1, Number(limit) || 50));
    const { rows } = await this.pool.query(
      "SELECT id,dispatch_request_id AS request_id,account_id," +
      " dispatch_original_account_id,dispatch_attempts,dispatch_audit,status,error_code,created_at,updated_at" +
      " FROM mek_whatsapp_messages WHERE dispatch_original_account_id IS NOT NULL" +
      " AND status IN ('FAILED','SEND_UNCONFIRMED','ERROR') ORDER BY updated_at DESC,id DESC LIMIT $1",
      [Math.trunc(capped)],
    );
    return rows;
  }

  async retryFailed(id) {
    const { rows: [row] } = await this.pool.query(
      "UPDATE mek_whatsapp_messages SET status=CASE WHEN message_details ? 'cta' THEN 'CTA_PENDING' ELSE 'PENDING' END," +
      " error_code=NULL,error_message=NULL,updated_at=now()," +
      " dispatch_next_at=now(),dispatch_retry_base=dispatch_attempts," +
      " dispatch_audit=dispatch_audit || jsonb_build_object('attempt',dispatch_attempts,'outcome','MANUAL_RETRY','at',now())" +
      " WHERE id=$1 AND dispatch_original_account_id IS NOT NULL AND status='FAILED'" +
      " AND error_code IN ('RETRY_EXHAUSTED','CTA_RETRY_EXHAUSTED') AND sent_at IS NULL AND dispatch_claim_token IS NULL RETURNING *", [id],
    );
    return row || null;
  }
}
