import { accountHeaders, renderAccountSelect, selectAccount, selectedAccountId } from "./account-selection.js";
import { automationPanel } from "./automation-engine.js";

const element = id => document.getElementById(id);
const tokenKey = "mekAdminToken";
const numberFormat = new Intl.NumberFormat("pt-BR");
const sections = new Set(["visao-geral", "campanhas", "leads", "automacoes"]);
const stages = {
  NEW: "Novo lead",
  QUOTE: "Orçamento",
  BOOKED: "Reserva",
  COMPLETED: "Concluído",
  LOST: "Perdido",
};
const audiences = {
  PAST_CUSTOMERS: "Clientes anteriores",
  OPTED_IN: "Todos os contatos com autorização",
};
const ruleLabels = {
  WELCOME: ["Atendimento 24h", "Envia uma primeira resposta após o contato escrever."],
  FOLLOW_UP: ["Follow-up", "Retoma o contato após a entrada na etapa de orçamento."],
  REMARKETING: ["Remarketing", "Envia uma nova oferta a clientes anteriores com autorização."],
  AFTER_SALES: ["Pós-venda", "Acompanha o cliente depois da conclusão do atendimento."],
};
const channelLabels = {
  whatsapp: "WhatsApp",
  messenger: "Messenger",
  facebook: "Facebook",
  whatsappBusiness: "WhatsApp Business · disparos",
};
const statusLabels = {
  ACTIVE: ["Evento confirmado", "good"],
  DRAFT: ["Rascunho", "neutral"],
  RUNNING: ["Em andamento", "good"],
  PAUSED: ["Pausada", "warn"],
  COMPLETED: ["Concluída", "good"],
  SCHEDULED: ["Agendada", "neutral"],
  CANCELLED: ["Cancelada", "neutral"],
  PENDING: ["Na fila", "neutral"],
  SENDING: ["Enviando", "warn"],
  SUBMITTED: ["Aceita pela Meta", "good"],
  SENT: ["Enviada", "good"],
  DELIVERED: ["Entregue", "good"],
  READ: ["Lida", "good"],
  FAILED: ["Falhou", "error"],
  OPT_OUT: ["Opt-out", "warn"],
  UNCERTAIN: ["Envio incerto", "warn"],
  SKIPPED: ["Ignorada", "neutral"],
  CONNECTED: ["Conectado", "good"],
  ONLINE: ["Online", "good"],
  READY: ["Pronto", "good"],
  CONFIGURED: ["Configurado", "neutral"],
  AWAITING_WEBHOOK: ["Aguardando evento", "warn"],
  SETUP_REQUIRED: ["Configuração pendente", "warn"],
  NOT_CONFIGURED: ["Configuração pendente", "warn"],
  CONFIG_REQUIRED: ["Configuração pendente", "warn"],
  UNCONFIGURED: ["Configuração pendente", "warn"],
  DISCONNECTED: ["Desconectado", "warn"],
  DISABLED: ["Desativado", "neutral"],
  CONNECTING: ["Conectando", "warn"],
  BLOCKED: ["Indisponível", "error"],
  ERROR: ["Indisponível", "error"],
  DRY_RUN: ["Modo de teste", "neutral"],
  INVALID_CREDENTIALS: ["Credencial inválida", "error"],
};
const errorMessages = {
  META_NOT_CONFIGURED: "Configure o WhatsApp Business para habilitar o envio.",
  META_WHATSAPP_NOT_CONFIGURED: "Configure o WhatsApp Business para habilitar o envio.",
  META_WHATSAPP_UNAVAILABLE: "O WhatsApp Business ainda não está disponível para envio.",
  INVALID_TEMPLATE: "Confira o nome do modelo e o idioma.",
  TEMPLATE_NOT_APPROVED: "A Meta ainda não aprovou este modelo no idioma informado.",
  META_TEMPLATE_NOT_APPROVED: "A Meta ainda não aprovou este modelo no idioma informado.",
  TEMPLATE_CATEGORY_MISMATCH: "Escolha um modelo aprovado para o tipo de disparo.",
  INVALID_TEMPLATE_CATEGORY: "Escolha um modelo aprovado para o tipo de disparo.",
  NO_ELIGIBLE_CONTACTS: "Este público ainda não tem contatos autorizados.",
  EMPTY_AUDIENCE: "Este público ainda não tem contatos autorizados.",
  AUDIENCE_CHANGED: "O público mudou. Confira a quantidade atualizada e confirme de novo.",
  AUDIENCE_COUNT_MISMATCH: "O público mudou. Confira a quantidade atualizada e confirme de novo.",
  INVALID_PHONE: "Confira o telefone. Informe o DDD ou use + e o DDI.",
  INVALID_INPUT: "Confira os campos e tente novamente.",
  OPERATIONS_NOT_READY: "O banco de dados ainda não está disponível.",
  DATABASE_UNAVAILABLE: "O banco de dados ainda não está disponível.",
  DRY_RUN_ENABLED: "O serviço está em modo de teste.",
  DRY_RUN: "O serviço está em modo de teste.",
};

let accessToken = "";
let accessGeneration = 0;
let loginRunning = false;
let activeSection = null;
let channels = {};
let dryRun = false;
let rules = new Map();
let campaigns = new Map();
let selectedCampaign = null;
let campaignDetail = null;
let campaignActionRunning = false;
let campaignVersion = 0;
let campaignMode = "STANDARD";
let bulkOptions = null;
let campaignFormRevision = 0;
let queueRows = [];
let queueCursor = null;
let queuePaged = false;
let leadVersion = 0;
let leadRows = [];
let leadCursor = null;
let searchTimer = null;
let accounts = [];

