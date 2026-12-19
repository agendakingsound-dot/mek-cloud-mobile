import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { AccountsStore } from "../accounts-store.js";
import { PostgresAuthStore } from "../auth-store.js";
import { ensureSchema } from "../db.js";
import {
  getInboxConversation, listInboxConversationLabels, listInboxConversations,
  listInboxLabels, setInboxConversationLabel,
} from "../inbox-store.js";
import { MessageStore } from "../message-store.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const postgres = { skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 25000 };
const waJid = phone => phone + "@s.whatsapp.net";

async function fixture(t) {
  const schema = "mek_label_test_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(databaseUrl);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(scoped.hostname));
  const admin = new pg.Pool({ connectionString: scoped.href });
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const pool = new pg.Pool({ connectionString: scoped.href });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await ensureSchema(pool);
  const accounts = new AccountsStore(pool);
  const primary = { id: "primary", sessionId: "primary" };
  const second = { id: "wa-02", sessionId: "wa-02-live" };
  const privateAccount = { id: "private", sessionId: "private-live" };
  for (const account of [second, privateAccount]) {
    await pool.query("INSERT INTO mek_accounts(id,name,session_id,lock_key) VALUES ($1,$1,$2,$2)", [account.id, account.sessionId]);
  }
  function messages(account) {
    return new MessageStore(pool, { accountId: account.id, sessionId: account.sessionId });
  }
  const receive = (account, phone, whatsappMessageId) => messages(account).recordInbound({
    remoteJid: waJid(phone), phone, whatsappMessageId, messageType: "TEXT", content: "Atendimento",
  });
  const edit = (account, label) => accounts.mirrorLabel(account, { label });
  const association = (account, labelId, chatId, type = "add", observedAt) => accounts.mirrorLabelAssignment(
    account, { type, association: { type: "label_jid", chatId, labelId }, observedAt },
  );
  return { pool, accounts, primary, second, privateAccount, messages, receive, edit, association };
}

test("espelhamento de catálogo preserva IDs e aplica associações e remoções recebidas fora da ordem do catálogo", postgres, async t => {
  const { pool, accounts, primary, second, messages, receive, edit, association } = await fixture(t);
  const phone = "12025551001";
  const jid = waJid(phone);
  const message = await receive(primary, phone, "mirror-primary");
  await association(primary, "one", jid);
  await association(primary, "discarded", jid);
  await association(primary, "discarded", jid, "remove");
  const { rows: pending } = await pool.query(`SELECT provider_id,active,label_id FROM mek_whatsapp_label_assignments
    WHERE account_id=$1 ORDER BY provider_id`, [primary.id]);
  assert.deepEqual(pending, [
    { provider_id: "discarded", active: false, label_id: null },
    { provider_id: "one", active: true, label_id: null },
  ]);
  await edit(primary, { id: "one", name: "Pagamento", color: 0 });
  await edit(primary, { id: "two", name: "Pagamento", color: 0 });
  await edit(primary, { id: "discarded", name: "Removida antes do catálogo", color: 2 });
  await association(primary, "two", jid);
  const label = async (account, providerId) => (await pool.query(`
    SELECT p.label_id,p.provider_name,p.active,l.name,l.color,l.active AS "labelActive"
    FROM mek_whatsapp_label_links p LEFT JOIN mek_labels l ON (l.account_id,l.id)=(p.account_id,p.label_id)
    WHERE p.account_id=$1 AND p.session_id=$2 AND p.provider_id=$3`, [account.id, account.sessionId, providerId])).rows[0];
  const one = await label(primary, "one");
  const two = await label(primary, "two");
  assert.notEqual(one.label_id, two.label_id);
  assert.equal(one.color, 0);
  // Startup remains idempotent even with distinct provider IDs sharing the name.
  await ensureSchema(pool);
  assert.deepEqual(new Set(await accounts.getCustomerLabels(primary.id, message.customer_id)), new Set([one.label_id, two.label_id]));

  await edit(primary, { id: "one", name: "Pagamento confirmado", color: 19 });
  assert.deepEqual(await label(primary, "one"), {
    ...one, provider_name: "Pagamento confirmado", name: "Pagamento confirmado", color: 19,
  });
  assert.deepEqual(await label(primary, "two"), two);
  const lid = "872223440011@lid";
  await messages(primary).recordIdentityMapping(lid, jid);
  await association(primary, "one", lid, "remove");
  assert.deepEqual(await accounts.getCustomerLabels(primary.id, message.customer_id), [two.label_id]);
  await edit(primary, { id: "two", deleted: true });
  assert.deepEqual(await accounts.getCustomerLabels(primary.id, message.customer_id), []);
  assert.deepEqual(await label(primary, "two"), { ...two, active: false, labelActive: false });
  const { rows: removed } = await pool.query(`SELECT active,sync_status FROM mek_customer_label_sync
    WHERE (account_id,customer_id,label_id)=($1,$2,$3)`, [primary.id, message.customer_id, two.label_id]);
  assert.deepEqual(removed, [{ active: false, sync_status: "LOCAL" }]);

  await edit(second, { id: "one", name: "Pagamento", color: 7 });
  assert.notEqual((await label(second, "one")).label_id, one.label_id);
  await edit({ ...primary, sessionId: "retired" }, { id: "one", deleted: true });
  assert.equal((await label(primary, "one")).active, true);
  await accounts.saveSettings(primary.id, { settings: { mirrorWhatsAppLabels: false }, aiProfile: {} });
  await edit(primary, { id: "one", deleted: true });
  assert.equal((await label(primary, "one")).active, true);
  assert.equal((await label(second, "one")).color, 7);
});

