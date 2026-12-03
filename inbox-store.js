import { PHONE_JID_PATTERN, PHONE_PATTERN } from "./identity-resolver.js";
import { conversationMessage, conversationRows } from "./message-store.js";

const inboxKeyPattern = /^(?:phone:[1-9]\d{9,14}|account:[A-Za-z0-9_-]{1,64}:jid:[^\s/\\]{1,145})$/;
const cursorPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([1-9]\d{0,18})$/;
const maxId = 9223372036854775807n;
const microsecondFormat = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

const lidAddress = "@(hosted[.])?lid$";
const verifiedPhone = `cm.contact_phone ~ '${PHONE_PATTERN}' AND (
  substring(cm.remote_jid FROM '${PHONE_JID_PATTERN}')=cm.contact_phone
  OR (cm.remote_jid ~ '${lidAddress}' AND (pn.customer_id IS NOT NULL OR
      substring(legacy.raw_payload #>> '{key,remoteJidAlt}' FROM '${PHONE_JID_PATTERN}')=cm.contact_phone))
)`;

const inboxRows = `${conversationRows("ANY($1::text[])")},
  inbox_rows AS (
    SELECT cm.*,
      CASE WHEN ${verifiedPhone} THEN 'phone:' || cm.contact_phone
           ELSE 'account:' || cm.account_id || ':' ||
             CASE WHEN cm.conversation_key LIKE 'jid:%' THEN cm.conversation_key ELSE 'jid:' || cm.remote_jid END
      END AS inbox_key,
      CASE WHEN ${verifiedPhone} THEN cm.contact_phone END AS inbox_phone,
      COALESCE(cm.sent_at,cm.received_at,cm.created_at) AS message_at
    FROM chat_messages cm
    LEFT JOIN mek_customer_identities pn ON (pn.account_id,pn.customer_id,pn.value)=(cm.account_id,cm.customer_id,cm.contact_phone)
      AND pn.kind='PN' AND cm.remote_jid ~ '${lidAddress}'
    LEFT JOIN mek_whatsapp_messages legacy ON (legacy.account_id,legacy.id)=(cm.account_id,cm.id)
      AND cm.customer_id IS NULL AND cm.remote_jid ~ '${lidAddress}'
  )`;

function sourceRows(rows) {
  return `source_first AS (
    SELECT DISTINCT ON (inbox_key,account_id) inbox_key,account_id,id,message_at
    FROM ${rows}
    ORDER BY inbox_key,account_id,message_at,id
  ), sources AS (
    SELECT inbox_key,
      array_agg(account_id ORDER BY message_at,id) AS source_account_ids
    FROM source_first
    GROUP BY inbox_key
  )`;
}

export function isInboxConversationKey(value) {
  return typeof value === "string" && inboxKeyPattern.test(value);
}

function decodeCursor(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,90}$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  const parsed = cursorPattern.exec(decoded);
  if (!parsed || Buffer.from(decoded).toString("base64url") !== value || BigInt(parsed[2]) > maxId) return null;
  const date = new Date(parsed[1]);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 23) !== parsed[1].slice(0, 23)) return null;
  return { timestamp: parsed[1], id: parsed[2] };
}

export function isInboxCursor(value) {
  return decodeCursor(value) !== null;
}

function cursor(before) {
  if (before == null) return {};
  const decoded = decodeCursor(before);
  if (!decoded) throw new Error("INVALID_INBOX_CURSOR");
  return decoded;
}

function nextCursor(row, id) {
  return Buffer.from(`${row.cursor_at}|${id}`).toString("base64url");
}

export async function listInboxConversations(pool, {
  accountIds, visibleAccountIds = accountIds, search = "", before = null, limit = 40,
}) {
  const { timestamp = null, id = null } = cursor(before);
  const digits = search.replace(/\D/g, "");
  const phoneSearch = digits.length >= 3 && /^[+\d\s().-]+$/.test(search) ? digits : "";
  const { rows } = await pool.query(`
    ${inboxRows},
    scoped AS (
      SELECT * FROM inbox_rows WHERE account_id=ANY($2::text[])
    ), matched AS (
      SELECT DISTINCT inbox_key FROM scoped
      WHERE $3='' OR strpos(lower(inbox_key),lower($3))>0
        OR ($4<>'' AND strpos(COALESCE(inbox_phone,''),$4)>0)
        OR strpos(lower(COALESCE(content,'')),lower($3))>0
        OR strpos(lower(COALESCE(customer_name,'')),lower($3))>0
    ), latest AS (
      SELECT DISTINCT ON (m.inbox_key) m.*
      FROM scoped m JOIN matched k USING(inbox_key)
      ORDER BY m.inbox_key,m.message_at DESC,m.id DESC
    ), source_input AS (
      SELECT m.inbox_key,m.account_id,m.id,m.message_at
      FROM inbox_rows m JOIN matched k USING(inbox_key)
    ), ${sourceRows("source_input")}
    SELECT m.inbox_key AS key,m.inbox_phone AS phone,m.remote_jid AS jid,
      m.id AS "lastId",m.message_type AS "lastType",m.content AS "lastContent",m.message_at AS "lastAt",
      m.direction AS "lastDirection",m.status AS "lastStatus",
      m.customer_id AS "customerId",m.customer_name AS "customerName",m.chat_id AS "chatId",
      s.source_account_ids[1] AS "ownerAccountId",m.account_id AS "lastAccountId",
      s.source_account_ids AS "sourceAccountIds",
      to_char(m.message_at AT TIME ZONE 'UTC','${microsecondFormat}') AS cursor_at
    FROM latest m JOIN sources s USING(inbox_key)
    WHERE $5::timestamptz IS NULL OR (m.message_at,m.id)<($5::timestamptz,$6::bigint)
    ORDER BY m.message_at DESC,m.id DESC LIMIT $7`,
  [visibleAccountIds, accountIds, search, phoneSearch, timestamp, id, limit + 1]);
  const page = rows.slice(0, limit);
  const nextBefore = rows.length > limit && page.length ? nextCursor(page.at(-1), page.at(-1).lastId) : null;
  return { conversations: page.map(({ cursor_at: _cursorAt, ...conversation }) => conversation), nextBefore };
}