function make(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function note(node, text = "", tone = "info") {
  node.textContent = text;
  node.dataset.tone = tone;
  node.hidden = !text;
}

function displayNumber(value) {
  if (value == null || value === "" || !Number.isInteger(Number(value)) || Number(value) < 0) return "—";
  return numberFormat.format(Number(value));
}

function badge(status, label) {
  const [fallback, tone] = statusLabels[status] || ["Verificação pendente", "neutral"];
  const node = make("span", label || fallback, "ops-badge");
  node.dataset.tone = tone;
  return node;
}

function formatPhone(value) {
  const phone = String(value || "").replace(/\D/g, "");
  if (!phone) return "—";
  if (phone.startsWith("55") && [12, 13].includes(phone.length)) {
    const split = phone.length - 4;
    return "+55 (" + phone.slice(2, 4) + ") " + phone.slice(4, split) + "-" + phone.slice(split);
  }
  return "+" + phone;
}

function normalizePhone(value) {
  const input = value.trim().replace(/^"|"$/g, "");
  if (!/^\+?[\d\s().-]+$/.test(input)) return null;
  let digits = input.replace(/\D/g, "");
  if (!input.startsWith("+") && [10, 11].includes(digits.length)) digits = "55" + digits;
  return /^[1-9]\d{9,14}$/.test(digits) ? "+" + digits : null;
}

function readToken() {
  try { return sessionStorage.getItem(tokenKey) || ""; }
  catch { return ""; }
}

function rememberToken(value) {
  try {
    if (value) sessionStorage.setItem(tokenKey, value);
    else sessionStorage.removeItem(tokenKey);
  } catch {
    // The current page can use the token if session storage is unavailable.
  }
}

async function api(path, { token = accessToken, method = "GET", body } = {}) {
  const generation = accessGeneration;
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: { Authorization: "Bearer " + token, ...accountHeaders(path), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    if (generation !== accessGeneration) throw { stale: true };
    throw { message: "Não foi possível alcançar o serviço. Tente novamente." };
  }
  if (generation !== accessGeneration) throw { stale: true };
  const data = await response.json().catch(() => ({}));
  if (generation !== accessGeneration) throw { stale: true };
  if (response.status === 401 && accessToken && token === accessToken) {
    signOut("A sessão expirou. Entre novamente.");
    throw { stale: true };
  }
  if (!response.ok) {
    throw {
      code: data.error,
      message: data.message || errorMessages[data.error] ||
        (response.status === 401 ? "O token informado é inválido." : "Não foi possível concluir esta ação."),
    };
  }
  return data;
}

function report(node, error) {
  if (!error?.stale) note(node, error?.message || "Não foi possível concluir esta ação.", "error");
}

function setBusy(button, busy, busyLabel, plainLabel) {
  button.disabled = busy;
  button.textContent = busy ? busyLabel : plainLabel;
}

function resetWorkspace() {
  accessGeneration += 1;
  activeSection = null;
  channels = {};
  dryRun = false;
  rules = new Map();
  campaigns = new Map();
  selectedCampaign = null;
  campaignDetail = null;
  campaignActionRunning = false;
  campaignMode = "STANDARD";
  bulkOptions = null;
  campaignFormRevision += 1;
  resetQueue();
  leadRows = [];
  leadCursor = null;
  clearTimeout(searchTimer);
  closeDialogs();
  automation.reset();
  element("ops-lead-search").value = "";
  element("ops-lead-wrap").hidden = true;
  element("ops-lead-more").hidden = true;
  element("ops-campaign-detail").hidden = true;
  element("ops-campaign-placeholder").hidden = false;
  for (const id of ["ops-channel-list", "ops-rule-overview", "ops-campaign-list", "ops-queue-list", "ops-lead-list", "ops-rule-editor"]) {
    element(id).replaceChildren();
  }
  for (const metric of ["conversations", "leads", "quotes", "bookings"]) {
    element("metric-" + metric).textContent = "—";
  }
  note(element("ops-global-status"));
}

function signOut(message) {
  accessToken = "";
  resetWorkspace();
  rememberToken("");
  accounts = [];
  element("ops-account").replaceChildren();
  element("ops-account-detail").textContent = "";
  element("ops-token").value = "";
  note(element("ops-login-status"), message, message ? "warn" : "info");
  element("ops-sign-out").hidden = true;
  element("ops-workspace").hidden = true;
  element("ops-gate").hidden = false;
  element("ops-token").focus();
}

async function login(token) {
  if (loginRunning) return;
  loginRunning = true;
  const button = element("ops-login-button");
  setBusy(button, true, "Entrando…", "Entrar");
  note(element("ops-login-status"));
  try {
    await api("/api/admin/verify", { token });
    const result = await api("/api/admin/accounts", { token });
    accounts = result.accounts;
    renderAccountSelect(element("ops-account"), accounts);
    renderAccountDetail();
    accessToken = token;
    accessGeneration += 1;
    rememberToken(token);
    element("ops-token").value = "";
    element("ops-gate").hidden = true;
    element("ops-sign-out").hidden = false;
    element("ops-workspace").hidden = false;
    showSection();
    if (activeSection !== "visao-geral" && activeSection !== "automacoes") void loadOverview();
  } catch (error) {
    if (!error?.stale) rememberToken("");
    report(element("ops-login-status"), error);
  } finally {
    loginRunning = false;
    setBusy(button, false, "", "Entrar");
  }
}

function renderAccountDetail() {
  const account = accounts.find(item => item.id === selectedAccountId());
  element("ops-account-detail").textContent = account?.phone ? formatPhone(account.phone) : "";
}

function showSection() {
  if (!accessToken) return;
  const hash = location.hash.slice(1);
  const next = sections.has(hash) ? hash : "visao-geral";
  for (const id of sections) element(id).hidden = id !== next;
  for (const link of document.querySelectorAll(".ops-switcher a")) {
    if (link.hash === "#" + next) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
  if (next === activeSection) return;
  activeSection = next;
  note(element("ops-global-status"));
  if (next === "visao-geral") void loadOverview();
  if (next === "automacoes") {
    void loadOverview({ edit: true });
    void automation.load();
  }
  if (next === "campanhas") void loadCampaigns();
  if (next === "leads") void loadLeads();
}

function channelStatus(key) {
  const state = channels[key];
  return state?.status || (state?.connected ? "CONNECTED" : "");
}

function providerNote() {
  const status = channelStatus("whatsappBusiness");
  if (dryRun) return "O serviço está em modo de teste. Os disparos estão desativados.";
  if (["SETUP_REQUIRED", "NOT_CONFIGURED", "CONFIG_REQUIRED", "UNCONFIGURED", "DISABLED"].includes(status)) {
    return "Configure o WhatsApp Business para liberar os disparos.";
  }
  if (["ERROR", "INVALID_CREDENTIALS", "BLOCKED", "DISCONNECTED"].includes(status)) {
    return "O WhatsApp Business está indisponível para disparos.";
  }
  return status ? "" : "Verificando o WhatsApp Business antes de liberar os disparos.";
}

function renderOverview(metrics) {
  for (const [id, field] of Object.entries({
    conversations: "conversationsToday",
    leads: "leadsToday",
    quotes: "quotesToday",
    bookings: "bookingsToday",
  })) {
    element("metric-" + id).textContent = displayNumber(metrics?.[field]);
  }
  element("ops-channel-list").replaceChildren(...Object.entries(channelLabels).map(([key, label]) => {
    const row = make("li");
    const identity = make("div");
    identity.append(make("strong", label));
    const lastEvent = Date.parse(channels[key]?.lastEventAt);
    if (Number.isFinite(lastEvent)) {
      const time = new Intl.DateTimeFormat("pt-BR", {
        dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo",
      }).format(lastEvent);
      identity.append(make("small", "Último evento: " + time, "ops-subline"));
    }
    row.append(identity, badge(channelStatus(key), channels[key]?.label));
    return row;
  }));
  element("ops-rule-overview").replaceChildren(...Object.entries(ruleLabels).map(([kind, [label]]) => {
    const row = make("li");
    const enabled = rules.get(kind)?.enabled;
    row.append(make("strong", label), badge(enabled ? "READY" : "DISABLED", enabled ? "Ativa" : "Inativa"));
    return row;
  }));
}

async function loadOverview({ edit = false, quiet = false } = {}) {
  try {
    const data = await api("/api/admin/operations");
    channels = data.channels || {};
    dryRun = Boolean(data.dryRun);
    rules = new Map((data.rules || []).map(rule => [rule.kind, rule]));
    renderOverview(data.metrics);
    note(element("ops-rules-provider"), providerNote(), "warn");
    if (edit && activeSection === "automacoes") renderRules();
    if (campaignDetail) renderCampaignControls();
    if (!quiet && (activeSection === "visao-geral" || activeSection === "automacoes")) note(element("ops-global-status"));
  } catch (error) {
    if (!quiet) report(element("ops-global-status"), error);
  }
}

function closeDialogs() {
  for (const dialog of document.querySelectorAll(".ops-dialog[open]")) dialog.close();
}

function confirmAction(title, description, label) {
  const dialog = element("ops-confirm");
  if (dialog.open) return Promise.resolve(false);
  element("ops-confirm-title").textContent = title;
  element("ops-confirm-note").textContent = description;
  element("ops-confirm-yes").textContent = label;
  dialog.returnValue = "";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    dialog.showModal();
  });
}

