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
async function keywordFixture(t) {
  const schema = "mek_keyword_test_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const admin = new pg.Pool({ connectionString: databaseUrl });
  let pool = new pg.Pool({ connectionString: scoped.href });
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
  return { pool, async reopen() {
    await pool.end();
    pool = new pg.Pool({ connectionString: scoped.href });
    await ensureSchema(pool);
    return pool;
  } };
}

test("mensagem nativa aplica prioridade e escopo, guarda identidade canônica e ignora replays", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 25000,
}, async t => {
  const { pool } = await keywordFixture(t);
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

test("repetição de palavra-chave valida as cinco políticas e mantém as regras legadas", () => {
  assert.equal(config().trigger.repetition.mode, "ONCE");
  assert.equal(config({ singleExecution: true }).trigger.repetition.mode, "ONCE");
  assert.equal(config({ singleExecution: false }).trigger.repetition.mode, "ALWAYS");
  for (const mode of ["ALWAYS", "ONCE", "CONVERSATION"]) {
    const rule = config({ trigger: { repetition: { mode } } });
    assert.equal(rule.trigger.repetition.mode, mode);
    assert.equal(rule.singleExecution, mode !== "ALWAYS");
  }
  for (const mode of ["COOLDOWN", "INACTIVITY"]) {
    for (const intervalMinutes of [1, 525600]) {
      assert.deepEqual(config({ trigger: { repetition: { mode, intervalMinutes } } }).trigger.repetition,
        { mode, intervalMinutes });
    }
    for (const intervalMinutes of [undefined, 0, -1, 1.5, "60", 525601]) {
      assert.throws(() => config({ trigger: { repetition: { mode, intervalMinutes } } }), { code: "INVALID_AUTOMATION" });
    }
  }
  assert.throws(() => config({ trigger: { repetition: { mode: "SEM_LIMITE_INVALIDO" } } }), { code: "INVALID_AUTOMATION" });
});

test("políticas de repetição usam o histórico persistido em vez de depender da sessão do worker", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 25000,
}, async t => {
  const fixture = await keywordFixture(t);
  let { pool } = fixture;
  const first = "primary";
  const second = "wa-02";
  const anchor = Date.now() - 60000;
  const minutesAgo = minutes => new Date(anchor - minutes * 60000);
  const store = account => new AutomationStore(pool, account);
  const messages = account => new MessageStore(pool, { accountId: account, sessionId: account + "-session" });
  const history = async rule => (await store(first).listHistory({ ruleId: rule.id })).jobs;
  const keyword = (name, mode, intervalMinutes, accountScope = "ALL") => store(first).createRule(config({
    name, actions: [{ type: "LOG_ACTIVITY", title: name }],
    trigger: { keywords: [name], matchMode: "EXACT", accountScope, repetition: { mode, intervalMinutes } },
  }));
  const native = (account, phone, id, content, age, direction = "INBOUND") => messages(account).recordInbound({
    whatsappMessageId: id, remoteJid: phone + "@s.whatsapp.net", messageType: "TEXT",
    occurredAt: minutesAgo(age), content, direction,
  });
  const process = async (record, attempt = "original") => {
    const automation = store(record.account_id);
    await automation.ingestEvent({
      id: `repetition:${record.id}:${attempt}`, type: "WHATSAPP_MESSAGE_RECEIVED",
      timestamp: record.received_at.toISOString(), metadata: { whatsappMessageRowId: record.id },
    });
    return (await automation.processEvents(() => [], { limit: 1 })).queued;
  };
  const crmId = async row => {
    const { rows: [contact] } = await pool.query("SELECT id FROM mek_crm_identity_directory WHERE identity_key=$1", [row.crm_conversation_id]);
    return contact.id;
  };

  await t.test("sempre aceita mensagens novas nas duas contas e mantém deduplicação após reset", async () => {
    const phone = "12025550201";
    const rule = await keyword("sempre", "ALWAYS");
    const a = await native(first, phone, "always-first", "sempre", 10);
    const b = await native(second, phone, "always-second", "sempre", 9);
    assert.equal(await process(a), 1);
    assert.equal(await process(b), 1);
    await store(first).resetKeyword(rule.id, await crmId(a));
    assert.equal(await process(a, "replay-after-reset"), 0);
    assert.equal(await process(await native(second, phone, "always-next", "sempre", 8)), 1);
    assert.equal((await history(rule)).length, 3);
  });

  await t.test("uma vez usa a identidade global e permite nova mensagem após reset", async () => {
    const phone = "12025550202";
    const rule = await keyword("uma vez", "ONCE");
    const a = await native(first, phone, "once-first", "uma vez", 10);
    const b = await native(second, phone, "once-second", "uma vez", 9);
    assert.equal(await process(a), 1);
    assert.equal(await process(b), 0);
    assert.equal(await store(first).resetKeyword(rule.id, await crmId(a)), 1);
    assert.equal(await process(b, "replay-after-reset"), 0);
    assert.equal(await process(await native(second, phone, "once-next", "uma vez", 8)), 1);
    assert.equal((await history(rule)).length, 2);
  });

  await t.test("regras salvas antes do novo campo preservam a repetição antiga", async () => {
    for (const singleExecution of [undefined, false]) {
      const name = singleExecution === false ? "legado sempre" : "legado único";
      const legacy = config({ name, trigger: { keywords: [name], matchMode: "EXACT" }, singleExecution });
      delete legacy.trigger.repetition;
      legacy.singleExecution = singleExecution;
      const rule = await store(first).createRule(legacy);
      const phone = singleExecution === false ? "12025550207" : "12025550206";
      assert.equal(await process(await native(first, phone, name + "-first", name, 5)), 1);
      const subsequent = singleExecution === false ? 1 : 0;
      assert.equal(await process(await native(first, phone, name + "-same", name, 3)), subsequent);
      assert.equal((await history(rule)).length, 1 + subsequent);
    }
  });

  await t.test("intervalo usa o relógio do servidor e sobrevive à reconexão ao banco", async () => {
    const phone = "12025550203";
    const rule = await keyword("intervalo", "COOLDOWN", 1440);
    const a = await native(first, phone, "cooldown-first", "intervalo", 180);
    assert.equal(await process(a), 1);
    pool = await fixture.reopen();

    const ageClaim = minutes => pool.query(`UPDATE mek_automation_keyword_runs
      SET created_at=statement_timestamp()-make_interval(mins => $3)
      WHERE account_id=$1 AND rule_id=$2 AND claimed`, [first, rule.id, minutes]);
    await ageClaim(1439);
    const early = await native(second, phone, "cooldown-early", "intervalo", 60);
    assert.equal(await process(early), 0);
    await ageClaim(1440);
    assert.equal(await process(await native(second, phone, "cooldown-passed", "intervalo", 50)), 1);
    assert.equal(await process(early, "replay-after-window"), 0);

    assert.ok(await store(first).resetKeyword(rule.id, await crmId(a)));
    assert.equal(await process(a, "replay-after-reset"), 0);
    assert.equal(await process(await native(first, phone, "cooldown-reset", "intervalo", 40)), 1);
    assert.equal((await history(rule)).length, 3);
  });

  await t.test("atendimento considera mensagens sem palavra-chave no início e no meio do ciclo", async () => {
    const phone = "12025550204";
    const rule = await keyword("atendimento", "CONVERSATION");
    const a = await native(first, phone, "conversation-first", "atendimento", 6000);
    assert.equal(await process(a), 1);
    await native(second, phone, "conversation-silent-1", "Boa tarde", 4650);
    await native(first, phone, "conversation-silent-2", "Pode continuar", 3500);
    const ongoing = await native(second, phone, "conversation-ongoing", "atendimento", 3000);
    assert.equal(await process(ongoing), 0);

    await native(first, phone, "conversation-silent-new", "Olá de novo", 1500);
    const newConversation = await native(second, phone, "conversation-new", "atendimento", 1490);
    assert.equal(await process(newConversation), 1);
    const repeated = await native(first, phone, "conversation-repeated", "atendimento", 1400);
    assert.equal(await process(repeated), 0);

    assert.ok(await store(first).resetKeyword(rule.id, await crmId(a)));
    assert.equal(await process(repeated, "replay-after-reset"), 0);
    assert.equal(await process(await native(second, phone, "conversation-reset", "atendimento", 1390)), 1);
    assert.equal((await history(rule)).length, 3);
  });

  await t.test("inatividade considera saída real de outra conta e ignora envio pendente", async () => {
    const phone = "12025550205";
    const rule = await keyword("retorno", "INACTIVITY", 60, "ACCOUNT");
    const a = await native(first, phone, "inactive-first", "retorno", 240);
    assert.equal(await process(a), 1);
    await native(second, phone, "inactive-native-send", "Podemos ajudar?", 190, "OUTBOUND");
    const ongoing = await native(first, phone, "inactive-still-active", "retorno", 165);
    assert.equal(await process(ongoing), 0);

    const pending = await messages(second).reserveOutbound({
      remoteJid: phone + "@s.whatsapp.net", phone, requestId: "inactive-pending", messageId: "inactive-unsent",
      content: "Envio em espera",
    });
    await pool.query("UPDATE mek_whatsapp_messages SET created_at=$1,updated_at=$1 WHERE id=$2", [minutesAgo(130), pending.message.id]);
    await native(second, phone, "inactive-silent-new", "Voltei", 95);
    const wrongAccount = await native(second, phone, "inactive-wrong-account", "retorno", 90);
    assert.equal(await process(wrongAccount), 0);
    const newCycle = await native(first, phone, "inactive-new-cycle", "retorno", 85);
    assert.equal(await process(newCycle), 1);

    assert.ok(await store(first).resetKeyword(rule.id, await crmId(a)));
    assert.equal(await process(ongoing, "replay-after-reset"), 0);
    assert.equal(await process(await native(first, phone, "inactive-reset", "retorno", 80)), 1);
    assert.equal((await history(rule)).length, 3);
  });
});
