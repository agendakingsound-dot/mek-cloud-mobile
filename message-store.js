import crypto from "crypto";
import { IdentityResolver, parseIdentity, PHONE_JID_PATTERN, PHONE_PATTERN } from "./identity-resolver.js";
import { createMediaStorage } from "./media-storage.js";
import { extractMessageContent } from "./whatsapp-message.js";

const DELIVERY_PROGRESS = ["PENDING", "SENT", "SERVER_ACK", "DELIVERED", "READ", "PLAYED"];
export const conversationArchiveTable = "mek_inbox_conversation_archives";
export const conversationRows = (accountParam, messagePredicate = "") => `
  WITH identity AS (
    SELECT m.id, m.account_id, m.remote_jid, m.direction, m.content, m.message_type, m.status,
           m.created_at, m.sent_at, m.received_at, m.customer_id, m.chat_id, m.lid, m.crm_conversation_id,
           c.name AS customer_name,
           COALESCE(
             c.phone,
             CASE WHEN m.customer_id IS NULL THEN COALESCE(
             substring(m.remote_jid FROM '${PHONE_JID_PATTERN}'),
             CASE WHEN m.remote_jid ~ '@(hosted[.])?lid$' THEN
               COALESCE(
                 substring(m.raw_payload #>> '{key,remoteJidAlt}' FROM '${PHONE_JID_PATTERN}'),
                 CASE WHEN m.phone ~ '${PHONE_PATTERN}'
                           AND m.phone <> substring(m.remote_jid FROM '^[0-9]+')
                      THEN m.phone END
               )
             END) END
           ) AS contact_phone
    FROM mek_whatsapp_messages m
    LEFT JOIN mek_customers c ON (c.account_id,c.id)=(m.account_id,m.customer_id)
    WHERE m.account_id=${accountParam} AND m.remote_jid !~ '@(broadcast|newsletter)$'
      ${messagePredicate ? `AND (${messagePredicate})` : ""}
  ), chat_messages AS (
    SELECT *, COALESCE('phone:' || contact_phone, 'jid:' || lid || '@lid', 'jid:' || remote_jid) AS conversation_key
    FROM identity
  )`;

const lidAddress = "@(hosted[.])?lid$";
const sharedPhonePattern = "^phone:([1-9][0-9]{9,14})$";
const verifiedPhone = `cm.contact_phone ~ '${PHONE_PATTERN}' AND (
  substring(cm.remote_jid FROM '${PHONE_JID_PATTERN}')=cm.contact_phone
  OR (cm.remote_jid ~ '${lidAddress}' AND (pn.customer_id IS NOT NULL OR
      substring(legacy.raw_payload #>> '{key,remoteJidAlt}' FROM '${PHONE_JID_PATTERN}')=cm.contact_phone))
)`;

export const sharedConversationRows = (accountParam, messagePredicate = "") => `
  ${conversationRows(accountParam, messagePredicate)}, inbox_proof AS (
    SELECT cm.*, CASE WHEN ${verifiedPhone} THEN cm.contact_phone END AS verified_phone,
      'account:' || cm.account_id || ':' || CASE WHEN cm.conversation_key LIKE 'jid:%'
        THEN cm.conversation_key ELSE 'jid:' || cm.remote_jid END AS scoped_key
    FROM chat_messages cm
    LEFT JOIN mek_customer_identities pn ON (pn.account_id,pn.customer_id,pn.value)=(cm.account_id,cm.customer_id,cm.contact_phone)
      AND pn.kind='PN' AND cm.remote_jid ~ '${lidAddress}'
    LEFT JOIN mek_whatsapp_messages legacy ON (legacy.account_id,legacy.id)=(cm.account_id,cm.id)
      AND cm.customer_id IS NULL AND cm.remote_jid ~ '${lidAddress}'
  ), inbox_keys AS (
    SELECT proof.*, COALESCE(crm_conversation_id,'phone:' || verified_phone,scoped_key) AS inbox_key
    FROM inbox_proof proof
  ), inbox_rows AS (
    SELECT keys.*, customer.id AS crm_customer_id, substring(inbox_key FROM '${sharedPhonePattern}') AS inbox_phone,
      COALESCE(keys.sent_at,keys.received_at,keys.created_at) AS message_at FROM inbox_keys keys
    LEFT JOIN mek_crm_identity_directory customer ON customer.identity_key=keys.inbox_key
  )`;