const jobStatuses = ["PENDING", "SENDING", "SUBMITTED", "SENT", "DELIVERED", "READ", "FAILED", "UNCERTAIN", "OPT_OUT", "CANCELLED", "SKIPPED"];
const previewLabels = {
  found: "Encontrados", duplicates: "Duplicados", optOut: "Opt-out", invalid: "Inválidos",
  ineligible: "Não elegíveis", eligible: "Elegíveis",
};
const campaignActions = {
  pause: "Fila pausada.", test: "Teste colocado na fila.", cancel: "Campanha cancelada.", retry: "Falhas elegíveis voltaram para a fila.",
};

function isBulkCampaign(campaign) {
  return campaign?.mode ? campaign.mode === "BULK" : Boolean(campaign?.bulk);
}

function bulkSenderName(id) {
  if (id === "AUTO" || !id) return "Seleção automática";
  return bulkOptions?.accounts?.find(account => account.id === id)?.name || accounts.find(account => account.id === id)?.name || id;
}

function campaignDisplayStatus(campaign) {
  return campaign.status === "RUNNING" && Date.parse(campaign.scheduledAt) > Date.now() ? "SCHEDULED" : campaign.status;
}

function resetQueue() {
  campaignVersion += 1;
  queueRows = [];
  queueCursor = null;
  queuePaged = false;
}

function campaignPath(id = selectedCampaign) {
  return "/api/admin/campaigns/" + encodeURIComponent(id);
}

function renderCampaignList() {
  element("ops-campaign-list").replaceChildren(...[...campaigns.values()].map(campaign => {
    const row = make("li");
    const button = make("button", null, "ops-campaign-item");
    button.type = "button";
    button.dataset.status = campaignDisplayStatus(campaign);
    button.setAttribute("aria-pressed", String(campaign.id === selectedCampaign));
    const label = make("span");
    const audience = audiences[campaign.audience];
    label.append(make("strong", campaign.name), make("small", isBulkCampaign(campaign) ? "Em massa · " + audience : audience));
    button.append(label, badge(button.dataset.status));
    button.addEventListener("click", () => selectCampaign(campaign.id, button));
    if (campaign.id === selectedCampaign) button.id = "ops-campaign-selected";
    row.append(button);
    return row;
  }));
}

async function loadCampaigns({ quiet = false, refreshDetail = true } = {}) {
  const status = element("ops-campaigns-status");
  if (!quiet && !campaigns.size) note(status, "Carregando campanhas…");
  try {
    const { campaigns: items } = await api("/api/admin/campaigns");
    campaigns = new Map(items.map(item => [item.id, item]));
    renderCampaignList();
    note(status, campaigns.size ? "" : "Nenhuma campanha cadastrada.");
    if (refreshDetail && selectedCampaign) await loadCampaignDetail({ quiet });
  } catch (error) {
    if (!quiet) report(status, error);
  }
}

function selectCampaign(id, trigger) {
  if (selectedCampaign === id && campaignDetail) return;
  selectedCampaign = id;
  campaignDetail = null;
  campaignActionRunning = false;
  resetQueue();
  renderCampaignList();
  if (trigger) element("ops-campaign-selected")?.focus();
  const placeholder = element("ops-campaign-placeholder");
  placeholder.hidden = true;
  element("ops-campaign-detail").hidden = false;
  element("ops-campaign-name").textContent = campaigns.get(id)?.name || "Campanha";
  element("ops-campaign-meta").textContent = "";
  element("ops-campaign-state").hidden = true;
  element("ops-campaign-counts").hidden = true;
  element("ops-bulk-preview").hidden = true;
  element("ops-bulk-schedule").value = "";
  element("ops-bulk-test-phone").value = "";
  renderCampaignControls();
  renderQueue("Carregando a fila…");
  void loadCampaignDetail();
}