function sessionId(value) {
  return typeof value === "string" && value.length <= 256 && value.trim() && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
}

export async function getInboxConversation(pool, { accountIds, key, before = null, limit = 50 }) {
  const { timestamp = null, id = null } = cursor(before);
  if (!isInboxConversationKey(key)) return null;
  const { rows } = await pool.query(`
    ${inboxRows},
    target AS (
      SELECT inbox_key,inbox_phone FROM inbox_rows
      WHERE inbox_key=$2 OR ('account:' || account_id || ':jid:' || remote_jid)=$2
        OR ('account:' || account_id || ':jid:' || lid || '@lid')=$2
      ORDER BY (inbox_key=$2) DESC,message_at DESC,id DESC LIMIT 1
    ), thread AS (
      SELECT m.* FROM inbox_rows m JOIN target t USING(inbox_key)
    ), ${sourceRows("thread")}, page AS (
      SELECT * FROM thread
      WHERE $3::timestamptz IS NULL OR (message_at,id)<($3::timestamptz,$4::bigint)
      ORDER BY message_at DESC,id DESC LIMIT $5
    )
    SELECT t.inbox_key,t.inbox_phone AS phone,
      s.source_account_ids[1] AS "ownerAccountId",s.source_account_ids AS "sourceAccountIds",
      owner.conversation_key AS "conversationKey",owner.customer_id AS "customerId",
      owner.customer_name AS "customerName",owner.chat_id AS "chatId",
      p.id,p.account_id,p.remote_jid,p.customer_id,p.chat_id,p.conversation_key,
      p.direction,p.content,p.message_type,p.status,p.created_at,p.sent_at,p.received_at,
      p.message_at AS timestamp,to_char(p.message_at AT TIME ZONE 'UTC','${microsecondFormat}') AS cursor_at,
      m.whatsapp_message_id AS message_id,m.session_id,m.message_details AS details,m.raw_payload,
      CASE WHEN a.message_id IS NOT NULL THEN jsonb_build_object(
        'media_type',a.media_type,'mime_type',a.mime_type,'file_name',a.file_name,
        'size',a.size,'duration',a.duration,'caption',a.caption
      ) END AS media
    FROM target t JOIN sources s USING(inbox_key)
    JOIN LATERAL (
      SELECT conversation_key,customer_id,customer_name,chat_id FROM thread
      WHERE account_id=s.source_account_ids[1]
      ORDER BY (customer_id IS NOT NULL) DESC,(chat_id IS NOT NULL) DESC,message_at DESC,id DESC LIMIT 1
    ) owner ON true
    LEFT JOIN page p USING(inbox_key)
    LEFT JOIN mek_whatsapp_messages m ON (m.account_id,m.id)=(p.account_id,p.id)
    LEFT JOIN mek_message_media a ON (a.account_id,a.message_id)=(p.account_id,p.id)
    ORDER BY p.message_at DESC,p.id DESC`, [accountIds, key, timestamp, id, limit + 1]);
  if (!rows.length) return null;
  const { inbox_key: canonicalKey, phone, ownerAccountId, sourceAccountIds,
    conversationKey, customerId, customerName, chatId } = rows[0];
  const candidates = rows[0].id == null ? [] : rows;
  const page = candidates.slice(0, limit);
  const nextBefore = candidates.length > limit && page.length ? nextCursor(page.at(-1), page.at(-1).id) : null;
  const messages = page.map(({
    inbox_key: _inboxKey, phone: _phone, ownerAccountId: _owner, sourceAccountIds: _sources,
    conversationKey: _conversationKey, customerId: _customerId, customerName: _customerName, chatId: _chatId,
    cursor_at, session_id, ...row
  }) => conversationMessage({ ...row, conversation_id: canonicalKey, timestamp: cursor_at,
    session_id: sessionId(session_id) || sessionId(row.raw_payload?.sessionId) })).reverse();
  return { key: canonicalKey, phone, ownerAccountId, sourceAccountIds,
    conversationKey, customerId, customerName, chatId, messages, nextBefore };
}
