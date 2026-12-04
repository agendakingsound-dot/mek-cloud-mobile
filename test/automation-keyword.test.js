import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { matchesKeyword, normalizeRule, planEvent, scheduledEvent } from "../automation-model.js";
import { AutomationStore } from "../automation-store.js";
import { ensureSchema } from "../db.js";
import { MessageStore } from "../message-store.js";

function config({ trigger = {}, ...overrides } = {}) {
  return normalizeRule({
    name: "Responder palavra-chave", enabled: true,
    actions: [{ type: "SEND_WHATSAPP", message: "Posso ajudar com seu orçamento." }],
    ...overrides, trigger: { type: "KEYWORD", keywords: ["Orçamento"], ...trigger },
  });
}

test("palavras-chave respeitam acentos, espaços, caixa e o tipo de correspondência", () => {
  const { trigger, singleExecution } = config({ trigger: { keywords: [" Orçamento ", "orcamento", "Olá   MEK"] } });
  assert.deepEqual(trigger.keywords, ["Orçamento", "Olá   MEK"]);
  assert.equal(singleExecution, true);
  assert.equal(trigger.accountScope, "ACCOUNT");
  assert.ok(matchesKeyword(trigger, "Quero um ORÇAMENTO."));
  assert.ok(matchesKeyword(trigger, "Sim, olá\t\nmek!"));
  const exact = config({ trigger: { matchMode: "EXACT", foldAccents: false } }).trigger;
  assert.ok(matchesKeyword(exact, "  ORC\u0327AMENTO  "));
  assert.ok(!matchesKeyword(exact, "orcamento"));
  assert.ok(!matchesKeyword(exact, "quero orçamento"));
  assert.throws(() => config({ trigger: { keywords: ["    "] } }), { code: "INVALID_AUTOMATION" });
  assert.throws(() => config({ trigger: { keywords: "orçamento" } }), { code: "INVALID_AUTOMATION" });
  assert.throws(() => config({ trigger: { accountScope: "OUTRO" } }), { code: "INVALID_AUTOMATION" });
  assert.throws(() => config({ trigger: { foldAccents: 1 } }), { code: "INVALID_AUTOMATION" });

  const rule = { ...config(), id: randomUUID() };
  const event = { id: "fixture", timestamp: new Date().toISOString(), type: "WHATSAPP_KEYWORD",
    metadata: { keywordRun: { ruleId: rule.id } } };
  assert.equal(planEvent(event, [rule]).length, 1);
  assert.equal(planEvent({ ...event, type: "WHATSAPP_MESSAGE_RECEIVED" }, [rule]).length, 0);
  assert.equal(planEvent({ ...event, type: "AUTOMATION_CHAINED", metadata: { workflow: { targetRuleId: rule.id } } }, [rule]).length, 0);
  assert.equal(scheduledEvent(rule, { customerId: "fixture", customer: {} }), null);
});

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
test("mensagem nativa aplica prioridade e escopo, guarda identidade canônica e ignora replays", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 25000,
}, async t => {
  const schema = "mek_keyword_test_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: scoped.href });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await ensureSchema(pool);
  for (const id of ["wa-02", "wa-03"]) {
    await pool.query("INSERT INTO mek_accounts(id,name,session_id,lock_key) VALUES ($1,$1,$2,$2)", [id, id + "-session"]);
  }

  const first = new AutomationStore(pool, "primary");
  const second = new AutomationStore(pool, "wa-02");
  const third = new AutomationStore(pool, "wa-03");
  const nativeStore = store => new MessageStore(pool, { accountId: store.accountId, sessionId: store.accountId + "-session" });
  const native = (store, remoteJid, whatsappMessageId, content = "Tenho interesse em orçamento") =>
    nativeStore(store).recordInbound({ remoteJid, whatsappMessageId, content, messageType: "TEXT" });
  const event = (row, eventId = "fixture:" + row.id) => ({
    id: eventId, type: "WHATSAPP_MESSAGE_RECEIVED", timestamp: new Date().toISOString(),
    metadata: { whatsappMessageRowId: row.id, customer: { phone: "12025550000" }, message: { text: "orçamento" } },
  });
  const process = async (store, entry) => {
    if (entry) await store.ingestEvent(entry);
    return (await store.processEvents(() => [], { limit: 1 })).queued;
  };
  const crmId = async row => {
    const { rows: [record] } = await pool.query(`SELECT d.id FROM mek_whatsapp_messages m
      JOIN mek_crm_identity_directory d ON d.identity_key=m.crm_conversation_id WHERE m.id=$1`, [row.id]);
    return record.id;
  };
  const high = await first.createRule(config({ priority: 100, trigger: { accountScope: "ALL" } }));
  const low = await second.createRule(config({ priority: 10, trigger: { accountScope: "ALL" } }));
  const local = await third.createRule(config({
    name: "Agenda local", priority: 80, singleExecution: false,
    trigger: { keywords: ["agenda"], matchMode: "EXACT" },
  }));
  const lid = "199124125627@lid";
  const pn = "12025550110@s.whatsapp.net";
  const isolated = await native(second, lid, "wa-lid");
  assert.equal(await process(first, event(isolated, "foreign-row")), 0);
  assert.equal(await process(second, event(isolated)), 1);
  const { jobs: [initial] } = await first.listHistory({ ruleId: high.id });
  const originalCrm = await crmId(isolated);
  assert.equal(initial.accountId, first.accountId);
  assert.equal(initial.payload.event.type, "WHATSAPP_KEYWORD");
  assert.equal(initial.payload.event.customerId, "crm:" + originalCrm);
  assert.equal(initial.payload.event.metadata.customer.phone, undefined);
  assert.deepEqual(initial.payload.event.metadata.keywordRun, {
    ruleId: high.id, sourceAccountId: second.accountId, sourceCustomerId: "mek:" + isolated.customer_id,
    sourceSessionId: "wa-02-session",
  });
  assert.deepEqual(await first.processEvents(() => []), { processed: 0, queued: 0 });
  assert.equal(await process(second, event(isolated, "source-replay")), 0);

  await nativeStore(second).recordIdentityMapping(lid, pn);
  const promotedCrm = await crmId(isolated);
  assert.notEqual(promotedCrm, originalCrm);
  const sameCustomer = await native(first, pn, "wa-pn");
  assert.equal(await crmId(sameCustomer), promotedCrm);
  assert.equal(await process(first, event(sameCustomer)), 0);
  assert.equal((await second.listHistory({ ruleId: low.id })).jobs.length, 0);
  assert.equal(await second.resetKeyword(high.id, promotedCrm), 0);
  assert.equal(await first.resetKeyword(high.id, promotedCrm), 1);
  assert.equal(await process(first, event(sameCustomer, "suppressed-source-replay")), 0);
  assert.equal(await process(second, event(isolated, "reset-source-replay")), 0);
  assert.equal(await process(second, event(await native(second, pn, "post-reset"))), 1);
  const { jobs: highJobs } = await first.listHistory({ ruleId: high.id });
  assert.equal(highJobs.length, 2);
  assert.equal(highJobs[0].payload.event.customerId, "crm:" + promotedCrm);
  assert.equal(highJobs[0].payload.event.metadata.customer.phone, "12025550110");

  const another = "12025550111@s.whatsapp.net";
  assert.equal(await process(first, event(await native(first, another, "preview-spoof", "Bom dia"))), 0);
  assert.equal(await process(second, event(await native(second, another, "outside-scope", "agenda"))), 0);
  assert.equal(await process(third, event(await native(third, another, "local-one", "agenda"))), 1);
  assert.equal(await process(third, event(await native(third, another, "local-two", "agenda"))), 1);
  assert.equal((await third.listHistory({ ruleId: local.id })).jobs.length, 2);

  const simultaneous = await Promise.all([
    native(first, another, "concurrent-one"),
    native(second, another, "concurrent-two"),
  ]);
  const outcomes = await Promise.all([process(first, event(simultaneous[0])), process(second, event(simultaneous[1]))]);
  assert.deepEqual(outcomes.sort(), [0, 1]);
  assert.equal((await second.listHistory({ ruleId: low.id })).jobs.length, 0);

  await first.setPaused(true);
  const fallback = await native(third, "12025550112@s.whatsapp.net", "owner-paused");
  assert.equal(await process(third, event(fallback)), 1);
  assert.equal((await second.listHistory({ ruleId: low.id })).jobs.length, 1);
  const evidence = await pool.query("SELECT claimed,reset_at IS NOT NULL AS reset FROM mek_automation_keyword_runs WHERE rule_id=$1", [high.id]);
  assert.equal(evidence.rows.filter(row => row.claimed).length, 3);
  assert.equal(evidence.rows.filter(row => !row.claimed).length, 2);
  assert.equal(evidence.rows.filter(row => row.reset).length, 1);
});