function renderCampaignControls() {
  const start = element("ops-campaign-start");
  const pause = element("ops-campaign-pause");
  const { campaign, eligibleContacts, preview } = campaignDetail || {};
  const bulk = isBulkCampaign(campaign);
  const draft = campaign?.status === "DRAFT";
  const paused = campaign?.status === "PAUSED";
  const running = ["RUNNING", "SCHEDULED"].includes(campaign?.status);
  const blocked = bulk ? (dryRun ? providerNote() : "") : providerNote();
  const eligible = bulk ? preview?.eligible : eligibleContacts;
  const schedule = element("ops-bulk-schedule");
  const test = element("ops-bulk-test");
  const retry = element("ops-bulk-retry");
  const cancel = element("ops-bulk-cancel");
  element("ops-bulk-schedule-field").hidden = !bulk || !draft;
  element("ops-bulk-test-field").hidden = !bulk || !(draft || running);
  test.hidden = !bulk || !(draft || running);
  retry.hidden = !bulk || campaign?.status === "CANCELLED" || !(campaign?.counts?.FAILED > 0);
  cancel.hidden = !bulk || !(draft || running || paused);
  element("ops-bulk-refresh").hidden = !bulk;
  element("ops-bulk-refresh").disabled = campaignActionRunning;
  for (const control of [test, retry]) control.disabled = campaignActionRunning || dryRun;
  cancel.disabled = campaignActionRunning;
  schedule.disabled = campaignActionRunning;
  element("ops-bulk-test-phone").disabled = campaignActionRunning;
  start.hidden = !draft && !paused;
  start.disabled = campaignActionRunning || Boolean(blocked) || (draft && (!(eligible > 0) || (bulk && !preview?.digest)));
  start.textContent = paused ? "Retomar campanha" : bulk && schedule.value ? "Agendar campanha" : "Iniciar campanha";
  pause.hidden = !running;
  pause.disabled = campaignActionRunning;
  const noteText = draft && eligible === 0 ? (bulk ? "Nenhum contato elegível para o disparo." :
    "Nenhum contato deste público tem autorização registrada.") : blocked;
  const status = element("ops-campaign-action-status");
  if (!start.hidden && noteText && !["error", "good"].includes(status.dataset.tone)) {
    note(status, noteText, "warn");
    status.dataset.controlWarning = noteText;
  } else if (status.textContent === status.dataset.controlWarning) {
    note(status);
    delete status.dataset.controlWarning;
  }
}

function renderCampaignCounts(id, entries) {
  const counts = element(id);
  counts.replaceChildren(...entries.map(([label, value]) => {
    const group = make("div");
    group.append(make("dt", label), make("dd", displayNumber(value)));
    return group;
  }));
  counts.hidden = !counts.childElementCount;
}

function renderCampaignDetail() {
  const { campaign, eligibleContacts, preview } = campaignDetail;
  element("ops-campaign-name").textContent = campaign.name;
  const label = [audiences[campaign.audience], `${campaign.templateName} (${campaign.language})`];
  if (isBulkCampaign(campaign)) {
    label.unshift("Em massa");
    label.push("Remetente · " + bulkSenderName(campaign.bulk?.senderAccountId));
  } else if (eligibleContacts != null) {
    const quantity = eligibleContacts === 1 ? "contato autorizado" : "contatos autorizados";
    label.splice(1, 0, `${displayNumber(eligibleContacts)} ${quantity}`);
  }
  const scheduled = Date.parse(campaign.scheduledAt);
  if (scheduled > Date.now()) label.push("Início em " + new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(scheduled));
  element("ops-campaign-meta").textContent = label.join(" · ");
  const state = element("ops-campaign-state");
  const status = campaignDisplayStatus(campaign);
  [state.textContent, state.dataset.tone] = statusLabels[status] || ["Situação desconhecida", "neutral"];
  state.hidden = false;
  const audienceReport = preview || campaign.audienceReport;
  element("ops-bulk-preview").hidden = !isBulkCampaign(campaign) || !audienceReport;
  element("ops-bulk-preview-title").textContent = preview ? "Prévia do público" : "Público confirmado";
  renderCampaignCounts("ops-bulk-counts", audienceReport ? Object.entries(previewLabels).map(([key, text]) => [text, audienceReport[key]]) : []);
  renderCampaignCounts("ops-campaign-counts", jobStatuses.filter(key => campaign.counts?.[key] > 0)
    .map(key => [statusLabels[key][0], campaign.counts[key]]));
  renderCampaignControls();
  renderQueue(campaign.status === "DRAFT" ? "A fila será criada ao iniciar o disparo." : "Nenhuma mensagem nesta fila.");
}

function renderQueue(emptyText) {
  const queue = element("ops-queue-list");
  queue.replaceChildren(...queueRows.map((job, index) => {
    const row = make("tr");
    const status = make("td");
    status.append(badge(job.status));
    if (job.error) status.append(make("small", job.error, "ops-subline"));
    const recipient = make("td", job.phone ? formatPhone(job.phone) : "—");
    if (job.senderAccountId) recipient.append(make("small", bulkSenderName(job.senderAccountId), "ops-subline"));
    if (job.isTest) recipient.append(make("small", "Teste", "ops-subline"));
    row.append(make("td", String(index + 1).padStart(3, "0")), recipient, status);
    return row;
  }));
  note(element("ops-queue-empty"), queueRows.length ? "" : emptyText);
  element("ops-queue-wrap").hidden = !queueRows.length;
  element("ops-queue-more").hidden = !queueCursor;
}