export function ensureCrmIdentityKey(client, identityKey) {
  return client.query(`INSERT INTO mek_crm_identity_directory(identity_key) VALUES ($1)
    ON CONFLICT (identity_key) DO NOTHING`, [identityKey]);
}

function setSharedConversation(client, accountParam, predicate, values, returnRows = false) {
  return client.query(`
    ${sharedConversationRows(accountParam, predicate)}, assignments AS (
      SELECT account_id,id,inbox_key,crm_customer_id,
        CASE WHEN crm_conversation_id LIKE 'phone:%' THEN inbox_key
             ELSE COALESCE('phone:' || verified_phone,inbox_key) END AS assigned_key
      FROM inbox_rows
    ), directory AS (
      INSERT INTO mek_crm_identity_directory(identity_key)
      SELECT DISTINCT assigned_key FROM assignments
      WHERE crm_customer_id IS NULL OR assigned_key<>inbox_key
      ORDER BY assigned_key ON CONFLICT (identity_key) DO NOTHING
    ), promoted_archive AS (
      INSERT INTO ${conversationArchiveTable}(conversation_id,archived_at)
      SELECT next.assigned_key,min(saved.archived_at) FROM assignments next
      LEFT JOIN ${conversationArchiveTable} saved ON saved.conversation_id=next.inbox_key
        AND NOT EXISTS (SELECT 1 FROM mek_whatsapp_messages fresh
          WHERE fresh.crm_conversation_id=saved.conversation_id AND fresh.live_inbound_at>saved.archived_at)
      WHERE next.assigned_key LIKE 'phone:%' AND next.assigned_key<>next.inbox_key
        AND NOT EXISTS (SELECT 1 FROM mek_whatsapp_messages existing
          WHERE existing.crm_conversation_id=next.assigned_key)
      GROUP BY next.assigned_key HAVING bool_and(saved.archived_at IS NOT NULL)
      ORDER BY next.assigned_key ON CONFLICT (conversation_id) DO NOTHING
    )
    UPDATE mek_whatsapp_messages m SET crm_conversation_id=next.assigned_key
    FROM assignments next
    WHERE (m.account_id,m.id)=(next.account_id,next.id)
      AND (m.crm_conversation_id IS NULL OR m.crm_conversation_id NOT LIKE 'phone:%')
      AND m.crm_conversation_id IS DISTINCT FROM next.assigned_key
    ${returnRows ? "RETURNING m.*" : ""}`, values);
}

const conversationTarget = `target AS (
  SELECT conversation_key FROM chat_messages
  WHERE conversation_key=$1 OR 'jid:' || remote_jid=$1 OR 'jid:' || lid || '@lid'=$1
  ORDER BY id DESC LIMIT 1
)`;

