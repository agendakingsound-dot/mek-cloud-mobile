import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { AccountsStore } from "../accounts-store.js";
import { normalizeERPEvent, normalizeRule, planEvent, renderMessage } from "../automation-model.js";
import { AutomationStore } from "../automation-store.js";
import { evaluateStoredEvent, executeAutomationJob, scheduleRules } from "../automation-worker.js";
import { ensureSchema } from "../db.js";
import { MessageStore } from "../message-store.js";
import { ensureOperationsSchema, OperationsStore } from "../operations-store.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const send = { type: "SEND_WHATSAPP", provider: "BAILEYS", message: "Olá, {{primeiro_nome}}!" };
const reminder = { type: "CREATE_REMINDER", title: "Evento confirmado", when: { mode: "BEFORE_DATE", minutes: 1440 } };
const basic = { name: "Serviço finalizado", trigger: { type: "EVENT", eventType: "SERVICE_COMPLETED" },
  enabled: true, actions: [send], schedule: {} };

test("texto livre e variáveis não dependem do modelo aprovado", () => {
  const rule = normalizeRule(basic);
  assert.equal(rule.actions[0].templateId, null);
  assert.equal(renderMessage(rule.actions[0].message, { customer: { name: "Maria Silva" } }), "Olá, Maria!");
  assert.throws(() => normalizeRule({ ...basic, actions: [{ ...send, message: "{{variavel_invalida}}" }] }), { code: "UNKNOWN_VARIABLE" });
  assert.throws(() => renderMessage("Olá {{nome}}", {}), { code: "MISSING_VARIABLE" });
  assert.throws(() => normalizeRule({ ...basic, actions: [{ ...send, provider: "META" }] }), { code: "INVALID_AUTOMATION" });
});

test("condições combinam filtros e agendam cada ação pela âncora correta", () => {
  const event = normalizeERPEvent({ event_id: "reservation100", event_type: "RESERVATION_CONFIRMED",
    timestamp: "2026-12-01T14:00:00Z", event_date: "2026-12-24T18:00:00Z",
    metadata: { customer: { segment: "CLIENTE", neighborhood: "Centro", event_count: 4 } } });
  const rule = { id: randomUUID(), ...normalizeRule({ ...basic,
    trigger: { type: "EVENT", eventType: "RESERVATION_CONFIRMED" },
    audience: { segment: "CUSTOMER" },
    conditions: { operator: "AND", items: [{ field: "customer.neighborhood", op: "EQ", value: "Centro" },
      { field: "customer.event_count", op: "GTE", value: 2 }] },
    actions: [reminder, { type: "LOG_ACTIVITY", title: "Feedback", when: { minutes: 120 } }],
  }) };
  assert.deepEqual(planEvent(event, [rule]).map(job => job.dueAt.toISOString()),
    ["2026-12-23T18:00:00.000Z", "2026-12-01T16:00:00.000Z"]);
  assert.deepEqual(planEvent({ ...event, metadata: { customer: { segment: "LEAD", neighborhood: "Centro" } } }, [rule]), []);
  assert.deepEqual(planEvent(event, [{ ...rule, enabled: false }]), []);
});