async function loadCampaignDetail({ more = false, quiet = false } = {}) {
  if (!selectedCampaign || (more && !queueCursor)) return;
  const version = ++campaignVersion;
  const button = element("ops-queue-more");
  const path = campaignPath() + (more ? "?before=" + encodeURIComponent(queueCursor) : "");
  if (!quiet) note(element("ops-campaign-action-status"));
  if (more) setBusy(button, true, "Carregando…", "Carregar mais");
  try {
    const result = await api(path);
    if (version !== campaignVersion) return;
    queueRows = more ? [...queueRows, ...result.jobs] : result.jobs;
    queueCursor = result.nextBefore;
    queuePaged = more;
    campaignDetail = result;
    const existing = campaigns.get(result.campaign.id);
    campaigns.set(result.campaign.id, result.campaign);
    if (!existing || element("ops-campaign-selected")?.dataset.status !== campaignDisplayStatus(result.campaign)) renderCampaignList();
    renderCampaignDetail();
  } catch (error) {
    if (!quiet && version === campaignVersion) {
      if (!campaignDetail) renderQueue("A fila está indisponível.");
      report(element("ops-campaign-action-status"), error);
    }
  } finally {
    if (more) setBusy(button, false, "", "Carregar mais");
  }
}

async function handleCampaignAction(action) {
  if (!campaignDetail || campaignActionRunning) return;
  const id = selectedCampaign;
  const generation = accessGeneration;
  const state = campaignDetail.campaign.status;
  const bulk = isBulkCampaign(campaignDetail.campaign);
  const visibleDigest = campaignDetail.preview?.digest;
  const statusNode = element("ops-campaign-action-status");
  const stillSelected = () => generation === accessGeneration && selectedCampaign === id;
  campaignActionRunning = true;
  renderCampaignControls();
  note(statusNode);
  try {
    let body = {};
    let success = campaignActions[action] || "Disparo iniciado. Acompanhe a fila abaixo.";
    if (action === "start") {
      const { campaign, eligibleContacts, preview } = await api(campaignPath(id));
      if (!stillSelected()) return;
      if (campaign.status !== state) {
        await loadCampaignDetail();
        if (stillSelected()) note(statusNode, "A situação da campanha mudou. Confira a fila antes de continuar.");
        return;
      }
      const draft = state === "DRAFT";
      const eligible = bulk ? preview?.eligible : eligibleContacts;
      if (draft && bulk && (!preview?.digest || preview.digest !== visibleDigest)) {
        await loadCampaignDetail();
        if (stillSelected()) note(statusNode, "O público mudou. Confira a prévia atualizada antes de continuar.", "warn");
        return;
      }
      if (draft && !(eligible > 0)) {
        await loadCampaignDetail();
        return;
      }
      const schedule = bulk && draft && element("ops-bulk-schedule").value;
      const scheduledTime = schedule ? new Date(schedule) : null;
      if (scheduledTime && !(scheduledTime.getTime() > Date.now())) throw { message: "Escolha uma data e hora futuras." };
      const quantity = eligible === 1 ? "contato elegível" : "contatos elegíveis";
      const recipientText = draft ? displayNumber(eligible) + " " + quantity + "." : "As mensagens pendentes voltarão a ser processadas.";
      const scheduleText = scheduledTime ? " Início em " +
        new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(scheduledTime) + "." : "";
      const confirmed = await confirmAction(
        scheduledTime ? "Agendar campanha?" : draft ? "Iniciar campanha?" : "Retomar campanha?",
        "Campanha “" + campaign.name + "”. " + recipientText + scheduleText + " Modelo " + campaign.templateName + " (" + campaign.language + ").",
        scheduledTime ? "Confirmar agendamento" : draft ? "Confirmar disparo" : "Retomar disparo",
      );
      if (!confirmed || !stillSelected()) return;
      if (bulk && preview?.digest) body.previewDigest = preview.digest;
      if (!bulk && draft) body.expectedAudienceCount = eligibleContacts;
      if (scheduledTime) {
        body.scheduledAt = scheduledTime.toISOString();
        success = "Campanha agendada.";
      }
    } else if (action === "test") {
      const phone = normalizePhone(element("ops-bulk-test-phone").value);
      if (!phone) throw { message: "Informe um telefone válido para o teste." };
      const confirmed = await confirmAction("Enviar mensagem de teste?", "Enviar o modelo aprovado para " + formatPhone(phone) + ".", "Enviar teste");
      if (!confirmed || !stillSelected()) return;
      body = { phone };
    } else if (action === "cancel") {
      const confirmed = await confirmAction("Cancelar campanha?", "Os próximos envios desta campanha serão cancelados.", "Confirmar cancelamento");
      if (!confirmed || !stillSelected()) return;
    } else if (action === "retry") {
      const confirmed = await confirmAction("Reprocessar falhas?", "Os envios com falha elegíveis terão outra tentativa.", "Reprocessar");
      if (!confirmed || !stillSelected()) return;
    }
    const { campaign, job, retried } = await api(campaignPath(id) + "/" + action, { method: "POST", body });
    if (!stillSelected()) return;
    if (campaign) {
      campaigns.set(id, campaign);
      renderCampaignList();
    }
    if (action === "test" && job?.status && job.status !== "PENDING") success = "Teste · " + (statusLabels[job.status]?.[0] || job.status) + ".";
    if (action === "retry" && Number.isInteger(retried)) success = retried
      ? displayNumber(retried) + (retried === 1 ? " envio voltou para a fila." : " envios voltaram para a fila.")
      : "Nenhuma falha elegível para nova tentativa.";
    await loadCampaignDetail();
    if (stillSelected()) note(statusNode, success, "good");
  } catch (error) {
    if (!stillSelected()) return;
    if (["AUDIENCE_CHANGED", "EMPTY_AUDIENCE", "PREVIEW_CHANGED", "INVALID_PREVIEW"].includes(error.code)) await loadCampaignDetail();
    if (stillSelected()) report(statusNode, error);
  } finally {
    if (stillSelected()) {
      campaignActionRunning = false;
      renderCampaignControls();
    }
  }
}


function syncBulkMedia() {
  const enabled = campaignMode === "BULK" && Boolean(element("ops-bulk-media-type").value);
  const id = element("ops-bulk-media-id");
  element("ops-bulk-media-field").hidden = !enabled;
  id.disabled = !enabled;
  id.required = enabled;
}