export async function ensureMessagingAccountsSchema(pool) {
  const identity = new IdentityResolver(pool, "primary");
  await identity.transaction(async client => {
    await client.query(`
      SELECT pg_advisory_xact_lock(hashtext('mek.messaging.schema'));
      CREATE TABLE IF NOT EXISTS mek_customers (
        account_id text NOT NULL REFERENCES mek_accounts(id),
        id bigserial,
        phone text,
        name text NOT NULL DEFAULT '',
        notes text NOT NULL DEFAULT '',
        source text NOT NULL DEFAULT '',
        merged_into bigint,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id,id),
        FOREIGN KEY (account_id,merged_into) REFERENCES mek_customers(account_id,id)
      );
      CREATE TABLE IF NOT EXISTS mek_customer_identities (
        account_id text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('PN','LID','MESSENGER')),
        value text NOT NULL,
        customer_id bigint NOT NULL,
        PRIMARY KEY (account_id,kind,value),
        FOREIGN KEY (account_id,customer_id) REFERENCES mek_customers(account_id,id)
      );
      CREATE TABLE IF NOT EXISTS mek_chats (
        account_id text NOT NULL REFERENCES mek_accounts(id),
        id bigserial,
        channel text NOT NULL,
        remote_key text NOT NULL,
        customer_id bigint,
        merged_into bigint,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id,id),
        UNIQUE (account_id,channel,remote_key),
        FOREIGN KEY (account_id,customer_id) REFERENCES mek_customers(account_id,id),
        FOREIGN KEY (account_id,merged_into) REFERENCES mek_chats(account_id,id)
      );
      CREATE TABLE IF NOT EXISTS mek_crm_identity_directory (
        identity_key text PRIMARY KEY,
        id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE mek_whatsapp_messages
        ADD COLUMN IF NOT EXISTS account_id text NOT NULL DEFAULT 'primary' REFERENCES mek_accounts(id),
        ADD COLUMN IF NOT EXISTS customer_id bigint,
        ADD COLUMN IF NOT EXISTS chat_id bigint,
        ADD COLUMN IF NOT EXISTS lid text,
        ADD COLUMN IF NOT EXISTS message_details jsonb NOT NULL DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS session_id text,
        ADD COLUMN IF NOT EXISTS live_inbound_at timestamptz,
        ADD COLUMN IF NOT EXISTS crm_conversation_id text;
      CREATE UNIQUE INDEX IF NOT EXISTS mek_messages_account_id
        ON mek_whatsapp_messages(account_id,id);
      CREATE INDEX IF NOT EXISTS mek_messages_conversation_live_inbound
        ON mek_whatsapp_messages(crm_conversation_id,live_inbound_at DESC) WHERE live_inbound_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS mek_message_media (
        account_id text NOT NULL,
        message_id bigint NOT NULL,
        object_key text NOT NULL,
        mime_type text NOT NULL,
        file_name text,
        size integer NOT NULL CHECK (size > 0),
        duration double precision,
        caption text,
        media_type text NOT NULL,
        sha256 text NOT NULL,
        PRIMARY KEY (account_id,message_id),
        FOREIGN KEY (account_id,message_id) REFERENCES mek_whatsapp_messages(account_id,id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS mek_messages_account_request
        ON mek_whatsapp_messages(account_id,request_id);
      CREATE UNIQUE INDEX IF NOT EXISTS mek_messages_account_provider_id
        ON mek_whatsapp_messages(account_id,whatsapp_message_id);
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mek_whatsapp_messages'::regclass AND conname='mek_messages_account_customer') THEN
          ALTER TABLE mek_whatsapp_messages
            ADD CONSTRAINT mek_messages_account_customer FOREIGN KEY (account_id,customer_id) REFERENCES mek_customers(account_id,id),
            ADD CONSTRAINT mek_messages_account_chat FOREIGN KEY (account_id,chat_id) REFERENCES mek_chats(account_id,id);
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS mek_messages_account_history ON mek_whatsapp_messages(account_id,id DESC);
      CREATE INDEX IF NOT EXISTS mek_messages_account_chat ON mek_whatsapp_messages(account_id,chat_id,id DESC);
    `);
  });

  // Existing rows stay in the original account and retain their message IDs and payloads.
  const store = new MessageStore(pool);
  let cursor = "0";
  for (;;) {
    const {rows} = await pool.query(`
      SELECT id,remote_jid,raw_payload FROM mek_whatsapp_messages
      WHERE account_id='primary' AND chat_id IS NULL AND id>$1
        AND remote_jid ~ '@(s[.]whatsapp[.]net|c[.]us|hosted|lid|hosted[.]lid|messenger|g[.]us)$'
      ORDER BY id LIMIT 250`, [cursor]);
    if (!rows.length) break;
    const groups = new Map();
    for (const row of rows) {
      const input = {
        alternateJid: row.raw_payload?.key?.remoteJidAlt,
        name: row.raw_payload?.pushName,
      };
      const key = JSON.stringify([row.remote_jid, input.alternateJid, input.name]);
      if (!groups.has(key)) groups.set(key, { remoteJid: row.remote_jid, input, ids: [] });
      groups.get(key).ids.push(row.id);
    }
    await identity.transaction(async client => {
      for (const {remoteJid,input,ids} of groups.values()) {
        await store.linkMessageIdentityWithClient(client, ids, remoteJid, input);
      }
    });
    cursor = rows.at(-1).id;
  }
  // Rows from previous app versions keep their account and local identity.
  // Backfill missing shared keys and directory entries without rewriting established keys.
  const {rows: [{ maximum }]} = await pool.query("SELECT COALESCE(max(id),0) AS maximum FROM mek_whatsapp_messages");
  cursor = "0";
  for (;;) {
    const {rows} = await pool.query(`
      SELECT m.account_id,m.id FROM mek_whatsapp_messages m
      LEFT JOIN mek_crm_identity_directory customer ON customer.identity_key=m.crm_conversation_id
      WHERE customer.id IS NULL AND m.id>$1 AND m.id<=$2 AND m.remote_jid !~ '@(broadcast|newsletter)$'
      ORDER BY m.id LIMIT 250`, [cursor, maximum]);
    if (!rows.length) break;
    const accounts = [...new Set(rows.map(row => row.account_id))];
    await setSharedConversation(pool, "ANY($1::text[])", "m.id=ANY($2::bigint[])", [accounts, rows.map(row => row.id)]);
    cursor = rows.at(-1).id;
  }
  // Keep legacy writers compatible while the historical rows are being linked.
  await pool.query(`ALTER TABLE mek_whatsapp_messages
    DROP CONSTRAINT IF EXISTS mek_whatsapp_messages_request_id_key,
    DROP CONSTRAINT IF EXISTS mek_whatsapp_messages_whatsapp_message_id_key`);
}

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

