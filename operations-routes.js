import express from "express";
import { AccountError, PRIMARY_ACCOUNT_ID } from "./accounts-store.js";
import { AUDIENCES, OperationsError, RULES, STAGES } from "./operations-store.js";
import { normalizePairingPhone } from "./whatsapp.js";
import { buildWhatsAppTemplateComponents } from "./meta-channels.js";
import { BulkCampaigns, bulkConfig, bulkSenders } from "./bulk-campaigns.js";
import { bulkAudienceChoices } from "./bulk-audience.js";

const TEMPLATE = /^[a-z0-9_]{1,128}$/;
const LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MARKETING = "MARKETING";
const UTILITY = "UTILITY";

function fail(code, message, status = 400) {
  throw new OperationsError(code, message, status);
}

function field(value, limit, label, required = false) {
  if (typeof value === "string" && value.trim().length <= limit && (!required || value.trim())) {
    return value.trim();
  }
  return fail("INVALID_FIELD", `Informe ${label} com até ${limit} caracteres.`);
}

function phone(value) {
  if (typeof value === "string") {
    try { return normalizePairingPhone(value); } catch {}
  }
  return fail("INVALID_PHONE_NUMBER", "Informe um número com DDD ou inclua o DDI com +.");
}

function leadOptions(data) {
  const { stage, marketingOptIn, consentSource } = data;
  if (!STAGES.includes(stage)) fail("INVALID_STAGE", "Selecione uma etapa válida para o contato.");
  if (typeof marketingOptIn !== "boolean") fail("INVALID_CONSENT", "Informe se há autorização para campanhas.");
  return {
    stage, marketingOptIn,
    consentSource: marketingOptIn ? field(consentSource, 160, "a origem da autorização", true) : null,
  };
}

function template(data, required) {
  const templateName = typeof data.templateName === "string" ? data.templateName.trim() : "";
  if ((templateName || required) && !TEMPLATE.test(templateName)) {
    fail("INVALID_TEMPLATE", "Informe o nome do modelo do WhatsApp usando letras minúsculas, números ou sublinhado.");
  }
  const language = data.language ?? "pt_BR";
  if (typeof language !== "string" || !LANGUAGE.test(language)) {
    fail("INVALID_LANGUAGE", "Informe o código do idioma, como pt_BR.");
  }
  return { templateName, language };
}

function page(query, cursor, fallback) {
  const before = query.before ?? null;
  const limit = query.limit === undefined ? fallback : Number(query.limit);
  if ((before !== null && (typeof before !== "string" || !cursor.test(before))) ||
      (query.limit !== undefined && typeof query.limit !== "string") ||
      !Number.isInteger(limit) || limit < 1 || limit > 100) {
    fail("INVALID_PAGE", "A consulta de paginação é inválida.");
  }
  return { before, limit };
}

async function checkTemplate(meta, model, category, dryRun) {
  if (dryRun) fail("MEK_DRY_RUN_BLOCKED", "Envios bloqueados neste ambiente de teste.", 409);
  if (meta.getChannelStatus().whatsappBusiness.status !== "CONFIGURED") {
    fail("WHATSAPP_BUSINESS_SETUP_REQUIRED", "Configure o WhatsApp Business Platform para ativar os envios.", 409);
  }
  let item;
  try {
    item = await meta.approvedTemplate(model);
  } catch (error) {
    if (error.code === "META_TEMPLATE_NOT_APPROVED" || error.code === "META_TEMPLATE_UNSUPPORTED") {
      fail(error.code, "Use um modelo aprovado no idioma selecionado e compatível com envio sem campos variáveis.", 409);
    }
    console.error("[OPERATIONS][META_TEMPLATE]", error.code || error.name);
    fail("META_UNAVAILABLE", "A configuração do modelo não pôde ser confirmada na Meta.", 503);
  }
  if (!item || item.category !== category) {
    fail("META_TEMPLATE_CATEGORY", category === MARKETING
      ? "Selecione um modelo aprovado da categoria Marketing."
      : "Selecione um modelo aprovado da categoria Utilidade.", 409);
  }
}

async function bulkTemplate(job, senders, { preview = false, cache } = {}) {
  if (!senders.length) fail("WHATSAPP_BUSINESS_SETUP_REQUIRED", "Selecione uma conta com WhatsApp Business Platform configurado.", 409);
  let latest;
  for (const sender of senders) {
    try {
      const key = `bulk:${sender.id}:${job.templateName}:${job.language}`;
      let entry = cache?.get(key);
      if (!entry || entry.until <= Date.now()) {
        entry = { item: await sender.meta.approvedTemplate(job, { bulk: true }), until: Date.now()+60000 };
        if (cache?.size >= 100) cache.clear();
        cache?.set(key,entry);
      }
      const template = entry.item;
      if (template.category !== MARKETING) fail("META_TEMPLATE_CATEGORY", "Use um modelo Marketing aprovado.", 409);
      const values = preview ? job.bulk.variables.map(() => "Prévia") : job.bulkPayload.values;
      const media = preview ? job.bulk.media : job.bulkPayload.media;
      const components = buildWhatsAppTemplateComponents({ template, values, media });
      return { sender, components };
    } catch (error) { latest = error; }
  }
  throw latest;
}