async function openCampaignForm(mode) {
  const revision = ++campaignFormRevision;
  const dialog = element("ops-campaign-dialog");
  const status = element("ops-campaign-form-status");
  const save = element("ops-campaign-save");
  const bulk = mode === "BULK";
  campaignMode = mode;
  const fields = element("ops-bulk-fields");
  fields.hidden = !bulk;
  fields.disabled = !bulk;
  element("ops-campaign-dialog-title").textContent = bulk ? "Campanha em massa" : "Nova campanha";
  element("ops-campaign-form-intro").textContent = bulk
    ? "Use um modelo de marketing aprovado e confira a prévia antes de iniciar."
    : "O cadastro cria um rascunho. O disparo começa quando você iniciar a campanha.";
  openForm("campaign");
  syncBulkMedia();
  setBusy(save, bulk, "Carregando…", "Salvar rascunho");
  if (!bulk) return;

  try {
    const data = bulkOptions || await api("/api/admin/campaigns/bulk-options");
    if (revision !== campaignFormRevision || !dialog.open) return;
    bulkOptions = data;
    const senders = data.accounts || [];
    const options = senders.map(account => {
      const option = new Option(account.name + (account.configured ? "" : " · configuração pendente"), account.id);
      option.disabled = !account.configured;
      return option;
    });
    element("ops-bulk-sender").replaceChildren(new Option("Seleção automática", "AUTO"), ...options);
    element("ops-bulk-label").replaceChildren(new Option("Qualquer etiqueta", ""),
      ...(data.labels || []).map(label => new Option(label.name, label.id)));
    element("ops-bulk-stage").replaceChildren(new Option("Qualquer etapa", ""),
      ...Object.entries(stages).map(([value, title]) => new Option(title, value)));
    const months = new Intl.DateTimeFormat("pt-BR", { month: "long", timeZone: "UTC" });
    element("ops-bulk-birthday").replaceChildren(new Option("Qualquer mês", ""),
      ...Array.from({ length: 12 }, (_, index) => new Option(months.format(Date.UTC(2020, index, 1)), String(index + 1))));
    if (!senders.some(account => account.configured)) note(status, "Configure uma conta remetente do WhatsApp Business antes de iniciar.", "warn");
    setBusy(save, false, "", "Salvar rascunho");
  } catch (error) {
    if (revision === campaignFormRevision && dialog.open) {
      save.textContent = "Salvar rascunho";
      report(status, error);
    }
  }
}

function bulkCampaignConfig() {
  const fields = [
    ["labelId", "label"], ["stage", "stage"], ["source", "source"], ["from", "from"], ["to", "to"],
  ];
  const filters = {};
  for (const [key, field] of fields) {
    const value = element("ops-bulk-" + field).value.trim();
    if (value) filters[key] = value;
  }
  if (filters.from && filters.to && filters.from > filters.to) throw { message: "A data final deve ser igual ou posterior à inicial." };
  const month = element("ops-bulk-birthday").value;
  if (month) filters.birthdayMonth = Number(month);
  for (const key of ["reservation", "quote"]) if (element("ops-bulk-" + key).checked) filters[key] = true;
  const lines = id => element(id).value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  const phones = lines("ops-bulk-phones");
  const variables = lines("ops-bulk-variables");
  if (phones.length > 1000 || phones.some(phone => phone.length > 120)) throw { message: "Informe até 1.000 telefones, um por linha." };
  if (variables.length > 20 || variables.some(value => value.length > 500)) throw { message: "Informe até 20 parâmetros de 500 caracteres." };
  const type = element("ops-bulk-media-type").value;
  if (phones.length) filters.phones = phones;
  return {
    mode: "BULK", senderAccountId: element("ops-bulk-sender").value, filters,
    ...(variables.length ? { variables } : {}),
    ...(type ? { media: { type, id: element("ops-bulk-media-id").value.trim() } } : {}),
  };
}

async function saveCampaign(event) {
  event.preventDefault();
  const status = element("ops-campaign-form-status");
  const button = element("ops-campaign-save");
  if (button.disabled) return;
  const revision = campaignFormRevision;
  setBusy(button, true, "Salvando…", "Salvar rascunho");
  note(status);
  try {
    const { campaign } = await api("/api/admin/campaigns", { method: "POST", body: {
      name: element("ops-campaign-form-name").value.trim(),
      audience: element("ops-campaign-form-audience").value,
      templateName: element("ops-campaign-form-template").value.trim(),
      language: element("ops-campaign-form-language").value.trim(),
      ...(campaignMode === "BULK" ? bulkCampaignConfig() : {}),
    } });
    if (revision !== campaignFormRevision) return;
    campaigns = new Map([[campaign.id, campaign], ...campaigns]);
    note(element("ops-campaigns-status"));
    element("ops-campaign-dialog").close();
    selectCampaign(campaign.id, true);
  } catch (error) {
    if (revision === campaignFormRevision) report(status, error);
  } finally {
    if (revision === campaignFormRevision) setBusy(button, false, "", "Salvar rascunho");
  }
}

function renderLeads(message) {
  element("ops-lead-list").replaceChildren(...leadRows.map(lead => {
    const row = make("tr");
    const identity = make("td");
    const phone = formatPhone(lead.phone);
    identity.append(make("strong", lead.name || phone));
    if (lead.name) identity.append(make("small", phone, "ops-subline"));
    const consent = make("td");
    consent.append(badge(lead.marketingOptIn ? "READY" : "DISABLED", lead.marketingOptIn ? "Autorizado" : "Sem autorização"));
    if (lead.marketingOptIn && lead.consentSource) consent.append(make("small", lead.consentSource, "ops-subline"));
    const actions = make("td");
    const edit = make("button", "Editar", "button button-secondary");
    edit.type = "button";
    edit.setAttribute("aria-label", "Editar " + (lead.name || phone));
    edit.addEventListener("click", () => openLead(lead));
    actions.append(edit);
    row.append(identity, make("td", stages[lead.stage] || "—"), consent, actions);
    return row;
  }));
  note(element("ops-lead-empty"), leadRows.length ? "" : message);
  element("ops-lead-wrap").hidden = !leadRows.length;
  element("ops-lead-more").hidden = !leadCursor;
}