export function conversationMessage({ raw_payload, details, media, ...message }) {
  const recovered = raw_payload?.message ? extractMessageContent(raw_payload) : null;
  const visibleDetails = { ...recovered?.details, ...details };
  const recoveredType = recovered && recovered.type !== "UNKNOWN" ? recovered.type : null;
  return {
    ...message,
    content: message.content ?? recovered?.text ?? null,
    message_type: media?.media_type ?? recoveredType ?? message.message_type,
    ...(media ? { media } : {}),
    ...(Object.keys(visibleDetails).length ? { details: visibleDetails } : {}),
  };
}

export class MessageStore {
  constructor(pool, { accountId = "primary", sessionId = null, onInbound, mediaStorage = createMediaStorage() } = {}) {
    this.pool = pool;
    this.accountId = accountId;
    this.sessionId = sessionId;
    this.onInbound = onInbound;
    this.mediaStorage = mediaStorage;
    this.identity = new IdentityResolver(pool, accountId);
  }

  reserveOutbound(input) {
    return this.identity.transaction(client => this.reserveOutboundWithClient(client, input));
  }

  async reserveOutboundWithClient(client, { requestId, phone, remoteJid, content, messageId }) {
    const id = requestId || generateRequestId();
    await this.identity.lock(client);

    const inserted = await client.query(
      `INSERT INTO mek_whatsapp_messages AS existing
        (account_id,request_id,direction,remote_jid,phone,message_type,content,whatsapp_message_id,status,created_at,updated_at,session_id)
       VALUES ($6, $1, 'OUTBOUND', $2, $3, 'TEXT', $4, $5, 'PENDING', NOW(), NOW(), $7)
       ON CONFLICT (account_id,request_id) DO UPDATE
       SET status = 'PENDING',
           whatsapp_message_id = EXCLUDED.whatsapp_message_id,
           session_id = EXCLUDED.session_id,
           error_code = NULL,
           error_message = NULL,
           updated_at = NOW()
       WHERE existing.direction = 'OUTBOUND'
         AND existing.dispatch_original_account_id IS NULL
         AND existing.status = 'ERROR'
         AND existing.error_code = 'WHATSAPP_NOT_CONNECTED'
         AND existing.sent_at IS NULL
         AND existing.remote_jid = EXCLUDED.remote_jid
         AND existing.phone IS NOT DISTINCT FROM EXCLUDED.phone
         AND existing.content = EXCLUDED.content
       RETURNING *`,
      [id, remoteJid, phone, content, messageId, this.accountId,
        parseIdentity(remoteJid)?.kind === "MESSENGER" ? null : this.sessionId]
    );

    if (inserted.rows[0]) {
      const linked = await this.linkMessageIdentityWithClient(client, inserted.rows[0].id, remoteJid, { phone });
      return { message: linked ?? inserted.rows[0], duplicate: false };
    }

    const existing = await this.getByRequestId(id, client);
    if (!existing) throw new Error("Reserva concorrente indisponível.");
    return { message: existing, duplicate: true };
  }

  async linkMessageIdentityWithClient(client, id, remoteJid, input) {
    const identity = await this.identity.resolve({ ...input, remoteJid }, client);
    const batch = Array.isArray(id);
    const ids = batch ? id : [id];
    let linked;
    if (identity.chatId) {
      const {rows} = await client.query(`
        UPDATE mek_whatsapp_messages SET customer_id=$3,chat_id=$4,lid=COALESCE($5,lid),phone=COALESCE($6,phone)
        WHERE account_id=$1 AND id=ANY($2::bigint[]) ${batch ? "" : "RETURNING *"}`,
      [this.accountId, ids, identity.customerId, identity.chatId, identity.lid, identity.phone]);
      linked = rows[0];
    }
    const canPromoteLid = identity.customerId && identity.lid && identity.phone;
    const match = canPromoteLid
      ? `m.id=ANY($2::bigint[]) OR (m.customer_id=$3 AND m.remote_jid ~ '${lidAddress}'
          AND (m.crm_conversation_id IS NULL OR m.crm_conversation_id NOT LIKE 'phone:%'))`
      : "m.id=ANY($2::bigint[])";
    const values = canPromoteLid ? [this.accountId, ids, identity.customerId] : [this.accountId, ids];
    const assigned = await setSharedConversation(client, "$1", match, values, !batch);
    return assigned.rows.find(row => row.id === id) || linked || null;
  }

