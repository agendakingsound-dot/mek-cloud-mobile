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
  PENDING: ["Na fila", "neutral"],
  SENDING: ["Enviando", "warn"],
  SUBMITTED: ["Aceita pela Meta", "good"],
  SENT: ["Enviada", "good"],
  DELIVERED: ["Entregue", "good"],
  READ: ["Lida", "good"],
  FAILED: ["Falhou", "error"],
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

const jobStatuses = ["PENDING", "SENDING", "SUBMITTED", "SENT", "DELIVERED", "READ", "FAILED", "UNCERTAIN", "SKIPPED"];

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
    button.setAttribute("aria-pressed", String(campaign.id === selectedCampaign));
    const label = make("span");
    label.append(make("strong", campaign.name), make("small", audiences[campaign.audience]));
    button.append(label, badge(campaign.status));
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
  renderCampaignControls();
  renderQueue("Carregando a fila…");
  void loadCampaignDetail();
}

function renderCampaignControls() {
  const start = element("ops-campaign-start");
  const pause = element("ops-campaign-pause");
  const { campaign, eligibleContacts } = campaignDetail || {};
  const draft = campaign?.status === "DRAFT";
  const paused = campaign?.status === "PAUSED";
  const blocked = providerNote();
  start.hidden = !draft && !paused;
  start.disabled = campaignActionRunning || Boolean(blocked) || (draft && !(eligibleContacts > 0));
  start.textContent = paused ? "Retomar campanha" : "Iniciar campanha";
  pause.hidden = campaign?.status !== "RUNNING";
  pause.disabled = campaignActionRunning;
  const noteText = draft && eligibleContacts === 0 ? "Nenhum contato deste público tem autorização registrada." : blocked;
  if (!start.hidden && noteText) note(element("ops-campaign-action-status"), noteText, "warn");
  else if (element("ops-campaign-action-status").dataset.tone === "warn") note(element("ops-campaign-action-status"));
}

function renderCampaignDetail() {
  const { campaign, eligibleContacts } = campaignDetail;
  element("ops-campaign-name").textContent = campaign.name;
  const label = [audiences[campaign.audience], `${campaign.templateName} (${campaign.language})`];
  if (eligibleContacts != null) {
    const quantity = eligibleContacts === 1 ? "contato autorizado" : "contatos autorizados";
    label.splice(1, 0, `${displayNumber(eligibleContacts)} ${quantity}`);
  }
  element("ops-campaign-meta").textContent = label.join(" · ");
  const state = element("ops-campaign-state");
  [state.textContent, state.dataset.tone] = statusLabels[campaign.status] || ["Situação desconhecida", "neutral"];
  state.hidden = false;
  const counts = element("ops-campaign-counts");
  counts.replaceChildren(...jobStatuses.filter(status => campaign.counts?.[status] > 0).map(status => {
    const group = make("div");
    group.append(make("dt", statusLabels[status][0]), make("dd", displayNumber(campaign.counts[status])));
    return group;
  }));
  counts.hidden = !counts.childElementCount;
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
    row.append(make("td", String(index + 1).padStart(3, "0")), make("td", formatPhone(job.phone)), status);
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
    if (!existing || existing.status !== result.campaign.status) renderCampaignList();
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
  const statusNode = element("ops-campaign-action-status");
  campaignActionRunning = true;
  renderCampaignControls();
  note(statusNode);
  try {
    let body = {};
    if (action === "start") {
      const { campaign, eligibleContacts } = await api(campaignPath(id));
      if (generation !== accessGeneration || selectedCampaign !== id) return;
      if (campaign.status !== state) {
        await loadCampaignDetail();
        note(statusNode, "A situação da campanha mudou. Confira a fila antes de continuar.");
        return;
      }
      const draft = state === "DRAFT";
      if (draft && !(eligibleContacts > 0)) {
        await loadCampaignDetail();
        return;
      }
      const quantity = eligibleContacts === 1 ? "contato autorizado" : "contatos autorizados";
      const recipientText = draft ? `O público ${audiences[campaign.audience]} tem ${displayNumber(eligibleContacts)} ${quantity}.` : "As mensagens pendentes voltarão a ser processadas.";
      const confirmed = await confirmAction(
        draft ? "Iniciar campanha?" : "Retomar campanha?",
        `Campanha “${campaign.name}”. ${recipientText} Modelo: ${campaign.templateName} (${campaign.language}).`,
        draft ? "Confirmar disparo" : "Retomar disparo",
      );
      if (!confirmed || generation !== accessGeneration || selectedCampaign !== id) return;
      if (draft) body = { expectedAudienceCount: eligibleContacts };
    }
    const { campaign } = await api(campaignPath(id) + "/" + action, { method: "POST", body });
    if (selectedCampaign !== id) return;
    campaigns.set(id, campaign);
    renderCampaignList();
    await loadCampaignDetail();
    if (generation === accessGeneration && selectedCampaign === id) {
      note(statusNode, action === "pause" ? "Fila pausada." : "Disparo iniciado. Acompanhe a fila abaixo.", "good");
    }
  } catch (error) {
    if (selectedCampaign !== id) return;
    if (error.code === "AUDIENCE_CHANGED" || error.code === "EMPTY_AUDIENCE") await loadCampaignDetail();
    report(statusNode, error);
  } finally {
    if (generation === accessGeneration && selectedCampaign === id) {
      campaignActionRunning = false;
      renderCampaignControls();
    }
  }
}

async function saveCampaign(event) {
  event.preventDefault();
  const status = element("ops-campaign-form-status");
  const button = element("ops-campaign-save");
  setBusy(button, true, "Salvando…", "Salvar rascunho");
  note(status);
  try {
    const { campaign } = await api("/api/admin/campaigns", { method: "POST", body: {
      name: element("ops-campaign-form-name").value.trim(),
      audience: element("ops-campaign-form-audience").value,
      templateName: element("ops-campaign-form-template").value.trim(),
      language: element("ops-campaign-form-language").value.trim(),
    } });
    campaigns = new Map([[campaign.id, campaign], ...campaigns]);
    note(element("ops-campaigns-status"));
    element("ops-campaign-dialog").close();
    selectCampaign(campaign.id, true);
  } catch (error) {
    report(status, error);
  } finally {
    setBusy(button, false, "", "Salvar rascunho");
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
element("ops-campaign-new").addEventListener("click", () => openForm("campaign"));
element("ops-campaign-form").addEventListener("submit", saveCampaign);
element("ops-campaign-start").addEventListener("click", () => handleCampaignAction("start"));
element("ops-campaign-pause").addEventListener("click", () => handleCampaignAction("pause"));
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
  if (activeSection === "campanhas" && campaignDetail?.campaign.status === "RUNNING" && !campaignActionRunning && !queuePaged) {
    void loadCampaignDetail({ quiet: true });
  }
}, 12000);

const savedToken = readToken();
if (savedToken) void login(savedToken);
