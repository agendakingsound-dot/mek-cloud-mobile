import { randomUUID } from "node:crypto";
import { conversationArchiveTable, conversationMessage, sharedConversationRows } from "./message-store.js";
import { IdentityResolver, LID_JID_PATTERN, parseIdentity } from "./identity-resolver.js";

const inboxKeyPattern = /^(?:phone:[1-9]\d{9,14}|account:[A-Za-z0-9_-]{1,64}:jid:[^\s/\\]{1,145})$/;
const cursorPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([1-9]\d{0,18})$/;
const maxId = 9223372036854775807n;
const microsecondFormat = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

const inboxRows = sharedConversationRows("ANY($1::text[])");
const archiveTable = conversationArchiveTable;

export async function ensureConversationArchiveSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${archiveTable} (
      conversation_id text PRIMARY KEY,
      archived_at timestamptz NOT NULL DEFAULT statement_timestamp()
    )`);
}

function newerLiveInbound(key, archivedAt) {
  return `EXISTS (SELECT 1 FROM mek_whatsapp_messages fresh
    WHERE fresh.crm_conversation_id=${key} AND fresh.live_inbound_at>${archivedAt})`;
}

function effectiveArchive(thread) {
  return `LEFT JOIN ${archiveTable} archive ON archive.conversation_id=${thread}.inbox_key
    AND NOT ${newerLiveInbound("archive.conversation_id", "archive.archived_at")}`;
}

const labelMembership = `label_members AS (
    SELECT l.account_id,l.label_id,m.inbox_key
    FROM mek_customer_labels l JOIN inbox_rows m USING(account_id,customer_id)
    UNION
    SELECT l.account_id,l.label_id,'phone:' || p.value
    FROM mek_customer_labels l
    JOIN mek_customers c ON (c.account_id,c.id)=(l.account_id,l.customer_id)
    JOIN mek_customer_identities p ON (p.account_id,p.customer_id,p.value)=(c.account_id,c.id,c.phone)
    WHERE l.account_id=ANY($1::text[]) AND c.merged_into IS NULL AND p.kind='PN'
  )`;

const labelFields = `l.id,l.account_id AS "accountId",
  COALESCE(link.provider_name,l.name) AS name,l.color,link.provider_id AS "providerId"`;
const labelLinks = `
  JOIN mek_accounts account ON account.id=l.account_id
  LEFT JOIN LATERAL (
    SELECT p.provider_id,p.provider_name,p.session_id
    FROM mek_whatsapp_label_links p WHERE (p.account_id,p.label_id)=(l.account_id,l.id)
    ORDER BY (p.session_id=account.session_id AND p.active) DESC,p.updated_at DESC,p.provider_id LIMIT 1
  ) link ON true`;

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
  accountIds, visibleAccountIds = accountIds, search = "", before = null, limit = 40, labelIds = [],
  archived = false, originAccountId = null,
}) {
  const { timestamp = null, id = null } = cursor(before);
  const digits = search.replace(/\D/g, "");
  const phoneSearch = digits.length >= 3 && /^[+\d\s().-]+$/.test(search) ? digits : "";
  const parameters = [visibleAccountIds, accountIds, search, phoneSearch, timestamp, id, limit + 1,
    originAccountId, archived, labelIds];
  const { rows } = await pool.query(`
    ${inboxRows},
    ${labelIds.length ? labelMembership + "," : ""}
    scoped AS (
      SELECT * FROM inbox_rows WHERE account_id=ANY($2::text[])
    ), matched AS (
      SELECT DISTINCT inbox_key FROM scoped
      WHERE ($3='' OR strpos(lower(inbox_key),lower($3))>0
        OR ($4<>'' AND strpos(COALESCE(inbox_phone,''),$4)>0)
        OR strpos(lower(COALESCE(content,'')),lower($3))>0
        OR strpos(lower(COALESCE(customer_name,'')),lower($3))>0)
        ${labelIds.length ? `AND EXISTS (
          SELECT 1 FROM label_members a JOIN mek_labels l ON (l.account_id,l.id)=(a.account_id,a.label_id)
          WHERE a.inbox_key=scoped.inbox_key AND a.label_id=ANY($10::uuid[]) AND a.account_id=ANY($2::text[]) AND l.active
        )` : "AND cardinality($10::uuid[])=0"}
    ), latest AS (
      SELECT DISTINCT ON (m.inbox_key) m.*
      FROM scoped m JOIN matched k USING(inbox_key)
      ORDER BY m.inbox_key,m.message_at DESC,m.id DESC
    ), source_input AS (
      SELECT m.inbox_key,m.account_id,m.id,m.message_at
      FROM inbox_rows m JOIN matched k USING(inbox_key)
    ), ${sourceRows("source_input")}
    SELECT m.inbox_key AS key,m.inbox_phone AS phone,m.remote_jid AS jid,m.crm_customer_id,
      m.id AS "lastId",m.message_type AS "lastType",m.content AS "lastContent",m.message_at AS "lastAt",
      m.direction AS "lastDirection",m.status AS "lastStatus",
      m.customer_id AS "customerId",m.customer_name AS "customerName",m.chat_id AS "chatId",
      s.source_account_ids[1] AS "ownerAccountId",m.account_id AS "lastAccountId",
      s.source_account_ids AS "sourceAccountIds",
      archive.archived_at AS "archivedAt",archive.archived_at IS NOT NULL AS archived,
      to_char(m.message_at AT TIME ZONE 'UTC','${microsecondFormat}') AS cursor_at
    FROM latest m JOIN sources s USING(inbox_key)
    ${effectiveArchive("m")}
    WHERE ($5::timestamptz IS NULL OR (m.message_at,m.id)<($5::timestamptz,$6::bigint))
      AND ($8::text IS NULL OR s.source_account_ids[1]=$8)
      AND (archive.archived_at IS NOT NULL)=$9::boolean
    ORDER BY m.message_at DESC,m.id DESC LIMIT $7`,
  parameters);
  const page = rows.slice(0, limit);
  const nextBefore = rows.length > limit && page.length ? nextCursor(page.at(-1), page.at(-1).lastId) : null;
  return { conversations: page.map(({ cursor_at: _cursorAt, ...conversation }) => conversation), nextBefore };
}

export async function listInboxLabels(pool, { accountIds, visibleAccountIds = accountIds, archived = false }) {
  const { rows: [result] } = await pool.query(`
    ${inboxRows}, ${labelMembership}, visible AS (
      SELECT DISTINCT m.inbox_key FROM inbox_rows m ${effectiveArchive("m")}
      WHERE m.account_id=ANY($2::text[]) AND (archive.archived_at IS NOT NULL)=$3::boolean
    ), labels AS (
      SELECT ${labelFields} FROM mek_labels l ${labelLinks}
      WHERE l.account_id=ANY($2::text[]) AND l.active
    ), counts AS (
      SELECT a.account_id,a.label_id,count(*)::int AS count
      FROM label_members a JOIN visible USING(inbox_key)
      WHERE a.account_id=ANY($2::text[])
      GROUP BY a.account_id,a.label_id
    ), grouped AS (
      SELECT l.name,l.color,count(DISTINCT a.inbox_key)::int AS count
      FROM labels l JOIN label_members a ON (a.account_id,a.label_id)=(l."accountId",l.id)
      JOIN visible USING(inbox_key) GROUP BY l.name,l.color
    )
    SELECT (SELECT count(*)::int FROM visible) AS "totalCount",
      COALESCE((SELECT jsonb_agg(to_jsonb(l) || jsonb_build_object('count',COALESCE(c.count,0),'groupCount',COALESCE(g.count,0))
        ORDER BY lower(l.name),l."accountId",l.id) FROM labels l
        LEFT JOIN counts c ON (c.account_id,c.label_id)=(l."accountId",l.id)
        LEFT JOIN grouped g ON g.name=l.name AND g.color IS NOT DISTINCT FROM l.color),'[]'::jsonb) AS labels`,
  [visibleAccountIds,accountIds,archived]);
  return result;
}

async function writeArchiveSelection(pool, selection, params, archived) {
  const mutation = archived ? `
    INSERT INTO ${archiveTable} AS saved(conversation_id)
    SELECT inbox_key FROM selected ORDER BY inbox_key
    ON CONFLICT (conversation_id) DO UPDATE SET archived_at=EXCLUDED.archived_at
    WHERE ${newerLiveInbound("saved.conversation_id", "saved.archived_at")}`
    : `DELETE FROM ${archiveTable} old USING selected WHERE old.conversation_id=selected.inbox_key`;
  const { rows } = await pool.query(`
    ${selection}, changed AS (${mutation})
    SELECT inbox_key AS key FROM selected ORDER BY inbox_key`, params);
  return { keys: rows.map(row => row.key), archived, count: rows.length };
}

export function setInboxConversationsArchived(pool, { keys, accountIds, archived }) {
  const requested = [...new Set(keys.filter(isInboxConversationKey))];
  if (!requested.length) return Promise.resolve({ keys: [], archived, count: 0 });
  return writeArchiveSelection(pool, `
    ${inboxRows},
    resolved AS (
      SELECT DISTINCT ON (requested.key) m.inbox_key
      FROM unnest($2::text[]) requested(key) JOIN inbox_rows m ON m.inbox_key=requested.key
        OR ('account:' || m.account_id || ':jid:' || m.remote_jid)=requested.key
        OR ('account:' || m.account_id || ':jid:' || m.lid || '@lid')=requested.key
      ORDER BY requested.key,(m.inbox_key=requested.key) DESC,m.message_at DESC,m.id DESC
    ), selected AS (SELECT DISTINCT inbox_key FROM resolved)`,
  [accountIds, requested], archived);
}

export function archiveAccountConversations(pool, accountId) {
  return writeArchiveSelection(pool, `
    ${sharedConversationRows("ANY(ARRAY(SELECT id FROM mek_accounts))")},
    participants AS (
      SELECT inbox_key,account_id FROM inbox_rows
      UNION
      SELECT m.inbox_key, source.dispatch_original_account_id FROM inbox_rows m
      JOIN mek_whatsapp_messages source ON (source.account_id,source.id)=(m.account_id,m.id)
      WHERE source.dispatch_original_account_id IS NOT NULL
    ), selected AS (
      SELECT DISTINCT p.inbox_key FROM participants p
      WHERE p.account_id=$1 AND NOT EXISTS (
        SELECT 1 FROM participants other JOIN mek_accounts account ON account.id=other.account_id
        WHERE other.inbox_key=p.inbox_key AND other.account_id<>$1 AND account.retired_at IS NULL
      )
    )`, [accountId], true);
}

export async function listInboxConversationLabels(pool, { accountIds, conversation }) {
  const ownerId = conversation.ownerAccountId;
  const { rows } = await pool.query(`
    SELECT ${labelFields}, a.label_id IS NOT NULL AS assigned,
      COALESCE(sync.sync_status,a.sync_status,'LOCAL') AS "syncStatus"
    FROM mek_labels l ${labelLinks}
    LEFT JOIN mek_customer_identities p ON p.account_id=l.account_id AND p.kind='PN' AND p.value=$2
    LEFT JOIN mek_customer_labels a ON (a.account_id,a.customer_id,a.label_id)=
      (l.account_id,CASE WHEN $2::text IS NOT NULL THEN p.customer_id ELSE $4::bigint END,l.id)
    LEFT JOIN mek_customer_label_sync sync ON (sync.account_id,sync.customer_id,sync.label_id)=
      (l.account_id,CASE WHEN $2::text IS NOT NULL THEN p.customer_id ELSE $4::bigint END,l.id)
    WHERE l.account_id=ANY($1::text[]) AND ($2::text IS NOT NULL OR l.account_id=$3) AND l.active
    ORDER BY lower(COALESCE(link.provider_name,l.name)),l.account_id,l.id`, [accountIds,conversation.phone,ownerId,conversation.customerId]);
  return rows;
}

const labelWrites = new Map();

export async function setInboxConversationLabel(pool, options) {
  const { accountId, labelId, conversation } = options;
  const key = JSON.stringify([accountId,labelId,conversation.key]);
  const previous = labelWrites.get(key) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => writeInboxLabel(pool,options));
  labelWrites.set(key,task);
  try {
    return await task;
  } finally {
    if (labelWrites.get(key) === task) labelWrites.delete(key);
  }
}

async function writeInboxLabel(pool, { accountId, labelId, assigned, conversation, context }) {
  const identity = new IdentityResolver(pool,accountId);
  const stored = await identity.transaction(async client => {
    await identity.lock(client);
    const { rows:[label] } = await client.query(`
      SELECT ${labelFields},account.session_id AS "sessionId",
        link.session_id=account.session_id AND account.pending_session_id IS NULL AND account.provider='BAILEYS' AS "currentLink",
        COALESCE((settings.data->>'mirrorWhatsAppLabels')<>'false',true) AS mirror,
        EXISTS(SELECT 1 FROM mek_whatsapp_label_links p WHERE (p.account_id,p.label_id)=(l.account_id,l.id)
          AND p.session_id=account.session_id AND p.provider_id=link.provider_id AND p.active) AS "activeLink"
      FROM mek_labels l ${labelLinks}
      LEFT JOIN mek_account_settings settings ON settings.account_id=account.id
      WHERE (l.account_id,l.id)=($1,$2) AND l.active`,[accountId,labelId]);
    if (!label) return null;
    const { sessionId: expectedSession, currentLink, activeLink, mirror, ...result } = label;
    const phone = conversation.phone;
    let customerId = conversation.customerId;
    let jid = null;
    if (phone) {
      jid = phone + "@s.whatsapp.net";
      ({ customerId } = await identity.resolve({ remoteJid:jid, createChat:false },client));
    } else if (accountId === conversation.ownerAccountId && customerId) {
      const { rows:[customer] } = await client.query(
        "SELECT COALESCE(merged_into,id)::text AS id FROM mek_customers WHERE account_id=$1 AND id=$2",
        [accountId,customerId]);
      customerId = customer?.id;
    } else {
      return null;
    }
    if (!customerId) return null;

    if (mirror && currentLink && activeLink) {
      const { rows:[observed] } = await client.query(`
        SELECT remote_jid FROM (
          SELECT remote_jid, updated_at AS seen, 0 AS rank FROM mek_whatsapp_label_assignments
          WHERE account_id=$1 AND session_id=$2 AND customer_id=$3 AND provider_id=$4
          UNION ALL
          SELECT remote_jid, received_at, 1 FROM mek_whatsapp_messages
          WHERE account_id=$1 AND session_id=$2 AND customer_id=$3 AND direction='INBOUND'
            AND received_at IS NOT NULL AND raw_payload->>'channel' IS NULL
        ) routes ORDER BY rank,seen DESC NULLS LAST LIMIT 1`,[accountId,expectedSession,customerId,label.providerId]);
      if (["PN","LID"].includes(parseIdentity(observed?.remote_jid)?.kind)) jid = observed.remote_jid;
    }
    const syncCandidate = Boolean(mirror && currentLink && activeLink && jid);
    const connected = context?.sessionId === expectedSession && !context.retiring && context.whatsappStatus().connected;
    const status = syncCandidate ? (connected ? "PENDING" : "OFFLINE") : (label.providerId && mirror ? "UNSUPPORTED" : "LOCAL");
    const { rows:[prior] } = await client.query(
      "SELECT active,sync_status,session_id FROM mek_customer_label_sync WHERE (account_id,customer_id,label_id)=($1,$2,$3)",
      [accountId,customerId,labelId]);
    if (prior?.active === assigned && prior.session_id === expectedSession && ["SYNCED","APPLIED"].includes(prior.sync_status)) {
      return { result:{...result,assigned,syncStatus:prior.sync_status} };
    }
    const attemptId = randomUUID();
    await client.query(`
      INSERT INTO mek_customer_label_sync(account_id,customer_id,label_id,active,local_active,sync_status,attempt_id,session_id)
      VALUES ($1,$2,$3,$4,$4,$5,$6,$7)
      ON CONFLICT (account_id,customer_id,label_id) DO UPDATE SET
        active=EXCLUDED.active,local_active=EXCLUDED.local_active,sync_status=EXCLUDED.sync_status,
        attempt_id=EXCLUDED.attempt_id,session_id=EXCLUDED.session_id,updated_at=now()`,
    [accountId,customerId,labelId,assigned,status,attemptId,expectedSession]);
    if (assigned) {
      await client.query(`INSERT INTO mek_customer_labels(account_id,customer_id,label_id,sync_status)
        VALUES ($1,$2,$3,$4) ON CONFLICT (account_id,customer_id,label_id) DO UPDATE
        SET sync_status=EXCLUDED.sync_status,updated_at=now()`,[accountId,customerId,labelId,status]);
    } else {
      await client.query("DELETE FROM mek_customer_labels WHERE (account_id,customer_id,label_id)=($1,$2,$3)",[accountId,customerId,labelId]);
    }
    return { result:{...result,assigned,syncStatus:status}, jid,attemptId };
  });
  if (!stored || stored.result.syncStatus !== "PENDING") return stored?.result ?? null;
  let syncStatus;
  try {
    if (typeof context.manager.setChatLabel !== "function") {
      syncStatus = "UNSUPPORTED";
    } else {
      await context.manager.setChatLabel({ remoteJid:stored.jid, labelId:stored.result.providerId, assigned });
      syncStatus = "APPLIED";
    }
  } catch (error) {
    if (error.code === "WHATSAPP_LABELS_UNAVAILABLE" || error.code === "MEK_DRY_RUN_BLOCKED") syncStatus = "UNSUPPORTED";
    else syncStatus = error.code === "WHATSAPP_NOT_CONNECTED" ? "OFFLINE" : "FAILED";
  }
  await pool.query(`
    WITH settled AS (
      UPDATE mek_customer_label_sync SET sync_status=$4,updated_at=now()
      WHERE account_id=$1 AND label_id=$2 AND attempt_id=$3 AND sync_status='PENDING' RETURNING customer_id
    )
    UPDATE mek_customer_labels l SET sync_status=$4,updated_at=now() FROM settled s
    WHERE (l.account_id,l.customer_id,l.label_id)=($1,s.customer_id,$2)`,
  [accountId,labelId,stored.attemptId,syncStatus]);
  return { ...stored.result,syncStatus };
}

function sessionId(value) {
  return typeof value === "string" && value.length <= 256 && value.trim() && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
}

function replyRoute({ phone, ownerAccountId, route_jid, route_session }) {
  if (phone) return { phone, account_id: null, remote_jid: null, session_id: null };
  const session = sessionId(route_session);
  if (!session || parseIdentity(route_jid)?.kind !== "LID") return null;
  return { phone: null, account_id: ownerAccountId, remote_jid: route_jid, session_id: session };
}

export async function getInboxConversation(pool, { accountIds, key, before = null, limit = 50 }) {
  const { timestamp = null, id = null } = cursor(before);
  if (!isInboxConversationKey(key)) return null;
  const { rows } = await pool.query(`
    ${inboxRows},
    target AS (
      SELECT inbox_key,inbox_phone,crm_customer_id FROM inbox_rows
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
    SELECT t.inbox_key,t.inbox_phone AS phone,t.crm_customer_id,route.remote_jid AS route_jid,route.session_id AS route_session,
      s.source_account_ids[1] AS "ownerAccountId",s.source_account_ids AS "sourceAccountIds",
      archive.archived_at AS "archivedAt",archive.archived_at IS NOT NULL AS archived,
      owner.conversation_key AS "conversationKey",owner.customer_id AS "customerId",
      owner.customer_name AS "customerName",owner.chat_id AS "chatId",
      p.id,p.account_id,p.remote_jid,p.customer_id,p.chat_id,p.conversation_key,
      p.direction,p.content,p.message_type,p.status,p.created_at,p.sent_at,p.received_at,
      p.message_at AS timestamp,to_char(p.message_at AT TIME ZONE 'UTC','${microsecondFormat}') AS cursor_at,
      m.whatsapp_message_id AS message_id,m.session_id,m.message_details AS details,m.raw_payload,
      m.dispatch_original_account_id,
      CASE WHEN a.message_id IS NOT NULL THEN jsonb_build_object(
        'media_type',a.media_type,'mime_type',a.mime_type,'file_name',a.file_name,
        'size',a.size,'duration',a.duration,'caption',a.caption
      ) END AS media
    FROM target t JOIN sources s USING(inbox_key)
    ${effectiveArchive("t")}
    JOIN LATERAL (
      SELECT conversation_key,customer_id,customer_name,chat_id FROM thread
      WHERE account_id=s.source_account_ids[1]
      ORDER BY (customer_id IS NOT NULL) DESC,(chat_id IS NOT NULL) DESC,message_at DESC,id DESC LIMIT 1
    ) owner ON true
    LEFT JOIN LATERAL (
      SELECT observed.remote_jid,original.session_id FROM thread observed
      JOIN mek_whatsapp_messages original ON (original.account_id,original.id)=(observed.account_id,observed.id)
      WHERE t.inbox_phone IS NULL AND observed.account_id=s.source_account_ids[1]
        AND observed.direction='INBOUND' AND observed.remote_jid ~ '${LID_JID_PATTERN}'
        AND original.session_id IS NOT NULL
      ORDER BY observed.message_at DESC,observed.id DESC LIMIT 1
    ) route ON true
    LEFT JOIN page p USING(inbox_key)
    LEFT JOIN mek_whatsapp_messages m ON (m.account_id,m.id)=(p.account_id,p.id)
    LEFT JOIN mek_message_media a ON (a.account_id,a.message_id)=(p.account_id,p.id)
    ORDER BY p.message_at DESC,p.id DESC`, [accountIds, key, timestamp, id, limit + 1]);
  if (!rows.length) return null;
  const { inbox_key: canonicalKey, crm_customer_id, phone, ownerAccountId, sourceAccountIds,
    conversationKey, customerId, customerName, chatId, archived, archivedAt } = rows[0];
  const candidates = rows[0].id == null ? [] : rows;
  const page = candidates.slice(0, limit);
  const nextBefore = candidates.length > limit && page.length ? nextCursor(page.at(-1), page.at(-1).id) : null;
  const messages = page.map(({
    inbox_key: _inboxKey, phone: _phone, ownerAccountId: _owner, sourceAccountIds: _sources,
    conversationKey: _conversationKey, customerId: _customerId, customerName: _customerName, chatId: _chatId,
    archived: _archived, archivedAt: _archivedAt,
    route_jid: _routeJid, route_session: _routeSession,
    cursor_at, session_id, dispatch_original_account_id, ...row
  }) => conversationMessage({ ...row, conversation_id: canonicalKey,
    origin_account_id: dispatch_original_account_id ?? row.account_id,
    sender_account_id: row.direction === "OUTBOUND" ? row.account_id : null,
    received_by_account_id: row.direction === "INBOUND" ? row.account_id : null,
    sent_by_account_id: row.direction === "OUTBOUND" ? row.account_id : null,
    timestamp: cursor_at,
    session_id: sessionId(session_id) || sessionId(row.raw_payload?.sessionId) })).reverse();
  return { key: canonicalKey, conversation_id: canonicalKey, crm_customer_id, phone, ownerAccountId, sourceAccountIds,
    reply_route: replyRoute(rows[0]), archived, archivedAt,
    conversationKey, customerId, customerName, chatId, messages, nextBefore };
}