  async markSent(requestId, whatsappMessageId, rawPayload = null, providerMessageId = null) {
    const result = await this.pool.query(
      `UPDATE mek_whatsapp_messages
       SET status = CASE WHEN status IN ('PENDING','PROCESSING','SEND_UNCONFIRMED') THEN 'SENT' ELSE status END,
           whatsapp_message_id = COALESCE($4, whatsapp_message_id),
           raw_payload = COALESCE($3::jsonb, raw_payload),
           error_code = CASE WHEN status='SEND_UNCONFIRMED' THEN NULL ELSE error_code END,
           error_message = CASE WHEN status='SEND_UNCONFIRMED' THEN NULL ELSE error_message END,
           sent_at = COALESCE(sent_at, NOW()),
           updated_at = NOW()
       WHERE request_id = $1
         AND whatsapp_message_id = $2
         AND account_id = $5
       RETURNING *`,
      [requestId, whatsappMessageId, rawPayload ? JSON.stringify(rawPayload) : null, providerMessageId, this.accountId]
    );
    return result.rows[0] || null;
  }

  async markError(requestId, messageId, error) {
    const errorCode = String(error?.code || error?.name || "SEND_ERROR").slice(0, 100);
    const errorMessage = errorCode === "WHATSAPP_NOT_CONNECTED" ? "WhatsApp não conectado." : "Falha ao enviar mensagem.";

    const result = await this.pool.query(
      `UPDATE mek_whatsapp_messages
       SET status = 'ERROR',
           error_code = $2,
           error_message = $3,
           updated_at = NOW()
       WHERE request_id = $1
         AND whatsapp_message_id = $4
         AND account_id = $5
         AND status = 'PENDING'
       RETURNING *`,
      [requestId, errorCode, errorMessage, messageId, this.accountId]
    );
    return result.rows[0] || null;
  }

  async markUnconfirmed(requestId, messageId, accepted = false) {
    const { rows: [row] } = await this.pool.query(
      `UPDATE mek_whatsapp_messages SET status='SEND_UNCONFIRMED',error_code=$4,updated_at=now()
       WHERE account_id=$1 AND request_id=$2 AND whatsapp_message_id=$3 AND status='PENDING'
       RETURNING *`,
      [this.accountId, requestId, messageId, accepted ? "SENT_BUT_PERSISTENCE_UNCONFIRMED" : "SEND_UNCONFIRMED"],
    );
    return row || null;
  }