export function operationsRouter({ requireAdmin, store, ready, whatsappStatus, meta, dryRun, resolveAccount, listAccounts = () => [] }) {
  const router = express.Router();
  router.use(["/operations", "/leads", "/campaigns", "/automations"], requireAdmin, async (req, res, next) => {
    if (!ready()) return res.status(503).json({
      error: "OPERATIONS_NOT_READY", message: "O banco da operação está indisponível.",
    });
    const account = resolveAccount ? await resolveAccount(req) : {
      id: PRIMARY_ACCOUNT_ID, operationsStore: store, whatsappStatus, meta,
    };
    if (!account?.operationsStore) fail("ACCOUNT_NOT_FOUND", "Conta não encontrada.", 404);
    req.operationsAccount = account;
    next();
  });

  router.get("/operations", async (req, res) => {
    const { id, operationsStore: store, whatsappStatus, meta,
      metaEnv = id === PRIMARY_ACCOUNT_ID ? process.env : {} } = req.operationsAccount;
    const [metrics, rules, channelActivity] = await Promise.all([
      store.getSummary(), store.listRules(),
      store.getChannelActivity(metaEnv.META_WHATSAPP_PHONE_NUMBER_ID, metaEnv.META_PAGE_ID),
    ]);
    const channels = { whatsapp: whatsappStatus(), ...meta.getChannelStatus() };
    for (const key of ["whatsappBusiness", "messenger", "facebook"]) {
      const lastEventAt = channelActivity[key === "facebook" ? "messenger" : key];
      if (channels[key].status === "CONFIGURED" && lastEventAt) channels[key] = { status: "ACTIVE", lastEventAt };
    }
    res.json({ accountId: id, metrics, channels, rules, dryRun });
  });

  router.get("/leads", async (req, res) => {
    const search = field(req.query.search ?? "", 100, "um termo de busca");
    res.json(await req.operationsAccount.operationsStore.listLeads({ ...page(req.query, /^[1-9]\d{9,14}$/, 50), search }));
  });

  router.post("/leads", async (req, res) => {
    const data = req.body ?? {};
    const lead = await req.operationsAccount.operationsStore.saveLead({
      ...leadOptions(data), phone: phone(data.phone), name: field(data.name ?? "", 120, "o nome"),
    });
    res.json({ lead });
  });

  router.post("/leads/import", async (req, res) => {
    const data = req.body ?? {};
    const options = leadOptions(data);
    if (!Array.isArray(data.contacts) || !data.contacts.length || data.contacts.length > 1000) {
      fail("INVALID_IMPORT", "Informe de 1 a 1.000 contatos por importação.");
    }
    const unique = new Map();
    for (const input of data.contacts) {
      const normalized = phone(input?.phone);
      const name = field(input?.name ?? "", 120, "o nome");
      unique.set(normalized, { ...options, phone: normalized, name });
    }
    const contacts = [...unique.values()].sort((a, b) => a.phone.localeCompare(b.phone));
    res.status(201).json({ imported: await req.operationsAccount.operationsStore.importLeads(contacts) });
  });

  router.get("/campaigns", async (req, res) => {
    res.json({ campaigns: await req.operationsAccount.operationsStore.listCampaigns() });
  });

  router.get("/campaigns/bulk-options", async (req, res) => {
    const account = req.operationsAccount;
    const accounts = [...new Map([account,...listAccounts()].map(item => [item.id,item])).values()]
      .filter(item => !item.retiring).map(item => ({ id:item.id, name:item.name || item.id,
        configured: bulkSenders(item, [], item.id).length > 0 }));
    res.json({ accounts, ...(await bulkAudienceChoices(account.operationsStore.pool, account.id)) });
  });

  router.post("/campaigns", async (req, res) => {
    const data = req.body ?? {};
    if (!AUDIENCES.includes(data.audience)) fail("INVALID_AUDIENCE", "Selecione um público válido.");
    const campaign = await req.operationsAccount.operationsStore.createCampaign({
      ...template(data, true), name: field(data.name, 100, "o nome da campanha", true), audience: data.audience,
      bulk: data.mode === "BULK" ? bulkConfig(data) : null,
    });
    res.status(201).json({ campaign });
  });

  router.param("id", (req, _res, next, id) => {
    if (!UUID.test(id)) return next(new OperationsError("CAMPAIGN_NOT_FOUND", "Campanha não encontrada.", 404));
    next();
  });

  async function findCampaign(store, id) {
    const campaign = await store.getCampaign(id);
    if (!campaign) fail("CAMPAIGN_NOT_FOUND", "Campanha não encontrada.", 404);
    return campaign;
  }

  router.get("/campaigns/:id", async (req, res) => {
    const { operationsStore: store } = req.operationsAccount;
    const options = page(req.query, /^[1-9]\d{0,17}$/, 40);
    const campaign = await findCampaign(store, req.params.id);
    const [audience, queue] = await Promise.all([
      campaign.status !== "DRAFT" ? null : campaign.bulk
        ? new BulkCampaigns(store).preview(campaign) : store.countAudience(campaign.audience),
      store.listCampaignJobs(campaign.id, options),
    ]);
    res.json({ campaign, eligibleContacts: campaign.bulk ? audience?.eligible ?? null : audience,
      ...(campaign.bulk && { preview: audience }), ...queue });
  });

  async function verifyBulk(req, campaign) {
    if (!campaign.bulk) fail("CAMPAIGN_NOT_FOUND", "Campanha em massa não encontrada.", 404);
    if (dryRun) fail("MEK_DRY_RUN_BLOCKED", "Envios bloqueados neste ambiente de teste.", 409);
    try {
      return await bulkTemplate(campaign, bulkSenders(req.operationsAccount,listAccounts(),campaign.bulk.senderAccountId), { preview: true });
    } catch (error) {
      if (error instanceof OperationsError) throw error;
      fail(error.code || "META_UNAVAILABLE", "Confira se o modelo Marketing está aprovado e se os parâmetros e a mídia são compatíveis.", 409);
    }
  }

  router.post("/campaigns/:id/start", async (req, res) => {
    const { operationsStore: store, meta } = req.operationsAccount;
    const campaign = await findCampaign(store, req.params.id);
    if (campaign.status === "RUNNING") return res.json({ campaign });
    if (campaign.status === "COMPLETED") fail("CAMPAIGN_COMPLETED", "Esta fila já foi concluída.", 409);
    if (campaign.bulk) {
      const { previewDigest, scheduledAt = null } = req.body ?? {};
      if (campaign.status === "DRAFT" && (typeof previewDigest !== "string" || !/^[a-f0-9]{64}$/.test(previewDigest))) {
        fail("AUDIENCE_CONFIRMATION_REQUIRED", "Atualize e confirme a prévia antes de iniciar.");
      }
      const due = typeof scheduledAt === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(scheduledAt) ? Date.parse(scheduledAt) : NaN;
      if (scheduledAt !== null && (!Number.isFinite(due) || due <= Date.now())) {
        fail("INVALID_SCHEDULE", "Informe data e hora futuras para o envio.");
      }
      await verifyBulk(req,campaign);
      return res.json({ campaign: await new BulkCampaigns(store).start(campaign.id, previewDigest, scheduledAt) });
    }
    const expected = req.body?.expectedAudienceCount;
    if (campaign.status === "DRAFT" && (!Number.isSafeInteger(expected) || expected < 1)) {
      fail("AUDIENCE_CONFIRMATION_REQUIRED", "Confirme a quantidade de contatos antes de iniciar.");
    }
    await checkTemplate(meta, campaign, MARKETING, dryRun);
    res.json({ campaign: await store.startCampaign(campaign.id, expected) });
  });

  router.post("/campaigns/:id/pause", async (req, res) => {
    const campaign = await req.operationsAccount.operationsStore.pauseCampaign(req.params.id);
    if (!campaign) fail("CAMPAIGN_NOT_FOUND", "Campanha não encontrada.", 404);
    res.json({ campaign });
  });

  router.post("/campaigns/:id/test", async (req, res) => {
    const { operationsStore: store } = req.operationsAccount;
    const campaign = await findCampaign(store,req.params.id);
    await verifyBulk(req,campaign);
    const job = await new BulkCampaigns(store).test(campaign.id,phone(req.body?.phone));
    res.status(202).json({ job });
  });

  router.post("/campaigns/:id/cancel", async (req, res) => {
    res.json({ campaign: await new BulkCampaigns(req.operationsAccount.operationsStore).cancel(req.params.id) });
  });

  router.post("/campaigns/:id/retry", async (req, res) => {
    const { operationsStore: store } = req.operationsAccount;
    const campaign = await findCampaign(store,req.params.id);
    await verifyBulk(req,campaign);
    res.json(await new BulkCampaigns(store).retry(campaign.id));
  });

  router.put("/automations/:kind", async (req, res) => {
    const { operationsStore: store, meta } = req.operationsAccount;
    const { kind } = req.params;
    if (!RULES.includes(kind)) fail("RULE_NOT_FOUND", "Automação não encontrada.", 404);
    const data = req.body ?? {};
    const { enabled, delayMinutes } = data;
    const max = kind === "WELCOME" ? 1439 : 365 * 24 * 60;
    if (typeof enabled !== "boolean" || !Number.isInteger(delayMinutes) || delayMinutes < 0 || delayMinutes > max) {
      fail("INVALID_RULE", `Informe um prazo entre 0 e ${max} minutos.`);
    }
    const model = template(data, enabled);
    if (enabled) await checkTemplate(meta, model, kind === "REMARKETING" ? MARKETING : UTILITY, dryRun);
    res.json({ rule: await store.saveRule(kind, { ...model, enabled, delayMinutes }) });
  });

  router.use((error, _req, res, _next) => {
    if (error instanceof OperationsError || error instanceof AccountError || (error.status === 400 && /^INVALID_BULK_/.test(error.code))) {
      return res.status(error.status).json({ error: error.code, message: error.message });
    }
    console.error("[OPERATIONS][API]", error.code || error.name);
    res.status(503).json({ error: "OPERATIONS_UNAVAILABLE", message: "Não foi possível concluir a operação." });
  });
  return router;
}

