import crypto from "crypto";

const DELIVERY_PROGRESS = ["PENDING", "SENT", "SERVER_ACK", "DELIVERED", "READ", "PLAYED"];
const PHONE_PATTERN = "^[1-9][0-9]{9,14}$";
const PHONE_JID_PATTERN = "^([1-9][0-9]{9,14})(?:_[0-9]+)?(?::[0-9]+)?@(s[.]whatsapp[.]net|c[.]us|hosted)$";
export const CONVERSATION_ROWS = `
  WITH identity AS (
    SELECT id, remote_jid, direction, content, message_type, status, created_at, sent_at, received_at,
           COALESCE(
             substring(remote_jid FROM '${PHONE_JID_PATTERN}'),
             CASE WHEN remote_jid ~ '@(hosted[.])?lid$' THEN
               COALESCE(
                 substring(raw_payload #>> '{key,remoteJidAlt}' FROM '${PHONE_JID_PATTERN}'),
                 CASE WHEN phone ~ '${PHONE_PATTERN}'
                           AND phone <> substring(remote_jid FROM '^[0-9]+')
                      THEN phone END
               )
             END
           ) AS contact_phone
    FROM mek_whatsapp_messages
    WHERE remote_jid !~ '@(broadcast|newsletter)$'
  ), chat_messages AS (
    SELECT *, COALESCE('phone:' || contact_phone, 'jid:' || remote_jid) AS conversation_key
    FROM identity
  )`;

export function normalizePhone(value) {
  const input = String(value || "").trim();
  let digits = input.replace(/\D/g, "");

  if (!input.startsWith("+") && (digits.length === 10 || digits.length === 11)) {
    digits = `55${digits}`;
  }

  if (digits.length < 10 || digits.length > 15) {
    throw new Error("INVALID_PHONE_NUMBER");
  }

  return digits;
}

export function phoneToJid(phone) {
  return `${normalizePhone(phone)}@s.whatsapp.net`;
}

export function generateRequestId() {
  return `mek-${crypto.randomUUID()}`;
}

export class MessageStore {
  constructor(pool, { onInbound } = {}) {
    this.pool = pool;
    this.onInbound = onInbound;
  }

  async reserveOutbound({ requestId, phone, remoteJid, content, messageId }) {
    const id = requestId || generateRequestId();

    const inserted = await this.pool.query(
      `INSERT INTO mek_whatsapp_messages AS existing
        (request_id, direction, remote_jid, phone, message_type, content, whatsapp_message_id, status, created_at, updated_at)
       VALUES ($1, 'OUTBOUND', $2, $3, 'TEXT', $4, $5, 'PENDING', NOW(), NOW())
       ON CONFLICT (request_id) DO UPDATE
       SET status = 'PENDING',
           whatsapp_message_id = EXCLUDED.whatsapp_message_id,
           error_code = NULL,
           error_message = NULL,
           updated_at = NOW()
       WHERE existing.direction = 'OUTBOUND'
         AND existing.status = 'ERROR'
         AND existing.error_code = 'WHATSAPP_NOT_CONNECTED'
         AND existing.sent_at IS NULL
         AND existing.phone = EXCLUDED.phone
         AND existing.content = EXCLUDED.content
       RETURNING *`,
      [id, remoteJid, phone, content, messageId]
    );

    if (inserted.rows[0]) {
      return { message: inserted.rows[0], duplicate: false };
    }

    const existing = await this.getByRequestId(id);
    if (!existing) throw new Error("Reserva concorrente indisponível.");
    return { message: existing, duplicate: true };
  }