async function loadLeads({ more = false } = {}) {
  clearTimeout(searchTimer);
  if (more && !leadCursor) return;
  const version = ++leadVersion;
  const search = element("ops-lead-search").value.trim();
  const params = new URLSearchParams({ search });
  const button = element("ops-lead-more");
  if (more) {
    params.set("before", leadCursor);
    setBusy(button, true, "Carregando…", "Carregar mais leads");
  } else {
    leadRows = [];
    leadCursor = null;
    renderLeads("Carregando leads…");
  }
  try {
    const { leads, nextBefore } = await api("/api/admin/leads?" + params);
    if (version !== leadVersion) return;
    leadRows = more ? [...leadRows, ...leads] : leads;
    leadCursor = nextBefore;
    renderLeads(search ? "Nenhum contato encontrado." : "Nenhum lead cadastrado.");
  } catch (error) {
    if (version !== leadVersion) return;
    if (!more) report(element("ops-lead-empty"), error);
    else report(element("ops-global-status"), error);
  } finally {
    if (more) setBusy(button, false, "", "Carregar mais leads");
  }
}

function syncConsent(check, wrapper, input) {
  element(wrapper).hidden = !element(check).checked;
  element(input).required = element(check).checked;
}

function openLead(lead) {
  element("ops-lead-form").reset();
  element("ops-lead-dialog-title").textContent = lead ? "Editar lead" : "Novo lead";
  const phone = element("ops-lead-phone");
  phone.value = lead ? formatPhone(lead.phone) : "";
  phone.readOnly = Boolean(lead);
  if (lead) {
    element("ops-lead-name").value = lead.name || "";
    element("ops-lead-stage").value = lead.stage;
    element("ops-lead-consent").checked = lead.marketingOptIn;
    element("ops-consent-source").value = lead.consentSource || "";
  }
  syncConsent("ops-lead-consent", "ops-consent-source-field", "ops-consent-source");
  note(element("ops-lead-form-status"));
  element("ops-lead-dialog").showModal();
  element(lead ? "ops-lead-name" : "ops-lead-phone").focus();
}

async function saveLead(event) {
  event.preventDefault();
  const status = element("ops-lead-form-status");
  const button = element("ops-lead-save");
  const phone = normalizePhone(element("ops-lead-phone").value);
  if (!phone) {
    note(status, "Confira o telefone. Informe o DDD ou use + e o DDI.", "error");
    element("ops-lead-phone").focus();
    return;
  }
  setBusy(button, true, "Salvando…", "Salvar lead");
  note(status);
  try {
    await api("/api/admin/leads", { method: "POST", body: {
      phone,
      name: element("ops-lead-name").value.trim(),
      stage: element("ops-lead-stage").value,
      marketingOptIn: element("ops-lead-consent").checked,
      consentSource: element("ops-consent-source").value.trim(),
    } });
    element("ops-lead-dialog").close();
    note(element("ops-global-status"), "Lead salvo.", "good");
    await loadLeads();
  } catch (error) {
    report(status, error);
  } finally {
    setBusy(button, false, "", "Salvar lead");
  }
}

function parseContacts(input) {
  const contacts = new Map();
  const lines = input.split(/\r?\n/);
  for (const [index, text] of lines.entries()) {
    if (!text.trim()) continue;
    const separator = text.search(/[;,]/);
    const phone = normalizePhone(separator === -1 ? text : text.slice(0, separator));
    const name = separator === -1 ? "" : text.slice(separator + 1).trim().replace(/^"|"$/g, "").replace(/""/g, '"');
    if (!phone || name.length > 120) throw new Error(`Confira o telefone e o nome na linha ${index + 1}.`);
    const previous = contacts.get(phone);
    contacts.set(phone, { phone, name: name || previous?.name || "" });
  }
  if (!contacts.size || contacts.size > 1000) throw new Error("Informe de 1 a 1.000 contatos por importação.");
  return [...contacts.values()];
}

async function importLeads(event) {
  event.preventDefault();
  const status = element("ops-import-status");
  const button = element("ops-import-submit");
  setBusy(button, true, "Importando…", "Importar contatos");
  note(status);
  try {
    const contacts = parseContacts(element("ops-import-text").value);
    const { imported } = await api("/api/admin/leads/import", { method: "POST", body: {
      contacts,
      stage: element("ops-import-stage").value,
      marketingOptIn: element("ops-import-consent").checked,
      consentSource: element("ops-import-source").value.trim(),
    } });
    element("ops-import-dialog").close();
    note(element("ops-global-status"), `${displayNumber(imported)} ${imported === 1 ? "contato importado" : "contatos importados"}.`, "good");
    element("ops-lead-search").value = "";
    await loadLeads();
  } catch (error) {
    report(status, error);
  } finally {
    setBusy(button, false, "", "Importar contatos");
  }
}

function ruleField(input, label, help) {
  const field = make("div", null, "field");
  const caption = make("label", label);
  caption.htmlFor = input.id;
  field.append(caption, input);
  if (help) {
    const detail = make("p", help, "form-help");
    detail.id = input.id + "-help";
    input.setAttribute("aria-describedby", detail.id);
    field.append(detail);
  }
  return field;
}

