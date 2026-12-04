import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { AccountsStore } from "../accounts-store.js";
import { ensureSchema } from "../db.js";
import { MessageStore } from "../message-store.js";
import { ensureOperationsSchema, OperationsStore } from "../operations-store.js";

const { Pool } = pg;
const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const fixturePhone = number => `120255501${String(number).padStart(2, "0")}`;

function contact(number, stage = "NEW", marketingOptIn = false) {
  return {
    phone: fixturePhone(number),
    name: `Contato ${number}`,
    stage,
    marketingOptIn,
    consentSource: marketingOptIn ? "Formulário de teste" : null,
  };
}

test("a operação usa dados reais e protege a fila de disparos no PostgreSQL", {
  skip: databaseUrl ? false : "MEK_TEST_DATABASE_URL não definida",
  timeout: 40000,
}, async t => {
  const schema = `mek_ops_test_${randomUUID().replaceAll("-", "")}`;
  const isolatedUrl = new URL(databaseUrl);
  isolatedUrl.searchParams.set("options", `-c search_path=${schema}`);
  const setup = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  const pool = new Pool({ connectionString: isolatedUrl.href, connectionTimeoutMillis: 5000 });
  let schemaCreated = false;

  t.after(async () => {
    try {
      await pool.end();
    } finally {
      try {
        if (schemaCreated) await setup.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await setup.end();
      }
    }
  });

  await setup.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  const { rows: [activeSchema] } = await pool.query("SELECT current_schema() AS name");
  assert.equal(activeSchema.name, schema);
  await ensureSchema(pool);
  await ensureOperationsSchema(pool);
  await ensureOperationsSchema(pool);
  const store = new OperationsStore(pool);

  async function readyWorker() {
    await pool.query("UPDATE mek_ops_worker SET next_send_at = now() - interval '1 second' WHERE id=1");
  }

  await t.test("indicadores contam atividade local sem inflar os dados com importações", async () => {
    const inbound = contact(10);
    await store.recordInboundLead({ phone: inbound.phone, name: inbound.name, occurredAt: new Date(), messageId: "metric-inbound" });
    await store.saveLead({ ...inbound, stage: "QUOTE" });
    await store.saveLead({ ...inbound, stage: "BOOKED" });
    await store.importLeads([contact(11, "COMPLETED")]);
    await pool.query(`
      INSERT INTO mek_whatsapp_messages (direction,remote_jid,phone,created_at)
      VALUES ('INBOUND',$1,$2,now()),('OUTBOUND',$1,$2,now()),
             ('INBOUND','status@broadcast',NULL,now()),
             ('INBOUND','expired@g.us',NULL,
              ((now() AT TIME ZONE 'America/Sao_Paulo')::date::timestamp AT TIME ZONE 'America/Sao_Paulo') - interval '1 second')`,
      [`${inbound.phone}@s.whatsapp.net`, inbound.phone]);

    assert.deepEqual(await store.getSummary(), { conversationsToday: 1, leadsToday: 1, quotesToday: 1, bookingsToday: 1 });
    assert.ok((await store.listRules()).every(rule => rule.enabled === false));
    assert.deepEqual((await store.listLeads({ search: inbound.phone })).leads.map(lead => lead.stage), ["BOOKED"]);
  });

  let campaign;
  await t.test("campanha valida a contagem e retoma o público aprovado uma única vez", async () => {
    const empty = await store.createCampaign({
      name: "Sem público", audience: "OPTED_IN", templateName: "agenda_setembro", language: "pt_BR",
    });
    await assert.rejects(store.startCampaign(empty.id, 1), { code: "EMPTY_AUDIENCE" });
    assert.equal((await store.getCampaign(empty.id)).status, "DRAFT");
    assert.deepEqual((await store.listCampaignJobs(empty.id)).jobs, []);

    await store.saveLead(contact(20, "COMPLETED", true));
    await store.saveLead(contact(21, "COMPLETED", true));
    await store.saveLead(contact(22, "NEW", true));
    await store.saveLead(contact(23, "COMPLETED"));
    assert.equal(await store.countAudience("PAST_CUSTOMERS"), 2);
    assert.equal(await store.countAudience("OPTED_IN"), 3);

    campaign = await store.createCampaign({
      name: "Agenda de teste", audience: "PAST_CUSTOMERS", templateName: "agenda_setembro", language: "pt_BR",
    });
    assert.equal(campaign.status, "DRAFT");
    await assert.rejects(store.startCampaign(campaign.id, 3), { code: "AUDIENCE_CHANGED" });
    assert.equal((await store.getCampaign(campaign.id)).status, "DRAFT");
    assert.deepEqual((await store.listCampaignJobs(campaign.id)).jobs, []);

    assert.equal((await store.startCampaign(campaign.id, 2)).status, "RUNNING");
    assert.equal((await store.pauseCampaign(campaign.id)).status, "PAUSED");
    await readyWorker();
    assert.equal(await store.claimJob(), null);
    await store.saveLead(contact(24, "COMPLETED", true));
    assert.equal((await store.startCampaign(campaign.id, 3)).status, "RUNNING");

    const page = await store.listCampaignJobs(campaign.id, { limit: 1 });
    const second = await store.listCampaignJobs(campaign.id, { limit: 1, before: page.nextBefore });
    assert.deepEqual([page.jobs[0].phone, second.jobs[0].phone].sort(), [fixturePhone(20), fixturePhone(21)]);
    assert.equal(second.nextBefore, null);
    assert.equal((await store.getCampaign(campaign.id)).counts.PENDING, 2);
  });

  await t.test("pausa após aquisição devolve a mensagem à fila sem contar uma tentativa", async () => {
    await readyWorker();
    const job = await store.claimJob();
    assert.equal(job.campaignId, campaign.id);
    assert.equal(job.attempts, 1);

    await store.pauseCampaign(campaign.id);
    assert.equal(await store.canSendJob(job), false);
    await store.deferOrSkipJob(job.id);
    const deferred = (await store.listCampaignJobs(campaign.id)).jobs.find(row => row.id === job.id);
    assert.equal(deferred.status, "PENDING");
    assert.equal(deferred.attempts, 0);
    await readyWorker();
    assert.equal(await store.claimJob(), null);
    await store.startCampaign(campaign.id);
  });

  await t.test("o mesmo destinatário é adquirido por um worker e reconhece recibos adiantados", async () => {
    await readyWorker();
    const claims = await Promise.all([store.claimJob(), store.claimJob()]);
    const [job] = claims.filter(Boolean);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(job.attempts, 1);
    assert.equal(job.campaignId, campaign.id);
    assert.equal(await store.canSendJob(job), true);

    const reference = `mek-ops-${job.id}`;
    await store.recordReceipt({ messageId: "wamid.receipt-early", status: "READ", reference });
    await store.settleJob(job.id, { status: "SUBMITTED", messageId: "wamid.receipt-early" });
    await store.recordReceipt({ messageId: "wamid.receipt-early", status: "SENT", reference });
    await store.recordReceipt({ messageId: "wamid.receipt-early", status: "FAILED", reference });
    const delivered = (await store.listCampaignJobs(campaign.id)).jobs.find(row => row.id === job.id);
    assert.equal(delivered.status, "READ");
    assert.equal(delivered.messageId, "wamid.receipt-early");

    const { rows: [history] } = await pool.query(`
      SELECT phone, direction, message_type, content, status, raw_payload, sent_at, delivered_at, read_at, crm_conversation_id
      FROM mek_whatsapp_messages WHERE whatsapp_message_id=$1`, ["wamid.receipt-early"]);
    assert.equal(history.phone, job.phone);
    assert.equal(history.crm_conversation_id, "phone:" + job.phone);
    assert.equal(history.direction, "OUTBOUND");
    assert.equal(history.message_type, "TEMPLATE");
    assert.equal(history.content, "Modelo: agenda_setembro");
    assert.equal(history.status, "READ");
    assert.deepEqual(history.raw_payload, {
      channel: "WHATSAPP_BUSINESS", templateName: "agenda_setembro", jobId: job.id,
    });
    assert.ok(history.sent_at && history.delivered_at && history.read_at);

    const waiting = (await store.listCampaignJobs(campaign.id)).jobs.find(row => row.id !== job.id);
    await store.recordInboundLead({
      phone: waiting.phone, occurredAt: new Date(), messageId: "fixture-opt-out", optOut: true,
    });
    await readyWorker();
    assert.equal(await store.claimJob(), null);
    const done = await store.getCampaign(campaign.id);
    assert.equal(done.status, "COMPLETED");
    assert.equal(done.counts.READ, 1);
    assert.equal(done.counts.SKIPPED, 1);
  });

  await t.test("regra de saudação gera uma tentativa em 24 horas e não repete resultado incerto", async () => {
    await store.saveRule("WELCOME", {
      enabled: true, templateName: "saudacao_utilitaria", language: "pt_BR", delayMinutes: 0,
    });
    const phone = fixturePhone(30);
    const occurredAt = new Date();
    await Promise.all([
      store.recordInboundLead({ phone, name: "Pessoa de teste", occurredAt, messageId: "fixture-welcome-1" }),
      store.recordInboundLead({ phone, name: "Pessoa de teste", occurredAt, messageId: "fixture-welcome-2" }),
    ]);

    await readyWorker();
    const job = await store.claimJob();
    assert.equal(job.ruleKind, "WELCOME");
    assert.equal(job.phone, phone);
    assert.equal(await store.canSendJob(job), true);
    await pool.query("UPDATE mek_ops_jobs SET updated_at=now()-interval '6 minutes' WHERE id=$1", [job.id]);
    await readyWorker();
    assert.equal(await store.claimJob(), null);
    const { rows: [uncertain] } = await pool.query("SELECT status,attempts FROM mek_ops_jobs WHERE id=$1", [job.id]);
    assert.deepEqual(uncertain, { status: "UNCERTAIN", attempts: 1 });

    await store.recordReceipt({ messageId: "wamid.late", status: "DELIVERED", reference: `mek-ops-${job.id}` });
    const { rows: [confirmed] } = await pool.query("SELECT status,attempts FROM mek_ops_jobs WHERE id=$1", [job.id]);
    assert.deepEqual(confirmed, { status: "DELIVERED", attempts: 1 });
  });

  await t.test("mudança de etapa invalida follow-up agendado e importação não envia", async () => {
    await store.saveRule("FOLLOW_UP", {
      enabled: true, templateName: "retorno_orcamento", language: "pt_BR", delayMinutes: 0,
    });
    await store.saveRule("AFTER_SALES", {
      enabled: true, templateName: "pos_venda", language: "pt_BR", delayMinutes: 0,
    });
    const fresh = contact(40, "NEW", true);
    await store.saveLead(fresh);
    await store.saveLead({ ...fresh, stage: "QUOTE" });
    await store.saveLead({ ...fresh, stage: "BOOKED" });
    await store.saveLead({ ...fresh, stage: "QUOTE" });
    await store.importLeads([contact(41, "COMPLETED", true), contact(40, "COMPLETED")]);

    const [imported] = (await store.listLeads({ search: fresh.phone })).leads;
    assert.equal(imported.stage, "QUOTE");
    assert.equal(imported.marketingOptIn, true);
    assert.equal(imported.consentSource, fresh.consentSource);

    await readyWorker();
    const current = await store.claimJob();
    assert.equal(current.phone, fresh.phone);
    assert.equal(current.ruleKind, "FOLLOW_UP");
    await store.settleJob(current.id, { status: "SUBMITTED", messageId: "wamid.follow-up" });
    const { rows: [history] } = await pool.query(
      "SELECT status,sent_at,delivered_at FROM mek_whatsapp_messages WHERE whatsapp_message_id=$1", ["wamid.follow-up"],
    );
    assert.equal(history.status, "SUBMITTED");
    assert.ok(history.sent_at);
    assert.equal(history.delivered_at, null);
    await readyWorker();
    assert.equal(await store.claimJob(), null);

    const { rows } = await pool.query(
      "SELECT rule_kind,status FROM mek_ops_jobs WHERE phone IN ($1,$2) ORDER BY id", [fresh.phone, fixturePhone(41)],
    );
    assert.deepEqual(rows, [
      { rule_kind: "FOLLOW_UP", status: "SKIPPED" },
      { rule_kind: "FOLLOW_UP", status: "SUBMITTED" },
    ]);
  });

  await t.test("leads, regras, filas e recibos não cruzam contas", async () => {
    const account = await new AccountsStore(pool).create({ name: "Operação teste", phone: fixturePhone(99) });
    const messageStore = new MessageStore(pool, { accountId: account.id });
    const secondary = new OperationsStore(pool, { accountId: account.id, crm: messageStore.identity });
    await secondary.initialize();

    const shared = contact(90, "COMPLETED", true);
    await store.saveLead({ ...shared, name: "Contato comercial", stage: "NEW", marketingOptIn: false, consentSource: null });
    await secondary.saveLead({ ...shared, name: "Contato operacional" });
    assert.equal((await store.listLeads({ search: shared.phone })).leads[0].name, "Contato comercial");
    assert.equal((await secondary.listLeads({ search: shared.phone })).leads[0].name, "Contato operacional");
    assert.equal(await secondary.countAudience("PAST_CUSTOMERS"), 1);
    const { rows: customers } = await pool.query("SELECT name FROM mek_customers WHERE account_id=$1", [account.id]);
    assert.deepEqual(customers, [{ name: "Contato operacional" }]);

    assert.ok((await secondary.listRules()).every(rule => !rule.enabled));
    await secondary.saveRule("WELCOME", { enabled: true, templateName: "secundaria", language: "pt_BR", delayMinutes: 0 });
    assert.notEqual((await store.listRules()).find(rule => rule.kind === "WELCOME").templateName, "secundaria");

    const isolated = await secondary.createCampaign({
      name: "Agenda operacional", audience: "PAST_CUSTOMERS", templateName: "agenda_setembro", language: "pt_BR",
    });
    assert.equal(await store.getCampaign(isolated.id), null);
    await assert.rejects(store.startCampaign(isolated.id, 1), { code: "CAMPAIGN_NOT_FOUND" });
    assert.equal(await store.pauseCampaign(isolated.id), null);
    await secondary.startCampaign(isolated.id, 1);
    assert.deepEqual((await store.listCampaignJobs(isolated.id)).jobs, []);
    const job = await secondary.claimJob();
    assert.equal(job.phone, shared.phone);
    assert.equal(await store.canSendJob(job), false);
    await store.recordReceipt({ messageId: "with-reference", status: "READ", reference: `mek-ops-${job.id}` });
    assert.equal((await secondary.listCampaignJobs(isolated.id)).jobs[0].status, "SENDING");
    await secondary.settleJob(job.id, { status: "SUBMITTED", messageId: "wamid.receipt-early" });
    await secondary.recordReceipt({ messageId: "wamid.receipt-early", status: "DELIVERED" });
    const { rows: history } = await pool.query(
      "SELECT account_id,status,chat_id FROM mek_whatsapp_messages WHERE whatsapp_message_id=$1", ["wamid.receipt-early"],
    );
    assert.equal(history.find(row => row.account_id === "primary").status, "READ");
    const projected = history.find(row => row.account_id === account.id);
    assert.equal(projected.status, "DELIVERED");
    assert.ok(projected.chat_id);
    assert.equal((await secondary.getSummary()).conversationsToday, 1);
  });
});