  async markSent(requestId, whatsappMessageId, rawPayload = null, providerMessageId = null) {
    const result = await this.pool.query(
      `UPDATE mek_whatsapp_messages
       SET status = CASE WHEN status = 'PENDING' THEN 'SENT' ELSE status END,
           whatsapp_message_id = COALESCE($4, whatsapp_message_id),
           raw_payload = COALESCE($3::jsonb, raw_payload),
           sent_at = COALESCE(sent_at, NOW()),
           updated_at = NOW()
       WHERE request_id = $1
         AND whatsapp_message_id = $2
       RETURNING *`,
      [requestId, whatsappMessageId, rawPayload ? JSON.stringify(rawPayload) : null, providerMessageId]
    );
    return result.rows[0] || null;
  }

  async markError(requestId, messageId, error) {
    const errorCode = String(error?.code || error?.name || "SEND_ERROR").slice(0, 100);
    const errorMessage = String(error?.message || "Falha ao enviar mensagem.").slice(0, 1000);

    const result = await this.pool.query(
      `UPDATE mek_whatsapp_messages
       SET status = 'ERROR',
           error_code = $2,
           error_message = $3,
           updated_at = NOW()
       WHERE request_id = $1
         AND whatsapp_message_id = $4
         AND status = 'PENDING'
       RETURNING *`,
      [requestId, errorCode, errorMessage, messageId]
    );
    return result.rows[0] || null;
  }

  async recordInbound({ remoteJid, phone, whatsappMessageId, messageType, content, rawPayload, occurredAt }) {
    const result = await this.pool.query(
      `INSERT INTO mek_whatsapp_messages
        (direction, remote_jid, phone, whatsapp_message_id, message_type, content, status, raw_payload, received_at, created_at, updated_at)
       VALUES ('INBOUND', $1, $2, $3, $4, $5, 'RECEIVED', $6::jsonb, COALESCE($7::timestamptz,NOW()), NOW(), NOW())
       ON CONFLICT (whatsapp_message_id) DO NOTHING
       RETURNING *`,
      [
        remoteJid,
        phone || null,
        whatsappMessageId || null,
        messageType || "UNKNOWN",
        content || null,
        JSON.stringify(rawPayload || {}),
        occurredAt || null,
      ]
    );
    const record = result.rows[0] || null;
    if (record && this.onInbound && phone && !rawPayload?.channel) {
      try { await this.onInbound({ phone, whatsappMessageId, content, rawPayload, occurredAt: record.received_at }); }
      catch (error) { console.error("[MESSAGING][INBOUND_HOOK]", error.code || error.name); }
    }
    return record;
  }

