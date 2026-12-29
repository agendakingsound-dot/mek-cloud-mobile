import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { ensureSchema } from "../db.js";
import { archiveAccountConversations, getInboxConversation, listInboxConversations,
  listInboxLabels, setInboxConversationsArchived } from "../inbox-store.js";
import { MessageStore } from "../message-store.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const options = { skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 20000 };
const key = phone => "phone:" + phone;

async function fixture(t) {
  const schema = "mek_archive_test_" + randomUUID().replaceAll("-", "");
  const url = new URL(databaseUrl);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new pg.Pool({ connectionString: url.href });
  url.searchParams.set("options", "-c search_path=" + schema);
  const pool = new pg.Pool({ connectionString: url.href });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await ensureSchema(pool);
  for (const accountId of ["wa-02", "retired"]) {
    await pool.query("INSERT INTO mek_accounts(id,name,session_id,lock_key) VALUES ($1,$1,$2,$2)",
      [accountId, accountId + "-session"]);
  }
  const when = minutes => new Date(Date.now() - minutes * 60000);
  const receive = (accountId, phone, id, overrides = {}) => new MessageStore(pool, { accountId }).recordInbound({
    remoteJid: phone + "@s.whatsapp.net", phone, whatsappMessageId: id, messageType: "TEXT",
    content: id, occurredAt: when(60), ...overrides,
  });
  const accountIds = ["primary", "wa-02", "retired"];
  const folders = archived => listInboxConversations(pool, { accountIds, archived });
  return { pool, accountIds, receive, when, folders };
}

test("arquivamento compartilhado preserva histórico e só reabre com nova mensagem ao vivo", options, async t => {
  const { pool, accountIds, receive, when, folders } = await fixture(t);
  const phone = "12025551201";
  const otherPhone = "12025551202";
  const conversation = key(phone);
  await receive("primary", phone, "first", { occurredAt: when(90) });
  await receive("wa-02", phone, "second");
  await receive("wa-02", otherPhone, "other");

  assert.deepEqual(await setInboxConversationsArchived(pool, {
    keys: [conversation, conversation, key("12025551999")], accountIds, archived: true,
  }), { keys: [conversation], archived: true, count: 1 });
  await ensureSchema(pool);
  const rows = (await folders(true)).conversations;
  assert.deepEqual(rows.map(row => [row.key, row.ownerAccountId, row.archived]), [[conversation, "primary", true]]);
  assert.ok(rows[0].archivedAt instanceof Date);
  assert.deepEqual((await folders(false)).conversations.map(row => row.key), [key(otherPhone)]);
  assert.equal((await listInboxLabels(pool, { accountIds })).totalCount, 1);
  assert.equal((await listInboxLabels(pool, { accountIds, archived: true })).totalCount, 1);
  assert.equal((await getInboxConversation(pool, { accountIds, key: conversation })).messages.length, 2);
  assert.equal((await listInboxConversations(pool, { accountIds, archived: true, originAccountId: "primary" })).conversations.length, 1);
  assert.equal((await listInboxConversations(pool, { accountIds, archived: true, originAccountId: "wa-02" })).conversations.length, 0);

  await pool.query("UPDATE mek_inbox_conversation_archives SET archived_at=$2 WHERE conversation_id=$1", [conversation, when(10)]);
  await receive("primary", phone, "first", { occurredAt: when(2) });
  await receive("primary", phone, "outbound-after", { occurredAt: when(2), direction: "OUTBOUND" });
  await receive("primary", phone, "old-notify", { occurredAt: when(30) });
  await receive("wa-02", phone, "append-after", { occurredAt: when(2), notifyInbound: false });
  await receive("wa-02", phone, "append-after", { occurredAt: when(2) });
  await receive("wa-02", phone, "no-provider-id", { occurredAt: null, whatsappMessageId: null });
  assert.equal((await folders(true)).conversations.length, 1);

  await receive("wa-02", phone, "live-after", { occurredAt: when(2) });
  assert.equal((await folders(true)).conversations.length, 0);
  assert.equal((await folders(false)).conversations.find(row => row.key === conversation).archived, false);
  assert.equal((await getInboxConversation(pool, { accountIds, key: conversation })).archivedAt, null);
  assert.deepEqual(await setInboxConversationsArchived(pool, { keys: [conversation], accountIds, archived: true }),
    { keys: [conversation], archived: true, count: 1 });
  assert.equal((await folders(true)).conversations.length, 1);
  await receive("wa-02", phone, "missing-time-new", { occurredAt: null });
  assert.equal((await folders(true)).conversations.length, 0);
  await setInboxConversationsArchived(pool, { keys: [conversation], accountIds, archived: true });
  assert.equal((await setInboxConversationsArchived(pool, { keys: [conversation], accountIds, archived: false })).count, 1);
  assert.equal((await folders(true)).conversations.length, 0);
});

test("vínculo PN/LID preserva arquivo quando a identidade verificada não tem histórico próprio", options, async t => {
  const { pool, accountIds, receive, folders } = await fixture(t);
  const lid = "81522344001@lid";
  const phone = "12025551207";
  const scoped = "account:primary:jid:" + lid;
  await receive("primary", phone, "unknown-lid", { remoteJid: lid, phone: null });
  await setInboxConversationsArchived(pool, { keys: [scoped], accountIds, archived: true });
  await new MessageStore(pool).recordIdentityMapping(lid, phone + "@s.whatsapp.net");
  assert.deepEqual((await folders(true)).conversations.map(row => row.key), [key(phone)]);

  const secondLid = "81522344002@lid";
  const otherPhone = "12025551208";
  await receive("primary", otherPhone, "other-lid", { remoteJid: secondLid, phone: null });
  await setInboxConversationsArchived(pool, {
    keys: ["account:primary:jid:" + secondLid], accountIds, archived: true,
  });
  await receive("wa-02", otherPhone, "separate-open-phone");
  await new MessageStore(pool).recordIdentityMapping(secondLid, otherPhone + "@s.whatsapp.net");
  assert.deepEqual((await folders(false)).conversations.map(row => row.key), [key(otherPhone)]);
});

test("arquivamento de conta preserva conversas com outra conta operacional e mantém histórico retirado", options, async t => {
  const { pool, accountIds, receive, when, folders } = await fixture(t);
  const exclusive = "12025551203";
  const sharedActive = "12025551204";
  const sharedRetired = "12025551205";
  const unrelated = "12025551206";
  await receive("primary", exclusive, "exclusive");
  await receive("primary", sharedActive, "active-owner", { occurredAt: when(90) });
  await receive("wa-02", sharedActive, "active-participant");
  await receive("primary", sharedRetired, "historic-owner", { occurredAt: when(90) });
  await receive("retired", sharedRetired, "historic-participant");
  await receive("wa-02", unrelated, "unrelated");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE mek_accounts SET retired_at=now() WHERE id IN ('primary','retired')");
    assert.deepEqual(await archiveAccountConversations(client, "primary"), {
      keys: [key(exclusive), key(sharedRetired)], archived: true, count: 2,
    });
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  assert.deepEqual(new Set((await folders(false)).conversations.map(row => row.key)), new Set([key(sharedActive), key(unrelated)]));
  assert.deepEqual(new Set((await folders(true)).conversations.map(row => row.key)), new Set([key(exclusive), key(sharedRetired)]));
  const history = await getInboxConversation(pool, { accountIds, key: key(sharedRetired) });
  assert.deepEqual(history.sourceAccountIds, ["primary", "retired"]);
  assert.equal(history.messages.length, 2);
  assert.equal(history.archived, true);
});
