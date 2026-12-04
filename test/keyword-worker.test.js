import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { AccountsStore } from "../accounts-store.js";
import { normalizeRule } from "../automation-model.js";
import { AutomationStore } from "../automation-store.js";
import { evaluateStoredEvent, executeAutomationJob } from "../automation-worker.js";
import { ensureSchema } from "../db.js";
import { MessageStore } from "../message-store.js";
import { ensureOperationsSchema } from "../operations-store.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const send = { type: "SEND_WHATSAPP", provider: "BAILEYS", message: "Olá, {{primeiro_nome}}!" };

test("regras de palavra-chave mantêm o catálogo na origem da regra e os efeitos na conta receptora", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 30000,
}, async t => {
  const url = new URL(databaseUrl);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const setup = new pg.Pool({ connectionString: url.href });
  const schema = "mek_keyword_worker_" + randomUUID().replaceAll("-", "");
  await setup.query('CREATE SCHEMA "' + schema + '"');
  url.searchParams.set("options", "-c search_path=" + schema);
  const pool = new pg.Pool({ connectionString: url.href });
  t.after(async () => {
    await pool.end();
    try { await setup.query('DROP SCHEMA "' + schema + '" CASCADE'); }
    finally { await setup.end(); }
  });
  await ensureSchema(pool);
  const accounts = new AccountsStore(pool);
  const receiver = await accounts.create({ name: "Conta de origem", phone: "12025550172" });
  await ensureOperationsSchema(pool);
  const submitted = [];
  function runtime(id, sessionId) {
    const context = {
      id, sessionId, name: id,
      automationStore: new AutomationStore(pool, id),
      messageStore: new MessageStore(pool, { accountId: id, sessionId }),
      manager: {
        getPublicStatus: () => ({ connected: true }),
        async sendText(args) {
          submitted.push({ accountId: id, ...args });
          if (context.reject) throw new Error("Provedor sem confirmação");
          return { id: args.messageId };
        },
      },
    };
    return context;
  }
  const owner = runtime("primary", "primary");
  const source = runtime(receiver.id, receiver.pendingSessionId ?? receiver.sessionId);
  const catalog = owner.automationStore;
  const sourceStore = source.automationStore;
  const options = { resolveAccount: id => id === source.id ? source : undefined };
  const executeNext = async () => executeAutomationJob(owner, await catalog.claimJob(), options);
  const setAvailable = (id, interval) => pool.query(
    "UPDATE mek_automation_jobs SET available_at=now()+$2::interval WHERE account_id='primary' AND id=$1",
    [id, interval],
  );
  const storedJobs = async eventId => (await pool.query(
    "SELECT id,status FROM mek_automation_jobs WHERE account_id='primary' AND event_id=$1 ORDER BY action_index", [eventId],
  )).rows;
  const createRule = (keyword, actions) => catalog.createRule(normalizeRule({
    name: keyword, enabled: true, trigger: { type: "KEYWORD", keywords: [keyword], accountScope: "ALL" }, actions,
  }));
  async function inbound(customerJid, phone, keyword, expectedJobs) {
    const message = await source.messageStore.recordInbound({
      remoteJid: customerJid, phone, whatsappMessageId: "fixture-" + keyword, messageType: "TEXT", content: keyword,
      rawPayload: { pushName: "Maria Silva", sessionId: source.sessionId },
    });
    await sourceStore.ingestEvent({
      id: "fixture-" + message.id, type: "WHATSAPP_MESSAGE_RECEIVED", timestamp: new Date().toISOString(),
      customerId: "mek:" + message.customer_id,
      metadata: { whatsappMessageRowId: message.id, customer: { phone: "12025550999" } },
    });
    assert.equal((await sourceStore.processEvents(evaluateStoredEvent)).queued, expectedJobs);
    return { message, eventId: "keyword:" + source.id + ":" + message.id };
  }

  const label = await accounts.createLabel(owner.id, "Atendimento por palavra");
  const next = await catalog.createRule(normalizeRule({
    name: "Dar sequência", enabled: true, trigger: { type: "EVENT", eventType: "SERVICE_COMPLETED" },
    actions: [{ type: "UPDATE_CRM", notes: "Recebido na origem", status: "CLIENTE" }],
  }));
  await createRule("orçamento", [send, { type: "APPLY_LABEL", labelId: label.id }, { type: "QUEUE_RULE", ruleId: next.id }]);
  const phone = "12025550173";
  const { message, eventId } = await inbound(phone + "@s.whatsapp.net", phone, "orçamento", 3);
  const [first, followup, chain] = await storedJobs(eventId);
  await setAvailable(first.id, "1 minute");
  await setAvailable(chain.id, "2 minutes");
  const deferred = await executeNext();
  assert.equal(deferred.id, followup.id);
  assert.equal(deferred.error, "KEYWORD_WAITING_FOR_PREVIOUS_ACTION");
  assert.equal(deferred.attempts, 0);
  assert.deepEqual(submitted, []);

  await sourceStore.setPaused(true);
  await setAvailable(first.id, "-1 second");
  assert.equal((await executeNext()).error, "AUTOMATION_PAUSED");
  await sourceStore.setPaused(false);
  await setAvailable(first.id, "-1 second");
  const delivered = await executeNext();
  assert.equal(delivered.status, "DONE", delivered.error);
  assert.deepEqual(submitted.map(item => [item.accountId, item.remoteJid, item.text]), [
    [source.id, phone + "@s.whatsapp.net", "Olá, Maria!"],
  ]);
  await setAvailable(followup.id, "-1 second");
  assert.equal((await executeNext()).status, "DONE");
  const labels = await pool.query(
    "SELECT c.account_id,l.name FROM mek_customer_labels c JOIN mek_labels l ON (l.account_id,l.id)=(c.account_id,c.label_id)",
  );
  assert.deepEqual(labels.rows, [{ account_id: source.id, name: label.name }]);

  await setAvailable(chain.id, "-1 second");
  assert.equal((await executeNext()).status, "DONE");
  assert.equal((await catalog.processEvents(evaluateStoredEvent)).queued, 1);
  assert.equal((await executeNext()).status, "DONE");
  const customers = await pool.query("SELECT account_id,notes FROM mek_customers WHERE id=$1 AND account_id=$2",
    [message.customer_id, source.id]);
  assert.deepEqual(customers.rows, [{ account_id: source.id, notes: "Recebido na origem" }]);
  assert.equal((await sourceStore.listHistory()).jobs.length, 0);

  await createRule("status", [send, { type: "UPDATE_CRM", notes: "não executar" }]);
  await pool.query("DELETE FROM mek_automation_recipient_limits WHERE account_id=$1", [source.id]);
  await pool.query("UPDATE mek_ops_worker SET next_send_at=now() WHERE account_id=$1", [source.id]);
  source.reject = true;
  await inbound(phone + "@s.whatsapp.net", phone, "status", 2);
  assert.equal((await executeNext()).status, "UNCERTAIN");
  assert.equal((await executeNext()).error, "KEYWORD_PREVIOUS_ACTION_FAILED");
  assert.deepEqual((await pool.query("SELECT notes FROM mek_customers WHERE account_id=$1 AND id=$2",
    [source.id, message.customer_id])).rows, [{ notes: "Recebido na origem" }]);
  source.reject = false;

  await createRule("somente LID", [send]);
  const lid = "55555555555@lid";
  await inbound(lid, null, "somente LID", 1);
  source.sessionId = "replacement-session";
  const stale = await executeNext();
  assert.equal(stale.status, "SKIPPED");
  assert.equal(stale.error, "KEYWORD_IDENTITY_SESSION_CHANGED");
  assert.equal(submitted.length, 2);

  const authentic = (await catalog.getJob(first.id)).payload.event;
  const legacy = await catalog.createRule(normalizeRule({
    name: "Fluxo ERP antigo", enabled: true, trigger: { type: "EVENT", eventType: "QUOTE_CREATED" },
    actions: [{ type: "QUEUE_RULE", ruleId: next.id }],
  }));
  const forged = {
    id: "erp-foreign-keyword-metadata", type: "QUOTE_CREATED", customerId: authentic.customerId,
    timestamp: new Date().toISOString(), metadata: { keywordRun: authentic.metadata.keywordRun },
  };
  await catalog.ingestEvent(forged);
  assert.equal((await catalog.processEvents(evaluateStoredEvent)).queued, 1);
  const legacyJob = await catalog.claimJob();
  assert.equal(legacyJob.ruleId, legacy.id);
  await catalog.settleJob(legacyJob.id, { claimId: legacyJob.claimId, status: "DONE" });
  await catalog.ingestEvent({ ...forged, id: "auto-chain:" + legacyJob.id, type: "AUTOMATION_CHAINED",
    metadata: { ...forged.metadata, workflow: { targetRuleId: next.id, visited: [legacy.id] } } });
  assert.equal((await catalog.processEvents(evaluateStoredEvent)).queued, 1);
  assert.equal((await executeNext()).error, "KEYWORD_SOURCE_UNVERIFIED");
});