  async recordInbound({ remoteJid, phone, whatsappMessageId, messageType, content, rawPayload, occurredAt,
    direction = "INBOUND", notifyInbound = true, details = {}, media = null }) {
    const outbound = direction === "OUTBOUND";
    const storedDetails = JSON.stringify(details);
    const recoverable = Boolean(content) || storedDetails !== "{}";
    const { record, messageId } = await this.identity.transaction(async client => {
      await this.identity.lock(client);
      const result = await client.query(
        `INSERT INTO mek_whatsapp_messages
          (account_id,direction,remote_jid,phone,whatsapp_message_id,message_type,content,status,raw_payload,
           received_at,sent_at,created_at,updated_at,message_details,session_id,live_inbound_at)
         VALUES ($8,$9,$1,$2,$3,$4,$5,CASE WHEN $9='OUTBOUND' THEN 'SENT' ELSE 'RECEIVED' END,$6::jsonb,
           CASE WHEN $9='INBOUND' THEN COALESCE($7::timestamptz,NOW()) END,
           CASE WHEN $9='OUTBOUND' THEN COALESCE($7::timestamptz,NOW()) END,NOW(),NOW(),$10::jsonb,$11,
           CASE WHEN $12::boolean AND $3::text IS NOT NULL
                THEN LEAST(COALESCE($7::timestamptz,statement_timestamp()),statement_timestamp()) END)
         ON CONFLICT (account_id,whatsapp_message_id) DO NOTHING RETURNING *`,
        [
          remoteJid, phone || null, whatsappMessageId || null, messageType || "UNKNOWN", content || null,
          JSON.stringify(rawPayload || {}), occurredAt || null, this.accountId, direction, storedDetails,
          rawPayload?.channel ? null : (rawPayload?.sessionId || this.sessionId),
          !outbound && notifyInbound,
        ],
      );
      const row = result.rows[0];
      const identityInput = { phone, name: outbound ? undefined : rawPayload?.pushName, alternateJid: rawPayload?.key?.remoteJidAlt };
      if (row) {
        const linked = await this.linkMessageIdentityWithClient(client, row.id, remoteJid, identityInput);
        return { record: linked ?? row, messageId: row.id };
      }
      if (whatsappMessageId && (media || recoverable || (!outbound && (identityInput.alternateJid || phone)))) {
        const { rows: [duplicate] } = await client.query(
          `SELECT id FROM mek_whatsapp_messages WHERE account_id=$1 AND remote_jid=$2
           AND whatsapp_message_id=$3 AND direction=$4`,
          [this.accountId, remoteJid, whatsappMessageId, direction],
        );
        if (duplicate && !outbound && (identityInput.alternateJid || phone)) {
          await this.linkMessageIdentityWithClient(client, duplicate.id, remoteJid, identityInput);
        }
        if (duplicate && recoverable) {
          await client.query(`UPDATE mek_whatsapp_messages SET content=COALESCE(content,$3::text),
            message_type=CASE WHEN content IS NULL AND $3::text IS NOT NULL THEN COALESCE($4::text,message_type) ELSE message_type END,
            message_details=$5::jsonb || message_details
            WHERE account_id=$1 AND id=$2 AND ((content IS NULL AND $3::text IS NOT NULL) OR ($5::jsonb || message_details) <> message_details)`,
          [this.accountId, duplicate.id, content || null, messageType || null, storedDetails]);
        }
        return { record: null, messageId: duplicate?.id };
      }
      return { record: null, messageId: null };
    });
    const attachment = messageId && media?.download && this.mediaStorage
      ? this.recordMedia(messageId, media).catch(error => console.error("[MESSAGING][MEDIA_STORE]", error.code || error.name))
      : null;
    const remote = parseIdentity(remoteJid);
    const phoneKnown = remote?.kind === "PN" || (remote?.kind === "LID" && remote.value !== record?.phone);
    if (!outbound && notifyInbound && remote && ["PN", "LID"].includes(remote.kind) && record && this.onInbound && !rawPayload?.channel) {
      try { await this.onInbound({ phone: phoneKnown ? record.phone : null, whatsappMessageId, content,
        rawPayload, occurredAt: record.received_at, message: record }); }
      catch (error) { console.error("[MESSAGING][INBOUND_HOOK]", error.code || error.name); }
    }
    await attachment;
    return record;
  }