function buildRuleCard(rule) {
  const { kind } = rule;
  const [label, description] = ruleLabels[kind];
  const card = make("article", null, "ops-card ops-rule-card");
  const heading = make("div", null, "ops-detail-heading");
  const headingText = make("div");
  headingText.append(make("h3", label), make("p", description));
  const state = badge(rule.enabled ? "READY" : "DISABLED", rule.enabled ? "Ativa" : "Inativa");
  heading.append(headingText, state);
  const form = make("form");
  const model = make("input");
  model.id = `ops-${kind}-template`;
  model.type = "text";
  model.maxLength = 128;
  model.pattern = "[a-z0-9_]+";
  model.autocapitalize = "none";
  model.spellcheck = false;
  model.value = rule.templateName || "";
  const language = make("input");
  language.id = `ops-${kind}-language`;
  language.type = "text";
  language.maxLength = 12;
  language.pattern = "[a-z]{2,3}(_[A-Z]{2})?";
  language.autocapitalize = "none";
  language.spellcheck = false;
  language.required = true;
  language.value = rule.language || "pt_BR";
  const delay = make("input");
  delay.id = `ops-${kind}-delay`;
  delay.type = "number";
  delay.min = "0";
  delay.max = kind === "WELCOME" ? "1439" : "525600";
  delay.step = "1";
  delay.required = true;
  delay.value = rule.delayMinutes ?? 0;
  const paired = make("div", null, "ops-form-pair");
  paired.append(ruleField(language, "Idioma"), ruleField(delay, "Espera em minutos"));
  const checkboxLabel = make("label", null, "ops-check");
  const enabled = make("input");
  enabled.type = "checkbox";
  enabled.checked = rule.enabled;
  checkboxLabel.append(enabled, make("span", "Ativar " + label.toLowerCase()));
  enabled.addEventListener("change", () => { model.required = enabled.checked; });
  model.required = enabled.checked;
  const status = make("p", null, "ops-note");
  status.setAttribute("role", "status");
  status.hidden = true;
  const button = make("button", "Salvar automação", "button button-primary");
  button.type = "submit";
  const help = kind === "REMARKETING" ? "Use um modelo da categoria Marketing." : "Use um modelo da categoria Utilidade.";
  form.append(ruleField(model, "Modelo aprovado", help), paired, checkboxLabel, status, button);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const body = {
      enabled: enabled.checked, templateName: model.value.trim(), language: language.value.trim(), delayMinutes: delay.valueAsNumber,
    };
    const generation = accessGeneration;
    if (body.enabled && providerNote()) {
      note(status, providerNote(), "warn");
      return;
    }
    setBusy(button, true, "Salvando…", "Salvar automação");
    note(status);
    try {
      if (body.enabled) {
        const confirmed = await confirmAction(
          `Ativar ${label.toLowerCase()}?`,
          `A regra enviará o modelo ${body.templateName} (${body.language}) após os próximos eventos elegíveis.`,
          "Confirmar ativação",
        );
        if (!confirmed || generation !== accessGeneration) return;
      }
      const { rule: saved } = await api("/api/admin/automations/" + kind, { method: "PUT", body });
      rules.set(kind, saved);
      state.textContent = saved.enabled ? "Ativa" : "Inativa";
      state.dataset.tone = saved.enabled ? "good" : "neutral";
      note(status, "Automação salva.", "good");
    } catch (error) {
      report(status, error);
    } finally {
      setBusy(button, false, "", "Salvar automação");
    }
  });
  card.append(heading, form);
  return card;
}

function renderRules() {
  const cards = Object.keys(ruleLabels).filter(kind => rules.has(kind)).map(kind => buildRuleCard(rules.get(kind)));
  element("ops-rule-editor").replaceChildren(...cards);
}

function openForm(kind) {
  const dialog = element(`ops-${kind}-dialog`);
  element(`ops-${kind}-form`).reset();
  if (kind === "import") {
    syncConsent("ops-import-consent", "ops-import-source-field", "ops-import-source");
  }
  note(element(kind === "campaign" ? "ops-campaign-form-status" : "ops-import-status"));
  dialog.showModal();
}

element("ops-login").addEventListener("submit", event => {
  event.preventDefault();
  const token = element("ops-token").value.trim();
  if (token) void login(token);
});
const automation = automationPanel({ api, confirmAction,
  accountName: () => accounts.find(item => item.id === selectedAccountId())?.name || "Conta selecionada" });
element("ops-sign-out").addEventListener("click", () => signOut());
element("ops-account").addEventListener("change", () => {
  if (!accessToken) return;
  selectAccount(element("ops-account").value);
  resetWorkspace();
  renderAccountDetail();
  showSection();
  if (activeSection !== "visao-geral" && activeSection !== "automacoes") void loadOverview();
});
element("ops-refresh").addEventListener("click", () => {
  note(element("ops-global-status"));
  if (activeSection === "visao-geral" || activeSection === "automacoes") void loadOverview({ edit: activeSection === "automacoes" });
  if (activeSection === "campanhas") {
    void loadOverview();
    void loadCampaigns();
  }
  if (activeSection === "leads") void loadLeads();
});
element("ops-campaign-new").addEventListener("click", () => openCampaignForm("STANDARD"));
element("ops-bulk-new").addEventListener("click", () => openCampaignForm("BULK"));
element("ops-bulk-media-type").addEventListener("change", syncBulkMedia);
element("ops-bulk-schedule").addEventListener("input", renderCampaignControls);
element("ops-campaign-form").addEventListener("submit", saveCampaign);
element("ops-campaign-start").addEventListener("click", () => handleCampaignAction("start"));
element("ops-campaign-pause").addEventListener("click", () => handleCampaignAction("pause"));
element("ops-bulk-test").addEventListener("click", () => handleCampaignAction("test"));
element("ops-bulk-cancel").addEventListener("click", () => handleCampaignAction("cancel"));
element("ops-bulk-retry").addEventListener("click", () => handleCampaignAction("retry"));
element("ops-bulk-refresh").addEventListener("click", () => loadCampaignDetail());
element("ops-queue-more").addEventListener("click", () => loadCampaignDetail({ more: true }));
element("ops-lead-new").addEventListener("click", () => openLead());
element("ops-lead-import").addEventListener("click", () => openForm("import"));
element("ops-lead-form").addEventListener("submit", saveLead);
element("ops-import-form").addEventListener("submit", importLeads);
element("ops-lead-more").addEventListener("click", () => loadLeads({ more: true }));
element("ops-lead-search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  leadVersion += 1;
  element("ops-lead-more").hidden = true;
  searchTimer = setTimeout(() => loadLeads(), 250);
});
element("ops-lead-consent").addEventListener("change", () => syncConsent("ops-lead-consent", "ops-consent-source-field", "ops-consent-source"));
element("ops-import-consent").addEventListener("change", () => syncConsent("ops-import-consent", "ops-import-source-field", "ops-import-source"));
for (const button of document.querySelectorAll("[data-close-dialog]")) {
  button.addEventListener("click", () => element(button.dataset.closeDialog).close());
}
window.addEventListener("hashchange", showSection);
setInterval(() => {
  if (!accessToken || document.hidden) return;
  if (activeSection === "visao-geral") void loadOverview({ quiet: true });
  const testPending = queueRows.some(job => job.isTest && ["PENDING", "SENDING"].includes(job.status));
  if (activeSection === "campanhas" && (testPending || ["RUNNING", "SCHEDULED"].includes(campaignDetail?.campaign.status)) && !campaignActionRunning && !queuePaged) {
    void loadCampaignDetail({ quiet: true });
  }
}, 12000);

const savedToken = readToken();
if (savedToken) void login(savedToken);
