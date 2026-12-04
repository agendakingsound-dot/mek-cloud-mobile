import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { AccountsStore } from "../accounts-store.js";
import { ensureSchema } from "../db.js";
import { MessageStore } from "../message-store.js";
import { OutboundQueue } from "../outbound-queue.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const phone = "12025550169";
const remoteJid = phone + "@s.whatsapp.net";

test("fila durável com PostgreSQL e transporte WhatsApp simulado", {
  skip: databaseUrl ? false : "MEK_TEST_DATABASE_URL não definida",
}, async t => {
  const url = new URL(databaseUrl);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const setup = new pg.Pool({ connectionString: url.href });
  const schema = "mek_outbound_test_" + randomUUID().replaceAll("-", "");
  await setup.query('CREATE SCHEMA "' + schema + '"');
  url.searchParams.set("options", "-c search_path=" + schema);
  const pool = new pg.Pool({ connectionString: url.href });
  t.after(async () => {
    await pool.end();
    try { await setup.query('DROP SCHEMA "' + schema + '" CASCADE'); }
    finally { await setup.end(); }
  });
  await ensureSchema(pool, { legacySession: "queue-primary", legacyPhone: "12025550166" });
  const accounts = new AccountsStore(pool);
  const secondRow = await accounts.create({ name: "Conta de teste", phone: "12025550167" });

  const sent = [];
  const accepted = [];
  function account(id, sessionId) {
    const fixture = {
      id, sessionId, connected: false,
      messageStore: new MessageStore(pool, { accountId: id, sessionId }),
      manager: {
        getPublicStatus: () => ({ connected: fixture.connected }),
        async sendText({ remoteJid, messageId, text }) {
          sent.push({ accountId: id, remoteJid, messageId, text });
          if (fixture.rejectSend) throw fixture.rejectSend;
          return { id: messageId, timestamp: new Date().toISOString() };
        },
      },
    };
    return fixture;
  }
  const primary = account("primary", "queue-primary");
  const second = account(secondRow.id, secondRow.pendingSessionId ?? secondRow.sessionId);
  const getAccounts = () => [primary, second];
  const queue = new OutboundQueue(pool, {
    getAccounts, maxAttempts: 2, retryDelayMs: 0, onSent: event => accepted.push(event),
  });
  const enqueue = (requestId, overrides = {}) => queue.enqueue({
    accountId: primary.id, requestId, phone, remoteJid, content: "Mensagem de teste", conversationId: "phone:" + phone,
    ...overrides,
  });

  await t.test("WA-02 assume apenas o envio autorizado e mantém a mesma linha canônica", async () => {
    second.connected = true;
    await primary.messageStore.recordInbound({
      remoteJid, phone, whatsappMessageId: "queue-inbound-fixture", messageType: "TEXT", content: "Recebida na WA-01",
    });
    const input = { allowFailover: true };
    const [first, concurrent] = await Promise.all([enqueue("cross-account", input), enqueue("cross-account", input)]);
    assert.equal(first.message.id, concurrent.message.id);
    assert.notEqual(first.duplicate, concurrent.duplicate);

    await pool.query("UPDATE mek_whatsapp_messages SET updated_at=now()-interval '1 hour' WHERE id=$1", [first.message.id]);
    await primary.messageStore.expirePending();
    assert.equal((await queue.get(first.message.id)).status, "PENDING");

    await Promise.all([queue.dispatch(first.message.id), queue.dispatch(first.message.id)]);
    const row = await queue.get(first.message.id);
    assert.equal(row.status, "SENT");
    assert.equal(row.account_id, second.id);
    assert.equal(row.session_id, second.sessionId);
    assert.equal(row.dispatch_original_account_id, primary.id);
    assert.ok(row.dispatch_audit.some(event => event.accountId === second.id &&
      event.failoverReason === "ORIGINAL_ACCOUNT_OFFLINE"));
    assert.equal(row.dispatch_attempts, 1);
    assert.ok(row.customer_id && row.chat_id);
    const { rows } = await pool.query(
      "SELECT crm_conversation_id,account_id FROM mek_whatsapp_messages WHERE id=$1 OR whatsapp_message_id=$2 ORDER BY id",
      [row.id, "queue-inbound-fixture"],
    );
    assert.deepEqual(rows, [
      { crm_conversation_id: "phone:" + phone, account_id: primary.id },
      { crm_conversation_id: "phone:" + phone, account_id: second.id },
    ]);
    const duplicate = await enqueue("cross-account", input);
    assert.equal(duplicate.message.id, row.id);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.conflict, false);
    assert.equal((await enqueue("cross-account", { content: "Mensagem diferente" })).conflict, true);
    const anotherPhone = "12025550170";
    assert.equal((await enqueue("cross-account", {
      phone: anotherPhone, remoteJid: anotherPhone + "@s.whatsapp.net", conversationId: "phone:" + anotherPhone,
    })).conflict, true);
    const sameIdOtherAccount = await enqueue("cross-account", { accountId: second.id });
    assert.notEqual(sameIdOtherAccount.message.id, row.id);
    await queue.dispatch(sameIdOtherAccount.message.id);
    assert.deepEqual(sent.map(item => [item.accountId, item.remoteJid]), [
      [second.id, remoteJid], [second.id, remoteJid],
    ]);
    assert.equal(sent[0].messageId, row.whatsapp_message_id);
    assert.equal(accepted.length, 2);
    assert.equal(accepted[0].requestId, "cross-account");
  });

  await t.test("reagenda falha explícita e permite recuperar apenas tentativas comprovadamente não enviadas", async () => {
    const { message } = await enqueue("offline-then-retry");
    const before = sent.length;
    assert.equal((await queue.dispatch(message.id)).status, "RETRY_WAIT");
    const failed = await queue.dispatch(message.id);
    assert.equal(failed.status, "FAILED");
    assert.equal(failed.error_code, "RETRY_EXHAUSTED");
    assert.equal(sent.length, before);
    const retry = await queue.retryFailed(message.id);
    assert.equal(retry.id, message.id);
    assert.equal(retry.dispatch_attempts, 2);
    assert.ok(retry.dispatch_audit.some(event => event.outcome === "MANUAL_RETRY"));
    assert.equal(await queue.retryFailed(message.id), null);

    primary.connected = true;
    primary.rejectSend = Object.assign(new Error("informação interna"), { safeToRetry: true });
    const transient = await queue.dispatch(message.id);
    assert.equal(transient.status, "RETRY_WAIT");
    assert.equal(transient.error_code, "WHATSAPP_TEMPORARY_UNAVAILABLE");
    primary.rejectSend = null;
    const result = await queue.dispatch(message.id);
    assert.equal(result.status, "SENT");
    assert.equal(result.error_code, null);
    assert.equal(result.dispatch_attempts, 4);
    assert.equal(result.id, message.id);
    assert.equal(sent.at(-1).accountId, primary.id);
  });

  await t.test("não reenvia resultados ambíguos, expirados nem rejeições definitivas", async () => {
    const { message } = await enqueue("uncertain");
    const before = sent.length;
    primary.rejectSend = new Error("resultado desconhecido");
    assert.equal((await queue.dispatch(message.id)).status, "SEND_UNCONFIRMED");
    assert.equal(await queue.retryFailed(message.id), null);
    assert.equal((await queue.dispatch(message.id)).status, "SEND_UNCONFIRMED");
    assert.equal(sent.length, before + 1);

    const { message: expired } = await enqueue("expired-worker");
    await queue.claim(expired.id);
    await pool.query("UPDATE mek_whatsapp_messages SET dispatch_claim_until=now()-interval '1 second' WHERE id=$1", [expired.id]);
    assert.equal((await queue.dispatch(expired.id)).status, "SEND_UNCONFIRMED");
    assert.equal(await queue.retryFailed(expired.id), null);
    assert.equal(sent.length, before + 1);

    const { message: rejected } = await enqueue("rejected");
    primary.rejectSend = Object.assign(new Error("destino rejeitado"), { definitelyNotSent: true });
    assert.equal((await queue.dispatch(rejected.id)).error_code, "WHATSAPP_PERMANENT_REJECTION");
    assert.equal(await queue.retryFailed(rejected.id), null);

    const failures = await queue.listFailures(10);
    assert.deepEqual(new Set(failures.map(item => item.request_id)), new Set(["uncertain", "expired-worker", "rejected"]));
    assert.ok(failures.every(item => !("content" in item) && !("phone" in item) && !("remote_jid" in item)));
    primary.rejectSend = null;
  });

  await t.test("a confirmação perdida no PostgreSQL não envia novamente após aceitação", async () => {
    const { message } = await enqueue("accepted-then-storage-failure");
    const before = sent.length;
    const markSent = primary.messageStore.markSent;
    primary.messageStore.markSent = async () => { throw new Error("PostgreSQL indisponível"); };
    try {
      const uncertain = await queue.dispatch(message.id);
      assert.equal(uncertain.status, "SEND_UNCONFIRMED");
      assert.equal(uncertain.error_code, "SENT_BUT_PERSISTENCE_UNCONFIRMED");
    } finally {
      primary.messageStore.markSent = markSent;
    }
    assert.equal(await queue.retryFailed(message.id), null);
    await queue.dispatch(message.id);
    assert.equal(sent.length, before + 1);
    await primary.messageStore.updateDeliveryByWhatsAppId(message.whatsapp_message_id, "SERVER_ACK");
    assert.equal((await queue.get(message.id)).status, "SERVER_ACK");
  });

  await t.test("LID sem telefone não migra para outra conta nem para outra sessão", async () => {
    primary.connected = false;
    const create = () => enqueue("opaque-session", {
      remoteJid: "55555555555@lid", phone: null, conversationId: null, allowFailover: true,
      requiredSessionId: primary.sessionId,
    });
    const { message } = await create();
    assert.equal(message.dispatch_allow_failover, false);
    const before = sent.length;
    assert.equal((await queue.dispatch(message.id)).status, "RETRY_WAIT");
    await pool.query("UPDATE mek_accounts SET pending_session_id='new-queue-session' WHERE id=$1", [primary.id]);
    const failed = await queue.dispatch(message.id);
    assert.equal(failed.status, "FAILED");
    assert.equal(failed.error_code, "WHATSAPP_IDENTITY_SESSION_CHANGED");
    assert.equal(failed.account_id, primary.id);
    assert.equal(await queue.retryFailed(message.id), null);
    assert.equal(sent.length, before);
  });
});