  async recordMedia(messageId, media) {
    await this.identity.transaction(async client => {
      // Lock only this attachment, leaving identity and message receipts free during transfer.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('mek.message.media'), hashtext($1))",
        [`${this.accountId}:${messageId}`]);
      const existing = await client.query("SELECT 1 FROM mek_message_media WHERE account_id=$1 AND message_id=$2",
        [this.accountId, messageId]);
      if (existing.rowCount) return;
      const file = await this.mediaStorage.put({ ...media, accountId: this.accountId, messageId });
      await client.query(`INSERT INTO mek_message_media
        (account_id,message_id,object_key,mime_type,file_name,size,duration,caption,media_type,sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [this.accountId, messageId, file.objectKey, file.mimeType, file.fileName, file.size,
        file.duration, file.caption, file.mediaType, file.sha256]);
    });
  }

  async recordIdentityMapping(lid, pn) {
    if (parseIdentity(lid)?.kind !== "LID" || parseIdentity(pn)?.kind !== "PN") return null;
    return this.identity.transaction(async client => {
      const identity = await this.identity.resolve({ remoteJid: lid, alternateJid: pn, createChat: false }, client);
      if (identity.customerId && identity.phone) await setSharedConversation(client, "$1", `m.customer_id=$2
        AND m.remote_jid ~ '${lidAddress}' AND (m.crm_conversation_id IS NULL OR m.crm_conversation_id NOT LIKE 'phone:%')`,
      [this.accountId, identity.customerId]);
      return identity;
    });
  }

  async hasRecentMessengerInbound(remoteJid, pageId) {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM mek_whatsapp_messages
       WHERE remote_jid=$1 AND direction='INBOUND' AND raw_payload->>'pageId'=$2 AND account_id=$3
         AND received_at > now() - interval '24 hours'
         AND received_at <= now() + interval '1 minute'
       LIMIT 1`,
      [remoteJid, pageId, this.accountId],
    );
    return rowCount === 1;
  }

  async updateDeliveryByWhatsAppId(whatsappMessageId, status) {
    if (!whatsappMessageId || !(status === "ERROR" || DELIVERY_PROGRESS.includes(status))) return null;

    const result = await this.pool.query(
      `UPDATE mek_whatsapp_messages
       SET status = $2,
           delivered_at = CASE WHEN $2 IN ('DELIVERED','READ','PLAYED') THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
           read_at = CASE WHEN $2 IN ('READ','PLAYED') THEN COALESCE(read_at, NOW()) ELSE read_at END,
           error_code = CASE WHEN $2 = 'ERROR' THEN error_code ELSE NULL END,
           error_message = CASE WHEN $2 = 'ERROR' THEN error_message ELSE NULL END,
           updated_at = NOW()
       WHERE whatsapp_message_id = $1
         AND account_id = $4
         AND direction = 'OUTBOUND'
         AND (
           ($2 = 'ERROR' AND status = 'PENDING')
           OR ($2 <> 'PENDING' AND array_position($3::text[], $2) > COALESCE(array_position($3::text[], status), 0))
         )
       RETURNING *`,
      [whatsappMessageId, status, DELIVERY_PROGRESS, this.accountId]
    );
    return result.rows[0] || null;
  }

  async expirePending(requestId = null, connection = this.pool) {
    return connection.query(
      `UPDATE mek_whatsapp_messages
       SET status='SEND_UNCONFIRMED',error_code='SEND_UNCONFIRMED',updated_at=now()
       WHERE account_id=$1 AND status='PENDING' AND direction='OUTBOUND'
         AND dispatch_original_account_id IS NULL
         AND updated_at <= now() - interval '10 minutes'
         AND ($2::text IS NULL OR request_id=$2)`,
      [this.accountId, requestId],
    );
  }

  async getByRequestId(requestId, connection = this.pool) {
    await this.expirePending(requestId, connection);
    const result = await connection.query(
      `SELECT * FROM mek_whatsapp_messages WHERE request_id = $1 AND account_id=$2 LIMIT 1`,
      [requestId, this.accountId]
    );
    return result.rows[0] || null;
  }

  async getRetryContentByWhatsAppId(whatsappMessageId) {
    if (!whatsappMessageId) return null;

    const result = await this.pool.query(
      `SELECT message_type, content
       FROM mek_whatsapp_messages
       WHERE whatsapp_message_id = $1
         AND account_id = $2
         AND direction = 'OUTBOUND'
       LIMIT 1`,
      [whatsappMessageId, this.accountId]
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
      `${conversationRows("$5")},
       latest AS (
         SELECT conversation_key, MAX(id) AS last_id
         FROM chat_messages
         GROUP BY conversation_key
         HAVING $1 = '' OR BOOL_OR(
           strpos(lower(conversation_key), lower($1)) > 0
           OR ($2 <> '' AND strpos(COALESCE(contact_phone, ''), $2) > 0)
           OR strpos(lower(COALESCE(content, '')), lower($1)) > 0
           OR strpos(lower(COALESCE(customer_name, '')), lower($1)) > 0
         )
       )
       SELECT m.conversation_key AS key, m.contact_phone AS phone, m.remote_jid AS jid,
              m.id AS "lastId", m.content AS "lastContent", m.message_type AS "lastType",
              m.direction AS "lastDirection", m.status AS "lastStatus",
              COALESCE(m.sent_at, m.received_at, m.created_at) AS "lastAt",
              m.customer_id AS "customerId",m.customer_name AS "customerName",m.chat_id AS "chatId"
       FROM latest
       JOIN chat_messages m ON m.id = latest.last_id
       WHERE ($3::bigint IS NULL OR latest.last_id < $3)
       ORDER BY latest.last_id DESC
       LIMIT $4`,
      [search, searchPhone, before, limit + 1, this.accountId]
    );
    const conversations = result.rows.slice(0, limit).map(({ customerId, customerName, chatId, ...row }) => ({
      ...row,
      ...(customerId ? { customerId, customerName } : {}),
      ...(chatId ? { chatId } : {}),
    }));
    return { conversations, nextBefore: result.rows.length > limit ? conversations.at(-1).lastId : null };
  }

  async listConversationMessages(key, { before = null, limit = 50 } = {}) {
    const result = await this.pool.query(
      `${conversationRows("$4")}, ${conversationTarget}
       SELECT cm.id, cm.direction, cm.content, cm.message_type, cm.status, cm.created_at, cm.sent_at, cm.received_at,
              m.message_details AS details, m.raw_payload,
              CASE WHEN a.message_id IS NOT NULL THEN jsonb_build_object(
                'media_type',a.media_type,'mime_type',a.mime_type,'file_name',a.file_name,
                'size',a.size,'duration',a.duration,'caption',a.caption
              ) END AS media
       FROM chat_messages cm
       JOIN mek_whatsapp_messages m ON (m.account_id,m.id)=(cm.account_id,cm.id)
       LEFT JOIN mek_message_media a ON (a.account_id,a.message_id)=(cm.account_id,cm.id)
       WHERE cm.conversation_key=(SELECT conversation_key FROM target) AND ($2::bigint IS NULL OR cm.id < $2)
       ORDER BY cm.id DESC
       LIMIT $3`,
      [key, before, limit + 1, this.accountId]
    );
    const messages = result.rows.slice(0, limit).map(conversationMessage);
    const nextBefore = result.rows.length > limit ? messages.at(-1).id : null;
    return { messages: messages.reverse(), nextBefore };
  }

  async openConversationMedia(key, messageId) {
    if (!this.mediaStorage) return null;
    const { rows: [media] } = await this.pool.query(`${conversationRows("$3")}, ${conversationTarget}
      SELECT a.object_key,a.mime_type,a.file_name,a.size,a.media_type
      FROM chat_messages cm
      JOIN mek_message_media a ON (a.account_id,a.message_id)=(cm.account_id,cm.id)
      WHERE cm.id=$2 AND cm.conversation_key=(SELECT conversation_key FROM target)`,
    [key, messageId, this.accountId]);
    if (!media) return null;
    const file = await this.mediaStorage.open(this.accountId, media.object_key);
    if (!file) return null;
    if (file.size !== media.size) {
      file.stream.destroy();
      return null;
    }
    return { ...media, stream: file.stream };
  }

  async getConversationTarget(key) {
    const {rows: [row]} = await this.pool.query(
      `${conversationRows("$2")}
       SELECT remote_jid,contact_phone FROM chat_messages
       WHERE (conversation_key=$1 OR 'jid:' || remote_jid=$1 OR 'jid:' || lid || '@lid'=$1)
       ORDER BY id DESC LIMIT 1`,
      [key, this.accountId],
    );
    if (row?.contact_phone) return { phone: row.contact_phone, remoteJid: row.contact_phone + "@s.whatsapp.net" };
    const identity = parseIdentity(row?.remote_jid);
    return identity?.kind === "LID" ? { phone: null, remoteJid: identity.value + "@lid" } : null;
  }

  async list({ phone = null, direction = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const values = [this.accountId];
    const clauses = ["m.account_id = $1"];

    if (phone) {
      values.push(normalizePhone(phone));
      clauses.push(`(CASE WHEN m.customer_id IS NULL THEN m.phone ELSE c.phone END) = $${values.length}`);
    }

    if (direction) {
      const normalizedDirection = String(direction).toUpperCase();
      if (["INBOUND", "OUTBOUND"].includes(normalizedDirection)) {
        values.push(normalizedDirection);
        clauses.push(`direction = $${values.length}`);
      }
    }

    values.push(safeLimit);
    const where = `WHERE ${clauses.join(" AND ")}`;

    const result = await this.pool.query(
      `SELECT m.id, m.request_id, m.direction, (CASE WHEN m.customer_id IS NULL THEN m.phone ELSE c.phone END) AS phone,
              m.remote_jid,m.whatsapp_message_id,m.account_id,m.customer_id,m.chat_id,m.lid,
              m.message_type,m.content,m.status,m.error_code,m.error_message,
              m.created_at,m.sent_at,m.received_at,m.delivered_at,m.read_at,m.updated_at
       FROM mek_whatsapp_messages m
       LEFT JOIN mek_customers c ON (c.account_id,c.id)=(m.account_id,m.customer_id)
       ${where}
       ORDER BY m.id DESC
       LIMIT $${values.length}`,
      values
    );

    return result.rows;
  }
}