test("eventos e automações mantêm CRM, fila, promoções e agendamentos por conta", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 30000,
}, async t => {
  const schema = "mek_automation_test_" + randomUUID().replaceAll("-", "");
  const options = new URL(databaseUrl);
  options.searchParams.set("options", "-c search_path=" + schema);
  const setup = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: options.href });
  t.after(async () => {
    await pool.end();
    await setup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await setup.end();
  });
  await setup.query(`CREATE SCHEMA "${schema}"`);
  await ensureSchema(pool);
  const other = await new AccountsStore(pool).create({ name: "WA-02", phone: "12025550129" });
  await ensureOperationsSchema(pool);
  const store = new AutomationStore(pool, "primary");
  const otherStore = new AutomationStore(pool, other.id);
  const messages = new MessageStore(pool);
  const operations = new OperationsStore(pool, { crm: messages.identity, automationStore: store });
  const runtime = {
    id: "primary", name: "MEK Comercial", sessionId: "fixture-session", automationStore: store,
    operationsStore: operations, messageStore: messages,
    manager: {
      getPublicStatus: () => ({ connected: true }),
      sendText: async ({ text, remoteJid, messageId }) => {
        sent.push({ text, remoteJid, messageId });
        return { id: messageId, timestamp: new Date().toISOString() };
      },
    },
    meta: { getChannelStatus: () => ({ whatsappBusiness: { status: "SETUP_REQUIRED" } }) },
  };
  const sent = [];
  const phone = "12025550118";
  const known = await messages.recordInbound({ remoteJid: phone + "@s.whatsapp.net", phone,
    whatsappMessageId: "inbound-automation-test", content: "Olá", rawPayload: { sessionId: runtime.sessionId } });

  const first = await store.createRule(normalizeRule(basic));
  const next = await store.createRule(normalizeRule({ ...basic, name: "Atualizar cliente",
    actions: [{ type: "UPDATE_CRM", notes: "Serviço entregue a {{nome}}", status: "CLIENTE" },
      { type: "LOG_ACTIVITY", title: "Pedir avaliação", when: { minutes: 120 } }] }));
  const copy = await store.duplicateRule(first.id);
  assert.equal(copy.enabled, false);
  assert.equal((await store.listRules()).length, 3);
  assert.equal((await store.updateRule(copy.id, { name: "Modelo alternativo" })).name, "Modelo alternativo");
  assert.ok(await store.deleteRule(copy.id));
  assert.equal(await store.getRule(copy.id), null);
  assert.equal(await otherStore.getRule(first.id), null);

  const event = normalizeERPEvent({ event_id: "service-1", event_type: "SERVICE_COMPLETED",
    customer_id: "erp-18", timestamp: new Date().toISOString(),
    metadata: { service: { status: "FINALIZADO" }, customer: { name: "Maria Silva", phone: "+" + phone, segment: "CLIENTE" } },
  });
  assert.equal((await store.ingestEvent(event)).duplicate, false);
  assert.equal((await store.ingestEvent(event)).duplicate, true);
  assert.equal((await store.ingestEvent({ ...event, serviceId: "mutation" })).conflict, true);
  assert.equal((await otherStore.ingestEvent(event)).duplicate, false);
  assert.equal((await otherStore.processEvents(evaluateStoredEvent)).queued, 0);
  assert.equal((await store.processEvents(evaluateStoredEvent)).queued, 3);
  assert.equal((await store.processEvents(evaluateStoredEvent)).queued, 0);

  await store.setPaused(true);
  assert.equal(await store.claimJob(), null);
  await store.setPaused(false);
  await executeAutomationJob(runtime, await store.claimJob());
  await executeAutomationJob(runtime, await store.claimJob());
  assert.deepEqual(sent.map(item => item.text), ["Olá, Maria!"]);
  const { rows: [crm] } = await pool.query("SELECT crm_status,notes FROM mek_customers WHERE id=$1 AND account_id='primary'", [known.customer_id]);
  assert.deepEqual(crm, { crm_status: "CLIENTE", notes: "Serviço entregue a Maria Silva" });
  assert.equal(await store.claimJob(), null);
  const restarted = new AutomationStore(pool, "primary");
  const { jobs } = await restarted.listHistory({ ruleId: next.id });
  assert.ok(jobs.some(job => job.status === "PENDING" && job.payload.action.title === "Pedir avaliação"));
  assert.equal((await otherStore.listHistory()).jobs.length, 0);

  const anniversaryDate = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  const snapshot = normalizeERPEvent({ event_id: "birthday-customer-snapshot", event_type: "CUSTOMER_SNAPSHOT",
    customer_id: "erp-18", timestamp: new Date().toISOString(),
    metadata: { customer: { birth_date: "1990-" + anniversaryDate.slice(5), phone: "+" + phone } },
  });
  await store.ingestEvent(snapshot);
  for (const name of ["Aniversário principal", "Aniversário alternativo"]) {
    await store.createRule(normalizeRule({ ...basic, name, audience: { segment: "BIRTHDAY" },
      trigger: { type: "BIRTHDAY" } }));
  }
  await scheduleRules(store);
  await scheduleRules(new AutomationStore(pool, "primary"));
  const { rows: [{ total }] } = await pool.query("SELECT count(*)::int total FROM mek_automation_jobs WHERE dedupe_key LIKE 'birthday:%'");
  assert.equal(total, 1);

  const promoRule = await store.createRule(normalizeRule({ ...basic, name: "Oferta vencida", priority: 100,
    promotion: { name: "Outono", discountType: "PERCENT", amount: 15, validFrom: "2000-01-01", validTo: "2000-01-02" } }));
  await store.ingestEvent({ ...event, id: "service-2" });
  await store.processEvents(evaluateStoredEvent);
  const promo = await store.claimJob();
  assert.equal(promo.ruleId, promoRule.id);
  await executeAutomationJob(runtime, promo);
  assert.equal((await store.getJob(promo.id)).error, "PROMOTION_INACTIVE");
  assert.equal(sent.length, 1);

  const inactive = await store.createRule(normalizeRule({ ...basic, enabled: false }));
  assert.equal((await store.listHistory({ ruleId: inactive.id })).jobs.length, 0);

  const confirmed = await store.createRule(normalizeRule({ ...basic, name: "Lembrete de reserva",
    trigger: { type: "EVENT", eventType: "RESERVATION_CONFIRMED" }, actions: [reminder] }));
  const date = offset => new Date(Date.now() + offset * 86400000).toISOString();
  const original = { ...event, id: "reservation-confirm-test", type: "RESERVATION_CONFIRMED",
    reservationId: "fixture-r1", eventDate: date(10), timestamp: date(-1) };
  await store.ingestEvent(original);
  await store.ingestEvent({ ...original, id: "reservation-update-test", type: "RESERVATION_UPDATED",
    eventDate: date(11), timestamp: date(0) });
  await store.processEvents(evaluateStoredEvent);
  const { jobs: scheduled } = await store.listHistory({ ruleId: confirmed.id });
  assert.deepEqual(scheduled.map(job => job.eventId), ["reservation-update-test", "reservation-confirm-test"]);
  assert.ok(scheduled[0].dueAt > scheduled[1].dueAt);
});