test("caixa agrupa contagens canônicas, filtra por etiqueta e apresenta sincronização e modo offline", postgres, async t => {
  const { pool, primary, second, privateAccount, receive, edit, association } = await fixture(t);
  const sharedPhone = "12025551002";
  const secondPhone = "12025551003";
  const sharedKey = "phone:" + sharedPhone;
  const secondKey = "phone:" + secondPhone;
  const accountIds = [primary.id, second.id];
  await receive(primary, sharedPhone, "shared-primary");
  await receive(second, sharedPhone, "shared-second");
  await receive(second, secondPhone, "another-second");
  await receive(privateAccount, sharedPhone, "shared-private");
  for (const account of [primary, second, privateAccount]) {
    await edit(account, { id: "same-provider-id", name: "Pedido compartilhado", color: 7 });
    await association(account, "same-provider-id", waJid(sharedPhone));
  }
  await association(second, "same-provider-id", waJid(secondPhone));
  await edit(primary, { id: "reconcile", name: "Reconciliar", color: 2 });
  await edit(primary, { id: "offline", name: "Offline", color: 3 });

  const index = await listInboxLabels(pool, { accountIds });
  const shared = index.labels.filter(item => item.name === "Pedido compartilhado");
  assert.equal(index.totalCount, 2);
  assert.deepEqual(shared.map(item => [item.accountId, item.count, item.groupCount]), [[primary.id,1,2], [second.id,2,2]]);
  assert.notEqual(shared[0].id, shared[1].id);
  assert.ok(shared.every(item => item.providerId === "same-provider-id" && item.color === 7));
  const primaryOnly = await listInboxLabels(pool, { accountIds: [primary.id], visibleAccountIds: accountIds });
  assert.deepEqual(primaryOnly.labels.filter(item => item.name === "Pedido compartilhado")
    .map(item => [item.accountId, item.count, item.groupCount]), [[primary.id,1,1]]);
  assert.deepEqual((await listInboxConversations(pool, { accountIds, labelIds: [shared[0].id] }))
    .conversations.map(row => row.key), [sharedKey]);
  const secondaryMatches = await listInboxConversations(pool, { accountIds, labelIds: [shared[1].id] });
  assert.deepEqual(new Set(secondaryMatches.conversations.map(row => row.key)), new Set([sharedKey, secondKey]));
  const privateLabel = (await listInboxLabels(pool, { accountIds: [privateAccount.id] }))
    .labels.find(item => item.providerId === "same-provider-id");
  assert.deepEqual((await listInboxConversations(pool, { accountIds, labelIds: [privateLabel.id] })).conversations, []);

  const conversation = await getInboxConversation(pool, { accountIds, key: sharedKey });
  const list = () => listInboxConversationLabels(pool, { accountIds, conversation });
  const fromShared = (await list()).filter(item => item.name === "Pedido compartilhado");
  assert.deepEqual(fromShared.map(item => [item.accountId,item.assigned,item.syncStatus]), [
    [primary.id,true,"SYNCED"], [second.id,true,"SYNCED"],
  ]);
  const mirror = index.labels.find(item => item.providerId === "reconcile");
  const offline = index.labels.find(item => item.providerId === "offline");
  const patched = [];
  const context = { ...primary, whatsappStatus: () => ({ connected: true }),
    manager: { async setChatLabel(args) {
      patched.push(args);
      if (!args.assigned) await association(primary, "reconcile", waJid(sharedPhone));
    } } };
  const patch = (label, assigned, runtime = context) => setInboxConversationLabel(pool, {
    accountId: primary.id, labelId: label.id, assigned, conversation, context: runtime,
  });
  assert.equal((await patch(mirror, true)).syncStatus, "APPLIED");
  assert.equal((await list()).find(item => item.id === mirror.id).assigned, true);
  assert.equal((await patch(mirror, false)).syncStatus, "APPLIED");
  await association(primary, "reconcile", waJid(sharedPhone), "add", new Date(Date.now() - 5000));
  const after = (await list()).find(item => item.id === mirror.id);
  assert.equal(after.assigned, false);
  assert.equal(after.syncStatus, "APPLIED");

  const disconnected = { ...context, whatsappStatus: () => ({ connected: false }) };
  assert.equal((await patch(offline, true, disconnected)).syncStatus, "OFFLINE");
  const local = (await list()).find(item => item.id === offline.id);
  assert.equal(local.assigned, true);
  assert.equal(local.syncStatus, "OFFLINE");
  assert.deepEqual(patched, [
    { remoteJid: waJid(sharedPhone), labelId: "reconcile", assigned: true },
    { remoteJid: waJid(sharedPhone), labelId: "reconcile", assigned: false },
  ]);
  await new PostgresAuthStore(pool, primary.sessionId).clear();
  assert.equal((await list()).find(item => item.id === offline.id).assigned, true);

  const reconnected = { ...primary };
  await edit(reconnected, { id: "same-provider-id", name: "Pedido compartilhado", color: 7 });
  await association(reconnected, "same-provider-id", waJid(sharedPhone));
  const catalog = await listInboxLabels(pool, { accountIds });
  assert.deepEqual(catalog.labels.filter(item => item.name === "Pedido compartilhado").map(item => item.id),
    shared.map(item => item.id));
  const afterReconnect = await getInboxConversation(pool, { accountIds, key: sharedKey });
  assert.deepEqual(afterReconnect.sourceAccountIds, conversation.sourceAccountIds);
  assert.deepEqual(afterReconnect.messages.map(item => item.id), conversation.messages.map(item => item.id));
});
