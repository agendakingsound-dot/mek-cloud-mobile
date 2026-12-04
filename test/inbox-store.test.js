import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { ensureSchema } from "../db.js";
import { getInboxConversation, isInboxConversationKey, isInboxCursor, listInboxConversations } from "../inbox-store.js";
import { ensureMessagingAccountsSchema, MessageStore } from "../message-store.js";

test("chaves de caixa e cursores opacos são validados", () => {
  assert.equal(isInboxConversationKey("phone:12025550110"), true);
  assert.equal(isInboxConversationKey("account:wa-02:jid:751111111111:2@hosted.lid"), true);
  assert.equal(isInboxConversationKey("jid:751111111111@lid"), false);
  assert.equal(isInboxConversationKey("account:wa-02:jid:bad/jid"), false);
  assert.equal(isInboxCursor(Buffer.from("2026-12-03T10:00:00.123411Z|9007199254740993").toString("base64url")), true);
  assert.equal(isInboxCursor(Buffer.from("2026-12-03T10:00:00.123411Z|9223372036854775808").toString("base64url")), false);
  assert.equal(isInboxCursor(Buffer.from("2026-02-31T10:00:00.123411Z|1").toString("base64url")), false);
  assert.equal(isInboxCursor("10001"), false);
});

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
test("caixa unificada preserva histórico por origem e pagina pelo horário do provedor", {
  skip: databaseUrl ? false : "MEK_TEST_DATABASE_URL não definida", timeout: 20000,
}, async t => {
  const schema = "mek_inbox_test_" + randomUUID().replaceAll("-", "");
  const scopedUrl = new URL(databaseUrl);
  scopedUrl.searchParams.set("options", "-c search_path=" + schema);
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: scopedUrl.href });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await ensureSchema(pool);
  for (const accountId of ["wa-02", "private"]) {
    await pool.query("INSERT INTO mek_accounts(id,name,session_id,lock_key) VALUES ($1,$1,$2,$2)", [accountId, accountId + "-active"]);
  }
  const primary = new MessageStore(pool);
  const secondary = new MessageStore(pool, { accountId: "wa-02" });
  const privateAccount = new MessageStore(pool, { accountId: "private" });
  const accountIds = ["primary", "wa-02"];
  const samePhone = "12025550110";
  const secondPhone = "12025550111";
  const jid = phone => phone + "@s.whatsapp.net";
  const timestamp = suffix => "2026-12-03T10:00:00." + suffix + "Z";
  function record(store, { phone = null, remoteJid = jid(phone), id, text, time, sessionId }) {
    return store.recordInbound({ remoteJid, phone, whatsappMessageId: id, messageType: "TEXT", content: text,
      occurredAt: timestamp(time), rawPayload: { pushName: "Cliente caixa", sessionId, secretFixture: "privado" } });
  }
  await record(privateAccount, { phone: samePhone, id: "shared-id", text: "fora da conta", time: "123399" });
  const secondSource = await record(secondary, {
    phone: samePhone, id: "shared-id", text: "origem comercial", time: "123430", sessionId: "wa-02-retired",
  });
  const owner = await record(primary, { phone: samePhone, id: "shared-id", text: "primeiro contato", time: "123400" });
  const recent = await record(primary, { phone: samePhone, id: "new-id", text: "retorno", time: "123430" });
  await record(secondary, { phone: secondPhone, id: "another", text: "outro contato", time: "123420" });

  const page = await listInboxConversations(pool, { accountIds, limit: 1 });
  assert.equal(page.conversations[0].key, "phone:" + samePhone);
  const globalCustomer = page.conversations[0].crm_customer_id;
  assert.match(globalCustomer, /^[0-9a-f-]{36}$/);
  assert.equal(page.conversations[0].lastId, recent.id);
  assert.equal(page.conversations[0].ownerAccountId, "primary");
  assert.deepEqual(page.conversations[0].sourceAccountIds, ["primary","wa-02"]);
  assert.ok(isInboxCursor(page.nextBefore));
  const next = await listInboxConversations(pool, { accountIds, before: page.nextBefore, limit: 1 });
  assert.equal(next.conversations[0].phone, secondPhone);
  assert.equal(next.nextBefore, null);

  const filtered = await listInboxConversations(pool, { accountIds: ["wa-02"], visibleAccountIds: accountIds,
    search: "origem comercial" });
  assert.equal(filtered.conversations[0].lastAccountId, "wa-02");
  assert.equal(filtered.conversations[0].ownerAccountId, "primary");
  assert.equal(filtered.conversations[0].lastId, secondSource.id);
  assert.deepEqual((await listInboxConversations(pool, { accountIds, search: "fora da conta" })).conversations, []);
  await pool.query(`INSERT INTO mek_message_media (account_id,message_id,object_key,mime_type,file_name,size,media_type,sha256)
    VALUES ('wa-02',$1,$2,'image/jpeg','origem.jpg',8,'IMAGE',$2)`, [secondSource.id, "1".repeat(64)]);

  const key = "phone:" + samePhone;
  const newest = await getInboxConversation(pool, { accountIds, key, limit: 1 });
  const tied = await getInboxConversation(pool, { accountIds, key, before: newest.nextBefore, limit: 1 });
  const oldest = await getInboxConversation(pool, { accountIds, key, before: tied.nextBefore, limit: 1 });
  assert.equal(newest.conversationKey, key);
  assert.equal(newest.customerId, owner.customer_id);
  assert.equal(newest.crm_customer_id, globalCustomer);
  assert.equal(tied.messages[0].crm_customer_id, globalCustomer);
  assert.deepEqual(newest.reply_route, { phone: samePhone, account_id: null, remote_jid: null, session_id: null });
  assert.equal(newest.chatId, owner.chat_id);
  assert.equal(newest.ownerAccountId, "primary");
  assert.deepEqual([newest.messages[0].id,tied.messages[0].id,oldest.messages[0].id], [recent.id,secondSource.id,owner.id]);
  assert.equal(newest.messages[0].media, undefined);
  assert.equal(tied.messages[0].media?.file_name, "origem.jpg");
  assert.equal(tied.messages[0].account_id, "wa-02");
  assert.equal(tied.messages[0].received_by_account_id, "wa-02");
  assert.equal(tied.messages[0].sent_by_account_id, null);
  assert.equal(tied.messages[0].timestamp, timestamp("123430"));
  assert.equal(tied.messages[0].session_id, "wa-02-retired");
  assert.equal(tied.messages[0].message_id, "shared-id");
  assert.equal(tied.messages[0].conversation_key, key);
  assert.doesNotMatch(JSON.stringify(tied), /raw_payload|secretFixture|object_key|sha256/);
  assert.equal(oldest.nextBefore, null);
  assert.deepEqual((await getInboxConversation(pool, { accountIds, key })).messages.map(row => row.content),
    ["primeiro contato","origem comercial","retorno"]);
  const beforeAll = Buffer.from(timestamp("123300") + "|1").toString("base64url");
  assert.deepEqual((await getInboxConversation(pool, { accountIds, key, before: beforeAll })).messages, []);

  const lid = "100000000003@lid";
  const messenger = "100000111111@messenger";
  const legacyLid = "100000000004@lid";
  await pool.query(`INSERT INTO mek_whatsapp_messages(account_id,direction,remote_jid,phone,content,whatsapp_message_id)
    VALUES ('wa-02','INBOUND',$1,$2,'PN sem prova','legacy-imprecise-lid')`, [legacyLid, samePhone]);
  const legacy = await getInboxConversation(pool, { accountIds, key: "account:wa-02:jid:" + legacyLid });
  assert.equal(legacy.phone, null);
  assert.equal(legacy.reply_route, null);
  assert.deepEqual(legacy.messages.map(row => row.content), ["PN sem prova"]);
  const primarySession = new MessageStore(pool, { sessionId: "wa-01-fixture" });
  const secondarySession = new MessageStore(pool, { accountId: "wa-02", sessionId: "wa-02-fixture" });
  for (const [store, name] of [[primarySession, "WA-01"], [secondarySession, "WA-02"]]) {
    for (const remoteJid of [lid,messenger]) {
      await record(store, { remoteJid, id: "other-channel-" + remoteJid, text: name, time: "123450" });
    }
  }
  for (const remoteJid of [lid,messenger]) {
    const unrelatedKey = "account:wa-02:jid:" + remoteJid;
    assert.deepEqual((await getInboxConversation(pool, { accountIds, key: unrelatedKey })).sourceAccountIds, ["wa-02"]);
    assert.deepEqual((await getInboxConversation(pool, { accountIds, key: unrelatedKey })).messages.map(row => row.content), ["WA-02"]);
    assert.equal(await getInboxConversation(pool, { accountIds: ["primary"], key: unrelatedKey }), null);
  }
  const unverifiedA = await getInboxConversation(pool, { accountIds, key: "account:primary:jid:" + lid });
  const unverifiedB = await getInboxConversation(pool, { accountIds, key: "account:wa-02:jid:" + lid });
  assert.notEqual(unverifiedA.crm_customer_id, globalCustomer);
  assert.notEqual(unverifiedA.crm_customer_id, unverifiedB.crm_customer_id);
  assert.deepEqual(unverifiedB.reply_route, {
    phone: null, account_id: "wa-02", remote_jid: lid, session_id: "wa-02-fixture",
  });
  assert.equal((await getInboxConversation(pool, { accountIds, key: "account:wa-02:jid:" + messenger })).reply_route, null);
  await primary.recordIdentityMapping(lid, jid(samePhone));
  const mappedAlias = await getInboxConversation(pool, { accountIds, key: "account:primary:jid:" + lid });
  assert.equal(mappedAlias.key, key);
  assert.equal(mappedAlias.crm_customer_id, globalCustomer);
  assert.equal((await getInboxConversation(pool, { accountIds, key: unverifiedB.key })).crm_customer_id, unverifiedB.crm_customer_id);
  assert.equal(mappedAlias.messages.length, 4);
  assert.ok(mappedAlias.messages.some(row => row.content === "WA-01"));
  assert.ok(mappedAlias.messages.every(row => row.content !== "WA-02"));

  const reply = await secondary.reserveOutbound({
    requestId: "permanent-inbox-reply", remoteJid: jid(samePhone), phone: samePhone,
    content: "Resposta pela outra conta", messageId: "reply-provider-id",
  });
  const history = await getInboxConversation(pool, { accountIds, key });
  assert.equal(history.conversation_id, key);
  assert.ok(history.messages.every(message => message.conversation_id === key));
  assert.equal(history.messages.length, 5);
  const outbound = history.messages.find(message => message.id === reply.message.id);
  assert.equal(outbound.sent_by_account_id, "wa-02");
  assert.equal(outbound.received_by_account_id, null);
  const stored = await pool.query(`SELECT DISTINCT crm_conversation_id FROM mek_whatsapp_messages
    WHERE id=ANY($1::bigint[])`, [history.messages.map(message => message.id)]);
  assert.deepEqual(stored.rows, [{ crm_conversation_id: key }]);

  const preDirectoryPhone = "12025550777";
  const preDirectoryKey = "phone:" + preDirectoryPhone;
  await pool.query(`INSERT INTO mek_whatsapp_messages(account_id,direction,remote_jid,phone,content,whatsapp_message_id,crm_conversation_id)
    VALUES ('wa-02','INBOUND',$1,$2,'histórico anterior','legacy-directory',$3)`, [jid(preDirectoryPhone), preDirectoryPhone, preDirectoryKey]);
  await ensureMessagingAccountsSchema(pool);
  const migrated = await getInboxConversation(pool, { accountIds, key: preDirectoryKey });
  assert.match(migrated.crm_customer_id, /^[0-9a-f-]{36}$/);
  assert.equal(migrated.messages[0].crm_customer_id, migrated.crm_customer_id);
  assert.equal((await getInboxConversation(pool, { accountIds, key })).crm_customer_id, globalCustomer);
  const directory = await pool.query("SELECT id FROM mek_crm_identity_directory WHERE identity_key=$1", [unverifiedA.key]);
  assert.deepEqual(directory.rows, [{ id: unverifiedA.crm_customer_id }]);

  const unsigned = "12025550788";
  await Promise.all([
    record(primary, { phone: unsigned, id: "simultaneous-a", text: "WA-01", time: "123401" }),
    record(secondary, { phone: unsigned, id: "simultaneous-b", text: "WA-02", time: "123402" }),
  ]);
  const simultaneous = await getInboxConversation(pool, { accountIds, key: "phone:" + unsigned });
  assert.ok(simultaneous.crm_customer_id);
  assert.deepEqual(simultaneous.messages.map(message => message.crm_customer_id), Array(2).fill(simultaneous.crm_customer_id));
});