export function startOperationsWorker({ store, ready, meta, dryRun, listAccounts }) {
  const own = { id:store.accountId,meta,operationsStore:store };
  const ownConfigured = () => meta.getChannelStatus().whatsappBusiness.status === "CONFIGURED";
  if (dryRun || (!listAccounts && !ownConfigured())) return;
  let running = false;
  const approved = new Map();
  return setInterval(async () => {
    if (!ready() || running) return;
    running = true;
    let job;
    let sending = false;
    try {
      const senders = bulkSenders(own,listAccounts?.() || []);
      if (!ownConfigured() && !senders.length) return;
      job = await store.claimJob({ bulkOnly: !ownConfigured() });
      if (!job) return;
      if (job.bulkPayload) {
        const eligible = senders.filter(sender => job.bulkPayload.senderAccountId === "AUTO" || sender.id === job.bulkPayload.senderAccountId);
        if (!eligible.length) {
          await store.settleJob(job.id,{ status:"PENDING",retryAfterSeconds:60,refundAttempt:true,error:"Conta de envio indisponível." });
          return;
        }
        const { sender, components } = await bulkTemplate(job,eligible,{cache:approved});
        const assignment = await store.assignBulkSender(job,sender.id);
        if (assignment !== "READY") {
          if (assignment === "INELIGIBLE") await store.deferOrSkipJob(job.id);
          else await store.settleJob(job.id,{ status:"PENDING",retryAfterSeconds:3,refundAttempt:true });
          return;
        }
        sending = true;
        const { messageId } = await sender.meta.sendWhatsAppTemplate({ ...job, components, reference: `mek-ops-${job.id}` });
        await store.settleJob(job.id,{ status:"SUBMITTED",messageId,historyStore:sender.operationsStore });
        return;
      }
      const key = `${job.templateName}:${job.language}`;
      let cached = approved.get(key);
      if (!cached || cached.until <= Date.now()) {
        if (approved.size >= 100) approved.clear();
        cached = { item: await meta.approvedTemplate(job), until: Date.now() + 60_000 };
        approved.set(key, cached);
      }
      const category = job.campaignId || job.ruleKind === "REMARKETING" ? MARKETING : UTILITY;
      if (cached.item?.category !== category) {
        await store.settleJob(job.id, { status: "FAILED", error: "Categoria do modelo incompatível com este envio." });
        return;
      }
      if (!await store.canSendJob(job)) {
        await store.deferOrSkipJob(job.id);
        return;
      }
      sending = true;
      const { messageId } = await meta.sendWhatsAppTemplate({ ...job, reference: `mek-ops-${job.id}` });
      await store.settleJob(job.id, { status: "SUBMITTED", messageId });
    } catch (error) {
      console.error("[OPERATIONS][QUEUE]", error.code || error.name);
      if (!job) return;
      try {
        const retry = error.retryable && job.attempts < 4 && (!sending || !error.uncertain);
        const delay = Math.min(3600, Math.max(error.retryAfterSeconds || 0, 15 * 2 ** job.attempts));
        await store.settleJob(job.id, retry
          ? { status: "PENDING", retryAfterSeconds: delay, error: "Meta temporariamente indisponível." }
          : sending && error.uncertain !== false
            ? { status: "UNCERTAIN", error: "A tentativa terminou sem confirmação. Aguarde o retorno da Meta." }
            : { status: "FAILED", error: "A Meta recusou o modelo ou envio. Confira o canal e o modelo." });
      } catch (storeError) {
        console.error("[OPERATIONS][QUEUE_STATE]", storeError.code || storeError.name);
      }
    } finally {
      running = false;
    }
  }, 1000).unref();
}