  async hasRecentMessengerInbound(remoteJid, pageId) {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM mek_whatsapp_messages
       WHERE remote_jid=$1 AND direction='INBOUND' AND raw_payload->>'pageId'=$2
         AND received_at > now() - interval '24 hours'
         AND received_at <= now() + interval '1 minute'
       LIMIT 1`,
      [remoteJid, pageId],
    );
    return rowCount === 1;
  }

  async updateDeliveryByWhatsAppId(whatsappMessageId, status) {
    if (!whatsappMessageId || !status) return null;

    const result = await this.pool.query(
      `UPDATE mek_whatsapp_messages
       SET status = $2,
           delivered_at = CASE WHEN $2 IN ('DELIVERED','READ','PLAYED') THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
           read_at = CASE WHEN $2 IN ('READ','PLAYED') THEN COALESCE(read_at, NOW()) ELSE read_at END,
           error_code = CASE WHEN $2 = 'ERROR' THEN error_code ELSE NULL END,
           error_message = CASE WHEN $2 = 'ERROR' THEN error_message ELSE NULL END,
           updated_at = NOW()
       WHERE whatsapp_message_id = $1
         AND direction = 'OUTBOUND'
         AND (
           ($2 = 'ERROR' AND status IN ('PENDING', 'SENT'))
           OR ($2 <> 'PENDING' AND array_position($3::text[], $2) > COALESCE(array_position($3::text[], status), 0))
         )
       RETURNING *`,
      [whatsappMessageId, status, DELIVERY_PROGRESS]
    );
    return result.rows[0] || null;
  }

  async getByRequestId(requestId) {
    const result = await this.pool.query(
      `SELECT * FROM mek_whatsapp_messages WHERE request_id = $1 LIMIT 1`,
      [requestId]
    );
    return result.rows[0] || null;
  }

  async getRetryContentByWhatsAppId(whatsappMessageId) {
    if (!whatsappMessageId) return null;

    const result = await this.pool.query(
      `SELECT message_type, content
       FROM mek_whatsapp_messages
       WHERE whatsapp_message_id = $1
         AND direction = 'OUTBOUND'
       LIMIT 1`,
      [whatsappMessageId]
    );

    const row = result.rows[0];
    if (!row) return null;

    if (row.message_type === "TEXT" && row.content) {
      return { conversation: row.content };
    }

    return null;
  }

  async listConversations({ search = "", before = null, limit = 40 } = {}) {
    const phoneDigits = search.replace(/\D/g, "");
    const searchPhone = phoneDigits.length >= 3 && /^[+\d\s().-]+$/.test(search) ? phoneDigits : "";
    const result = await this.pool.query(
      `${CONVERSATION_ROWS},
       latest AS (
         SELECT conversation_key, MAX(id) AS last_id
         FROM chat_messages
         GROUP BY conversation_key
         HAVING $1 = '' OR BOOL_OR(
           strpos(lower(conversation_key), lower($1)) > 0
           OR ($2 <> '' AND strpos(COALESCE(contact_phone, ''), $2) > 0)
           OR strpos(lower(COALESCE(content, '')), lower($1)) > 0
         )
       )
       SELECT m.conversation_key AS key, m.contact_phone AS phone, m.remote_jid AS jid,
              m.id AS "lastId", m.content AS "lastContent", m.message_type AS "lastType",
              m.direction AS "lastDirection", m.status AS "lastStatus",
              COALESCE(m.sent_at, m.received_at, m.created_at) AS "lastAt"
       FROM latest
       JOIN chat_messages m ON m.id = latest.last_id
       WHERE ($3::bigint IS NULL OR latest.last_id < $3)
       ORDER BY latest.last_id DESC
       LIMIT $4`,
      [search, searchPhone, before, limit + 1]
    );
    const conversations = result.rows.slice(0, limit);
    return { conversations, nextBefore: result.rows.length > limit ? conversations.at(-1).lastId : null };
  }

  async listConversationMessages(key, { before = null, limit = 50 } = {}) {
    const result = await this.pool.query(
      `${CONVERSATION_ROWS}
       SELECT id, direction, content, message_type, status, created_at, sent_at, received_at
       FROM chat_messages
       WHERE conversation_key = $1 AND ($2::bigint IS NULL OR id < $2)
       ORDER BY id DESC
       LIMIT $3`,
      [key, before, limit + 1]
    );
    const messages = result.rows.slice(0, limit);
    const nextBefore = result.rows.length > limit ? messages.at(-1).id : null;
    return { messages: messages.reverse(), nextBefore };
  }

  async list({ phone = null, direction = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const values = [];
    const clauses = [];

    if (phone) {
      values.push(normalizePhone(phone));
      clauses.push(`phone = $${values.length}`);
    }

    if (direction) {
      const normalizedDirection = String(direction).toUpperCase();
      if (["INBOUND", "OUTBOUND"].includes(normalizedDirection)) {
        values.push(normalizedDirection);
        clauses.push(`direction = $${values.length}`);
      }
    }

    values.push(safeLimit);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

    const result = await this.pool.query(
      `SELECT id, request_id, direction, phone, remote_jid, whatsapp_message_id,
              message_type, content, status, error_code, error_message,
              created_at, sent_at, received_at, delivered_at, read_at, updated_at
       FROM mek_whatsapp_messages
       ${where}
       ORDER BY id DESC
       LIMIT $${values.length}`,
      values
    );

    return result.rows;
  }
}
