import { accountCaption, accountHeaders, renderAccountSelect, selectAccount, selectedAccountId } from "./account-selection.js";
import { createQuickReplyMedia } from "./admin-quick-replies.js";

const tokenKey = "mekAdminToken";
const get = (id) => document.getElementById(id);
const state = {
  token: readToken(),
  authorized: false,
  authorizing: false,
  publicStatus: null,
  session: null,
  sessionError: "",
  action: null,
  pairMode: null,
  pairNewNumber: false,
  code: "",
  qr: null,
  accounts: [],
  accountDialog: null,
  accountMaintenance: null,
  accountAction: false,
  aiSettings: null,
};
let accessRevision = 0;
let sessionRequest = 0;
let refreshTask = null;
let accountsPolledAt = 0;
let outboxPolledAt = 0;
let outboxRequest = 0;
let outboxRetry = null;

const quickReplyMedia = createQuickReplyMedia({
  panel: get("accountQuickReplies"),
  dialog: get("quickReplyMediaDialog"),
  onUnauthorized: () => endAccess("O acesso expirou. Entre novamente para gerenciar as respostas rápidas.", "error"),
});

const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const numberFormat = new Intl.NumberFormat("pt-BR");
const pairingMismatch = "O número do WhatsApp diverge do esperado. Pareie com o número indicado ou escolha Substituir número.";
const whatsappStatuses = {
  INITIALIZING: ["Iniciando", "warn", "O serviço está inicializando."],
  CONNECTING: ["Conectando", "warn", "Conectando ao WhatsApp."],
  CONNECTED: ["Conectado", "good", "Pronto para enviar e receber mensagens."],
  DISCONNECTED: ["Desconectado", "neutral", "Use o painel para parear o WhatsApp."],
  DISCONNECTING: ["Desconectando", "warn", "Aguarde o encerramento da sessão."],
  RECONNECTING: ["Reconectando", "warn", "O serviço está tentando reconectar ao WhatsApp."],
  QR: ["Pareamento pendente", "warn", "Aguardando confirmação no celular."],
  PAIRING: ["Pareamento pendente", "warn", "Aguardando confirmação no celular."],
  PAIRING_FAILED: ["Pareamento interrompido", "error", "Gere outro código ou use o QR Code para tentar novamente."],
  WAITING_LOCK: ["Aguardando sessão", "warn", "Aguarde a outra instância liberar a sessão."],
  ACCOUNT_MISMATCH: ["Número divergente", "error", pairingMismatch],
  LOGGED_OUT: ["Sessão encerrada", "neutral", "Faça um novo pareamento para retomar a conexão."],
  DRY_RUN: ["Modo de teste", "warn", "Desative o modo de teste no servidor para usar o WhatsApp."],
  ERROR: ["Falha de conexão", "error", "Confira a sessão do WhatsApp e tente novamente."],
};
const revokedPairingStatuses = new Set([
  "CONNECTED", "DISCONNECTED", "DISCONNECTING", "LOGGED_OUT", "WAITING_LOCK", "DRY_RUN", "ERROR",
]);
const retryablePairingStatuses = new Set(["PAIRING_FAILED", "ACCOUNT_MISMATCH", "RECONNECTING"]);

function readToken() {
  try { return sessionStorage.getItem(tokenKey) || ""; }
  catch { return ""; }
}

function storeToken(token) {
  try {
    if (token) sessionStorage.setItem(tokenKey, token);
    else sessionStorage.removeItem(tokenKey);
  } catch {
    // A página segue autorizada se o navegador bloquear a sessão compartilhada.
  }
}

try { sessionStorage.removeItem("mekPairingCode"); }
catch { /* Uma sessão nova não armazena códigos. */ }

function write(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function notice(id, message, tone = "neutral") {
  const element = get(id);
  write(element, message);
  element.dataset.tone = tone;
  element.hidden = !message;
}

function badge(id, label, tone) {
  const element = get(id);
  write(element, label);
  element.dataset.tone = tone;
}

function formattedPhone(value) {
  const phone = String(value || "");
  const mobile = /^55(\d{2})(\d{5})(\d{4})$/.exec(phone);
  if (mobile) return "+55 (" + mobile[1] + ") " + mobile[2] + "-" + mobile[3];
  const landline = /^55(\d{2})(\d{4})(\d{4})$/.exec(phone);
  if (landline) return "+55 (" + landline[1] + ") " + landline[2] + "-" + landline[3];
  return /^\d{10,15}$/.test(phone) ? "+" + phone : "—";
}

function formattedDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : dateTime.format(date);
}

async function request(url, { token, method = "GET", body } = {}) {
  const headers = { Accept: "application/json", ...accountHeaders(url) };
  if (token) headers.Authorization = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(25000) : undefined,
    });
  } catch {
    throw new Error("A conexão com o painel falhou. Verifique a rede e tente novamente.");
  }
  const data = await response.json().catch(() => ({}));
  if (response.ok) return data;
  const error = new Error(data.message || "Não foi possível concluir a ação. Tente novamente.");
  error.httpStatus = response.status;
  error.code = data.error;
  throw error;
}

function actionError(error) {
  const messages = {
    ADMIN_TOKEN_NOT_CONFIGURED: "Configure o ADMIN_TOKEN no grupo de segredos da Northflank.",
    WHATSAPP_NOT_READY: "O WhatsApp está inicializando. Aguarde e atualize o painel.",
    WHATSAPP_CONNECT_FAILED: "Não foi possível abrir a conexão para parear. Atualize o painel e tente novamente.",
    WHATSAPP_LOGOUT_FAILED: "Não foi possível limpar a sessão. Atualize o painel e tente novamente.",
    PAIRING_CODE_FAILED: "Falha ao gerar o código. Tente novamente ou use o QR Code.",
    PAIRING_NOT_READY: "O pareamento está inicializando. Tente gerar outro código ou use o QR Code.",
    PAIRING_PHONE_MISMATCH: pairingMismatch,
    WHATSAPP_ACCOUNT_MISMATCH: pairingMismatch,
    UNAUTHORIZED: "Entre novamente com o token administrativo.",
  };
  return messages[error.code] || error.message;
}

function resetPairing({ keepQrMode = false } = {}) {
  state.pairMode = keepQrMode && state.pairMode === "qr" ? "qr" : null;
  state.code = "";
  state.qr = null;
  write(get("pairingCode"), "");
  get("pairingBox").hidden = true;
  get("qrPanel").hidden = true;
  get("qrImage").removeAttribute("src");
}

function renderAccess() {
  const configured = state.publicStatus?.adminConfigured !== false;
  get("adminForm").hidden = state.authorized;
  get("accessActive").hidden = !state.authorized;
  get("topbarAccess").hidden = !state.authorized;
  get("whatsappLocked").hidden = state.authorized;
  get("sessionPanel").hidden = !state.authorized;
  get("accountPanel").hidden = !state.authorized;
  get("adminToken").disabled = !configured || state.authorizing;
  get("saveToken").disabled = !configured || state.authorizing;
  write(get("saveToken"), state.authorizing ? "Acessando…" : "Entrar no painel");
}

function renderPublic() {
  const info = state.publicStatus;
  if (!info) {
    badge("engineStatus", "Indisponível", "error");
    badge("databaseStatus", "Sem resposta", "neutral");
    badge("whatsappStatus", "Sem resposta", "neutral");
    write(get("whatsappStatusDetail"), "Atualize para consultar a sessão.");
    write(get("engineStatusDetail"), "Verifique a conexão com o serviço.");
    return;
  }
  const engineOnline = info.engine?.status === "ONLINE";
  badge("engineStatus", engineOnline ? "Em operação" : "Indisponível", engineOnline ? "good" : "error");
  write(get("engineStatusDetail"), info.version ? "Versão " + info.version : "Motor de envio e recebimento");
  badge("databaseStatus", info.database?.connected ? "Conectado" : "Indisponível", info.database?.connected ? "good" : "error");
  write(get("databaseStatusDetail"), info.database?.connected ? "Histórico e dados da sessão" : "Aguarde a conexão com o banco.");
  const whatsapp = state.authorized ? state.session || activeAccount() : info.whatsapp;
  const [label, tone, detail] = whatsappStatuses[whatsapp?.status] ||
    (whatsapp?.connected ? whatsappStatuses.CONNECTED : ["Indisponível", "neutral", "Atualize para consultar a sessão."]);
  badge("whatsappStatus", label, tone);
  write(get("whatsappStatusDetail"), detail);
  const updated = formattedDate(info.timestamp);
  get("lastUpdated").hidden = !updated;
  write(get("lastUpdated"), updated ? "Atualizado em " + updated : "");
  if (info.adminConfigured === false) {
    notice("systemNotice", "Configure o ADMIN_TOKEN no grupo de segredos da Northflank para habilitar o acesso ao painel.", "warn");
  } else {
    notice("systemNotice", "");
  }
}

function sessionBlocked() {
  return !state.authorized || !state.session || state.action || state.accountAction ||
    state.session.dryRun || ["DRY_RUN", "WAITING_LOCK", "DISCONNECTING"].includes(state.session.status);
}

function canPair() {
  return !sessionBlocked() && !state.session.connected;
}

function canReconnect() {
  const account = activeAccount();
  return !sessionBlocked() && Boolean(account?.phone) && (!state.session.connected || Boolean(account.pendingPhone));
}

function renderSession() {
  const session = state.session;
  if (!state.authorized) return;
  const account = activeAccount();
  const available = Boolean(session);
  const connected = Boolean(session?.connected);
  if (connected) state.pairNewNumber = false;
  renderPublic();
  renderAccountDetails();
  const pairingVisible = available && !connected && !session.dryRun && ![
    "DRY_RUN", "WAITING_LOCK", "DISCONNECTING",
  ].includes(session.status);

  get("pairingControls").hidden = !pairingVisible;
  get("pairingButton").disabled = !canPair();
  get("connectButton").disabled = !canPair();
  get("reconnectButton").disabled = !canReconnect();
  const otherNumber = get("otherNumberButton");
  otherNumber.hidden = !pairingVisible || !account?.phone;
  otherNumber.disabled = !canPair();
  get("logoutButton").disabled = Boolean(sessionBlocked());
  get("sessionActions").hidden = !available || session.dryRun || session.status === "DRY_RUN";

  const field = get("phoneNumber");
  if (available) {
    const pairingPhone = session.pairingPhone || account?.pendingPhone || account?.phone;
    field.readOnly = !state.pairNewNumber && Boolean(pairingPhone);
    if (field.readOnly) field.value = "+" + pairingPhone;
  }

  get("sessionDetails").hidden = !connected;
  write(get("linkedPhone"), formattedPhone(session?.phone));
  get("linkedNameRow").hidden = !session?.displayName;
  write(get("linkedName"), session?.displayName || "");
  const lastConnected = formattedDate(session?.lastConnectedAt);
  get("lastConnectedRow").hidden = !lastConnected;
  write(get("lastConnected"), lastConnected);

  const [, tone, detail] = whatsappStatuses[session?.status] || [];
  const mismatched = session?.status === "ACCOUNT_MISMATCH" ||
    (session?.status === "PAIRING_FAILED" && /MISMATCH/.test(session.lastDisconnectReason || ""));
  const pairingNotice = mismatched
    ? state.pairNewNumber ? "Confira o número informado e tente parear novamente." : pairingMismatch
    : detail;
  notice("sessionNotice", state.sessionError || (!connected ? pairingNotice : "") || "",
    state.sessionError || mismatched ? "error" : tone);

  if (connected && state.pairMode) notice("message", "");
  if (!available || revokedPairingStatuses.has(session.status)) {
    resetPairing();
  } else if (retryablePairingStatuses.has(session.status) && state.pairMode === "code") {
    resetPairing();
  }
}

function endAccess(message, tone = "neutral") {
  accessRevision += 1;
  state.token = "";
  state.authorized = false;
  state.session = null;
  state.sessionError = "";
  state.pairNewNumber = false;
  state.accounts = [];
  state.aiSettings = null;
  state.accountMaintenance = null;
  quickReplyMedia.setContext(null);
  accountsPolledAt = 0;
  outboxPolledAt = 0;
  outboxRetry = null;
  for (const id of ["accountDialog", "accountMaintenanceDialog", "aiDialog", "logoutDialog"]) {
    if (get(id).open) get(id).close();
  }
  get("accountSelect").replaceChildren();
  renderAccountStatuses();
  get("outboxFailures").open = false;
  renderOutboxFailures([]);
  notice("outboxNotice", "");
  get("accountDetails").hidden = true;
  get("accountReplacementHint").hidden = true;
  write(get("accountPendingPhone"), "");
  storeToken("");
  resetPairing();
  get("adminToken").value = "";
  get("phoneNumber").value = "";
  get("phoneNumber").readOnly = false;
  write(get("linkedPhone"), "—");
  write(get("linkedName"), "");
  write(get("lastConnected"), "");
  notice("message", "");
  notice("accessNotice", message, tone);
  renderAccess();
}

async function authorize(token) {
  if (!token || state.authorizing) return;
  state.authorizing = true;
  renderAccess();
  notice("accessNotice", "");
  try {
    const access = await request("/api/admin/verify", { token });
    if (!access.ok) throw new Error("O painel não confirmou o acesso. Tente novamente.");
    accessRevision += 1;
    state.token = token;
    state.authorized = true;
    storeToken(token);
    get("adminToken").value = "";
  } catch (error) {
    if (error.httpStatus === 401) {
      endAccess("O token administrativo é inválido. Confira o valor na Northflank.", "error");
    } else {
      notice("accessNotice", actionError(error), "error");
    }
  } finally {
    state.authorizing = false;
    renderAccess();
  }
  if (state.authorized) {
    await refreshAccounts();
    await refreshSession();
  }
}

async function refreshPublic() {
  try {
    state.publicStatus = await request("/api/status");
  } catch {
    state.publicStatus = null;
    notice("systemNotice", "O serviço não respondeu. Use Atualizar status para tentar novamente.", "warn");
  }
  renderPublic();
  renderAccess();
}

async function refreshSession() {
  if (!state.authorized) return;
  const revision = accessRevision;
  const sequence = ++sessionRequest;
  const token = state.token;
  const current = () => revision === accessRevision && sequence === sessionRequest;
  let sessionLoaded = false;
  try {
    const session = await request("/api/whatsapp/admin-status", { token });
    if (!current()) return;
    sessionLoaded = true;
    state.session = session;
    state.sessionError = "";
    renderSession();
    const pendingPhone = activeAccount()?.pendingPhone;
    if (session.connected && pendingPhone && session.phone === pendingPhone) {
      await refreshAccounts();
      if (!current()) return;
      if (activeAccount()?.phone === pendingPhone && !activeAccount()?.pendingPhone) {
        notice("accountNotice", "Número vinculado ao WhatsApp.");
      }
      renderSession();
    }
    if (state.pairMode !== "qr" || session.connected) {
      state.qr = null;
      get("qrPanel").hidden = true;
      get("qrImage").removeAttribute("src");
      return;
    }
    if (session.qrAvailable && state.qr?.generatedAt && state.qr.generatedAt === session.qrGeneratedAt) return;
    const result = await request("/api/whatsapp/qr", { token });
    if (!current() || state.pairMode !== "qr") return;
    if (result.available && /^data:image\/png;base64,/.test(result.dataUrl || "")) {
      state.qr = result;
      get("qrImage").src = result.dataUrl;
      get("qrPanel").hidden = false;
      if (!state.action) notice("message", "");
    } else {
      state.qr = null;
      get("qrPanel").hidden = true;
      get("qrImage").removeAttribute("src");
    }
  } catch (error) {
    if (!current()) return;
    if (error.httpStatus === 401) {
      endAccess("O acesso expirou. Entre novamente para gerenciar o WhatsApp.", "error");
      return;
    }
    if (sessionLoaded) {
      state.sessionError = "Falha ao consultar o QR Code. Tente novamente.";
      resetPairing({ keepQrMode: true });
    } else {
      state.session = null;
      state.sessionError = actionError(error);
      resetPairing();
    }
    renderSession();
  }
}

function refresh({ force = false } = {}) {
  if (state.authorized) {
    const now = Date.now();
    if (force || now - accountsPolledAt >= 15000) void refreshAccounts();
    if (!outboxRetry && get("outboxFailures").open && (force || now - outboxPolledAt >= 30000)) void refreshOutboxFailures();
  }
  if (refreshTask) return refreshTask;
  const button = get("refreshButton");
  button.disabled = true;
  refreshTask = Promise.all([refreshPublic(), refreshSession()]).finally(() => {
    refreshTask = null;
    button.disabled = false;
  });
  return refreshTask;
}

function activeAccount() {
  return state.accounts.find(account => account.id === selectedAccountId());
}

function renderAccountStatuses() {
  const list = get("accountStatuses");
  const selected = selectedAccountId();
  const entries = state.accounts.map(account => {
    const current = account.id === selected && state.session ? state.session : account;
    let status = ["Offline", "neutral"];
    if (current.connected) status = ["Conectada", "good"];
    else if (["INITIALIZING", "CONNECTING", "RECONNECTING"].includes(current.status)) status = ["Reconectando", "warn"];
    else if (["ERROR", "ACCOUNT_MISMATCH", "PAIRING_FAILED"].includes(current.status)) status = ["Erro", "error"];
    const item = document.createElement("li");
    const caption = document.createElement("span");
    caption.textContent = accountCaption(account);
    const badge = document.createElement("span");
    badge.className = "admin-badge";
    [badge.textContent, badge.dataset.tone] = status;
    item.append(caption, badge);
    return item;
  });
  list.replaceChildren(...entries);
  list.hidden = entries.length === 0;
}

function renderOutboxFailures(messages) {
  const list = get("outboxMessages");
  const caption = id => accountCaption(state.accounts.find(account => account.id === id)) || "Conta " + id;
  const entries = messages.slice(0, 5).map(message => {
    const row = document.createElement("li");
    const label = document.createElement("strong");
    const uncertain = ["UNCERTAIN", "SEND_UNCONFIRMED"].includes(message.status);
    const status = uncertain ? "Envio sem confirmação" : "Falha no envio";
    label.textContent = message.error_code ? status + " · " + message.error_code : status;
    const details = document.createElement("p");
    const originId = message.dispatch_original_account_id || message.account_id;
    const route = originId && message.account_id && originId !== message.account_id
      ? caption(originId) + " → " + caption(message.account_id) : originId ? caption(originId) : "";
    const attempts = Number(message.dispatch_attempts);
    details.textContent = [route, Number.isInteger(attempts) ? numberFormat.format(attempts) +
      (attempts === 1 ? " tentativa" : " tentativas") : "", formattedDate(message.updated_at),
      message.id ? "Mensagem #" + message.id : ""].filter(Boolean).join(" · ");
    row.append(label, details);
    if (message.status === "FAILED" && ["RETRY_EXHAUSTED", "CTA_RETRY_EXHAUSTED"].includes(message.error_code) && message.id) {
      const button = document.createElement("button");
      button.className = "button button-secondary";
      button.type = "button";
      button.dataset.outboxRetry = "";
      button.textContent = "Retentar";
      button.setAttribute("aria-label", "Retentar mensagem " + message.id);
      button.disabled = Boolean(outboxRetry);
      button.addEventListener("click", () => { void retryOutboxFailure(message.id); });
      row.append(button);
    }
    return row;
  });
  list.replaceChildren(...entries);
  list.hidden = entries.length === 0;
}

async function refreshOutboxFailures(successMessage = "") {
  if (!state.authorized) return;
  outboxPolledAt = Date.now();
  const revision = accessRevision;
  const sequence = ++outboxRequest;
  const current = () => revision === accessRevision && sequence === outboxRequest && state.authorized;
  if (get("outboxMessages").hidden) notice("outboxNotice", "Consultando falhas de envio…");
  try {
    const { messages } = await request("/api/admin/outbox/failures", { token: state.token });
    if (!current()) return;
    renderOutboxFailures(messages);
    notice("outboxNotice", successMessage || (messages.length ? "" : "Nenhuma falha recente."));
  } catch {
    if (current()) notice("outboxNotice", "Não foi possível consultar as falhas de envio. Use Atualizar status para tentar novamente.", "error");
  }
}

async function retryOutboxFailure(id) {
  if (!state.authorized || outboxRetry) return;
  const retry = {};
  const token = state.token;
  outboxRetry = retry;
  outboxRequest += 1;
  const buttons = get("outboxMessages").querySelectorAll("[data-outbox-retry]");
  for (const button of buttons) button.disabled = true;
  notice("outboxNotice", "Solicitando nova tentativa…");
  try {
    await request("/api/admin/outbox/" + encodeURIComponent(id) + "/retry", { token, method: "POST", body: {} });
    if (outboxRetry !== retry) return;
    get("outboxFailures").querySelector("summary").focus();
    await refreshOutboxFailures("Mensagem recolocada na fila de envio.");
  } catch (error) {
    if (outboxRetry !== retry) return;
    if (error.code === "RETRY_NOT_AVAILABLE") {
      await refreshOutboxFailures("A mensagem já não está disponível para nova tentativa.");
    } else {
      notice("outboxNotice", "Não foi possível solicitar nova tentativa. Atualize o status antes de retentar.", "error");
    }
  } finally {
    if (outboxRetry === retry) {
      outboxRetry = null;
      for (const button of get("outboxMessages").querySelectorAll("[data-outbox-retry]")) button.disabled = false;
    }
  }
}

function renderAccountDetails() {
  const account = activeAccount();
  quickReplyMedia.setContext(state.authorized && account?.provider === "BAILEYS"
    ? { id: account.id, caption: accountCaption(account), token: state.token }
    : null);
  const updating = state.accountAction || Boolean(state.action);
  get("accountSelect").disabled = updating || !state.accounts.length;
  get("accountNew").disabled = updating;
  get("accountReplace").disabled = updating || !account;
  get("accountAi").disabled = updating || !account;
  get("accountArchiveChats").disabled = updating || !account;
  get("accountDelete").disabled = updating || account?.provider !== "BAILEYS";
  get("accountDetails").hidden = !account;
  get("accountReplacementHint").hidden = !account?.pendingPhone || !account.phone;
  renderAccountStatuses();
  if (!account) return;
  const sessionStatus = state.session?.status || account.status;
  write(get("accountPhone"), account.phone ? formattedPhone(account.phone) : "Aguardando vínculo");
  get("accountPendingPhoneRow").hidden = !account.pendingPhone;
  write(get("accountPendingPhone"), account.pendingPhone ? formattedPhone(account.pendingPhone) : "");
  write(get("accountConnection"), whatsappStatuses[sessionStatus]?.[0] ||
    (account.connected ? "Conectado" : "Desconectado"));
  for (const [id, key] of [["accountChats", "conversations"], ["accountCustomers", "customers"], ["accountLabels", "labels"]]) {
    const value = account.metrics?.[key];
    write(get(id), Number.isFinite(value) ? numberFormat.format(value) : "—");
  }
}

async function refreshAccounts() {
  accountsPolledAt = Date.now();
  const revision = accessRevision;
  try {
    const { accounts } = await request("/api/admin/accounts", { token: state.token });
    if (revision !== accessRevision || !state.authorized) return false;
    state.accounts = accounts;
    renderAccountSelect(get("accountSelect"), state.accounts);
    renderAccountDetails();
    return true;
  } catch (error) {
    if (revision === accessRevision && state.authorized) {
      notice("accountNotice", actionError(error), "error");
    }
    return false;
  }
}

function resetAccountSession() {
  accessRevision += 1;
  state.session = null;
  state.sessionError = "";
  state.pairNewNumber = false;
  get("phoneNumber").value = "";
  get("phoneNumber").readOnly = false;
  notice("sessionNotice", "");
  notice("message", "");
  resetPairing();
  renderSession();
}

function openAccountDialog(kind) {
  if (state.accountAction || state.action || !state.authorized) return;
  state.accountDialog = kind;
  get("accountForm").reset();
  const replacing = kind === "replace";
  get("accountNameField").hidden = replacing;
  get("accountNameInput").required = !replacing;
  write(get("accountDialogTitle"), replacing ? "Substituir número" : "Nova conta");
  write(get("accountSave"), replacing ? "Vincular novo número" : "Vincular");
  write(get("accountDialogHint"), replacing
    ? "Confirme o pareamento no celular para concluir a troca de número da conta " + activeAccount().name + "."
    : "");
  get("accountDialogHint").hidden = !replacing;
  notice("accountFormNotice", "");
  get("accountDialog").showModal();
  get(replacing ? "accountPhoneInput" : "accountNameInput").focus();
}

function openAccountMaintenance(deleting) {
  const account = activeAccount();
  if (!state.authorized || state.accountAction || state.action || !account) return;
  const title = deleting ? "Excluir conta" : "Arquivar conversas";
  state.accountMaintenance = { id: account.id, deleting };
  get("accountMaintenanceForm").reset();
  write(get("accountMaintenanceTitle"), title);
  write(get("accountMaintenanceTarget"), accountCaption(account) + " · " + formattedPhone(account.phone || account.pendingPhone));
  write(get("accountMaintenanceHelp"), deleting
    ? "A conta sairá da operação e sua sessão será encerrada. Histórico, Clientes e dados associados ficam preservados."
    : "As conversas elegíveis vão para Arquivadas. Conversas compartilhadas com outras contas ativas ficam na caixa.");
  get("accountMaintenanceArchiveOption").hidden = !deleting;
  write(get("accountMaintenanceSubmit"), title);
  notice("accountMaintenanceNotice", "");
  get("accountMaintenanceDialog").showModal();
}

async function submitAccountMaintenance(event) {
  event.preventDefault();
  const action = state.accountMaintenance;
  if (!state.authorized || state.accountAction || !action || !get("accountMaintenanceConfirm").checked) return;
  const revision = accessRevision;
  const { id, deleting } = action;
  const path = "/api/admin/accounts/" + encodeURIComponent(id);
  state.accountAction = true;
  get("accountMaintenanceSubmit").disabled = true;
  get("accountMaintenanceCancel").disabled = true;
  renderAccountDetails();
  try {
    const { archivedCount } = await request(deleting ? path : path + "/archive-conversations", {
      method: deleting ? "DELETE" : "POST", token: state.token,
      body: { confirmAccountId: id, archiveConversations: get("accountMaintenanceArchiveFirst").checked },
    });
    if (revision !== accessRevision) return;
    get("accountMaintenanceDialog").close();
    if (deleting) {
      state.accounts = state.accounts.filter(account => account.id !== id);
      renderAccountSelect(get("accountSelect"), state.accounts);
      resetAccountSession();
      if (state.accounts.length) void refreshSession();
    }
    notice("accountNotice", (deleting ? "Conta excluída da operação. " : "") +
      (archivedCount ? numberFormat.format(archivedCount) + " conversa(s) arquivada(s)." : "Nenhuma conversa nova arquivada."));
    await refreshAccounts();
  } catch (error) {
    if (revision === accessRevision) notice("accountMaintenanceNotice", actionError(error), "error");
  } finally {
    state.accountAction = false;
    get("accountMaintenanceSubmit").disabled = false;
    get("accountMaintenanceCancel").disabled = false;
    renderAccountDetails();
  }
}

const aiFields = { objective: "aiObjective", personality: "aiPersonality", prompt: "aiPrompt", rules: "aiRules", context: "aiContext" };

async function openAiProfile() {
  if (state.accountAction || state.action || !activeAccount()) return;
  const revision = accessRevision;
  const account = activeAccount();
  state.accountAction = true;
  renderAccountDetails();
  try {
    const { settings, aiProfile } = await request("/api/admin/accounts/" + encodeURIComponent(account.id) + "/settings", {
      token: state.token,
    });
    if (revision !== accessRevision) return;
    state.aiSettings = settings || {};
    get("aiForm").reset();
    write(get("aiAccount"), account.name);
    get("aiEnabled").checked = aiProfile?.enabled === true;
    get("mirrorWhatsAppLabels").checked = settings?.mirrorWhatsAppLabels !== false;
    for (const [name, id] of Object.entries(aiFields)) get(id).value = aiProfile?.[name] || "";
    notice("aiNotice", "");
    get("aiDialog").showModal();
  } catch (error) {
    if (revision === accessRevision) notice("accountNotice", actionError(error), "error");
  } finally {
    state.accountAction = false;
    renderAccountDetails();
  }
}

async function perform(action, task) {
  if (sessionBlocked()) return;
  state.action = action;
  renderSession();
  const revision = accessRevision;
  try {
    await task(() => revision === accessRevision);
  } catch (error) {
    if (revision === accessRevision && error.httpStatus === 401) {
      endAccess("O acesso expirou. Entre novamente para continuar.", "error");
    } else if (revision === accessRevision) {
      notice("message", actionError(error), "error");
      if (action === "code" || action === "qr") await refreshSession();
    }
  } finally {
    state.action = null;
    renderSession();
  }
}

get("adminForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const token = get("adminToken").value.trim();
  if (token) void authorize(token);
  else notice("accessNotice", "Informe o token administrativo.", "error");
});

get("signOut").addEventListener("click", () => {
  endAccess("Você saiu do painel.");
  get("adminToken").focus();
});
get("refreshButton").addEventListener("click", () => { void refresh({ force: true }); });
get("outboxFailures").addEventListener("toggle", (event) => {
  if (event.currentTarget.open && !outboxRetry) void refreshOutboxFailures();
});

get("accountSelect").addEventListener("change", () => {
  selectAccount(get("accountSelect").value);
  resetAccountSession();
  notice("accountNotice", "");
  void refreshSession();
});
get("accountNew").addEventListener("click", () => openAccountDialog("create"));
get("accountReplace").addEventListener("click", () => openAccountDialog("replace"));
get("accountArchiveChats").addEventListener("click", () => openAccountMaintenance(false));
get("accountDelete").addEventListener("click", () => openAccountMaintenance(true));
get("accountMaintenanceCancel").addEventListener("click", () => get("accountMaintenanceDialog").close());
get("accountMaintenanceDialog").addEventListener("cancel", event => {
  if (state.accountAction) event.preventDefault();
});
get("accountMaintenanceForm").addEventListener("submit", submitAccountMaintenance);
get("accountCancel").addEventListener("click", () => get("accountDialog").close());
get("accountDialog").addEventListener("cancel", (event) => {
  if (state.accountAction) event.preventDefault();
});
get("accountForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (state.accountAction || !state.authorized) return;
  const revision = accessRevision;
  const replacing = state.accountDialog === "replace";
  const path = replacing ? "/api/admin/accounts/" + encodeURIComponent(selectedAccountId()) + "/replace-number" : "/api/admin/accounts";
  const phone = get("accountPhoneInput").value.trim();
  const body = replacing ? { phone } : { phone, name: get("accountNameInput").value.trim() };
  state.accountAction = true;
  get("accountSave").disabled = true;
  get("accountCancel").disabled = true;
  renderAccountDetails();
  let pairingAccountId;
  try {
    const { account } = await request(path, { token: state.token, method: "POST", body });
    if (revision !== accessRevision) return;
    selectAccount(account.id);
    if (!state.accounts.some(item => item.id === account.id)) state.accounts.push(account);
    else state.accounts = state.accounts.map(item => item.id === account.id ? account : item);
    renderAccountSelect(get("accountSelect"), state.accounts);
    get("accountDialog").close();
    resetAccountSession();
    pairingAccountId = account.id;
    notice("accountNotice", replacing
      ? "Troca iniciada. Gere um código ou use o QR Code para vincular o novo número."
      : "Conta criada. Gere um código ou use o QR Code para vincular o aparelho.");
    await Promise.all([refreshAccounts(), refreshSession()]);
  } catch (error) {
    if (revision === accessRevision) notice("accountFormNotice", actionError(error), "error");
  } finally {
    state.accountAction = false;
    get("accountSave").disabled = false;
    get("accountCancel").disabled = false;
    renderAccountDetails();
    renderSession();
    if (state.authorized && selectedAccountId() === pairingAccountId && !get("pairingControls").hidden) {
      get("pairingHeading").focus();
    }
  }
});

get("accountAi").addEventListener("click", () => void openAiProfile());
get("aiCancel").addEventListener("click", () => get("aiDialog").close());
get("aiForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (state.accountAction || !state.authorized) return;
  const revision = accessRevision;
  const path = "/api/admin/accounts/" + encodeURIComponent(selectedAccountId()) + "/settings";
  const aiProfile = { enabled: get("aiEnabled").checked };
  for (const [name, id] of Object.entries(aiFields)) aiProfile[name] = get(id).value.trim();
  state.accountAction = true;
  get("aiSave").disabled = true;
  get("aiCancel").disabled = true;
  renderAccountDetails();
  try {
    const settings = { ...state.aiSettings, mirrorWhatsAppLabels: get("mirrorWhatsAppLabels").checked };
    await request(path, { token: state.token, method: "PUT", body: { settings, aiProfile } });
    if (revision !== accessRevision) return;
    get("aiDialog").close();
    notice("accountNotice", "Perfil de IA salvo.");
  } catch (error) {
    if (revision === accessRevision) notice("aiNotice", actionError(error), "error");
  } finally {
    state.accountAction = false;
    get("aiSave").disabled = false;
    get("aiCancel").disabled = false;
    renderAccountDetails();
  }
});

async function preparePairingNumber(phone, current) {
  if (!state.pairNewNumber) return;
  if (!phone) throw new Error("Informe o número do WhatsApp.");
  const id = selectedAccountId();
  const { account } = await request("/api/admin/accounts/" + encodeURIComponent(id) + "/replace-number", {
    token: state.token, method: "POST", body: { phone },
  });
  if (!current()) return;
  sessionRequest += 1;
  state.accounts = state.accounts.map(item => item.id === id ? account : item);
}

get("otherNumberButton").addEventListener("click", () => {
  if (!canPair() || !activeAccount()?.phone) return;
  state.pairNewNumber = true;
  resetPairing();
  notice("message", "");
  const field = get("phoneNumber");
  field.value = "";
  renderSession();
  field.focus();
});

get("pairingForm").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!canPair()) return;
  const phoneNumber = get("phoneNumber").value.trim();
  if (!phoneNumber) {
    notice("message", "Informe o número do WhatsApp.", "error");
    return;
  }
  void perform("code", async (current) => {
    resetPairing();
    notice("message", "Gerando código de pareamento…");
    await preparePairingNumber(phoneNumber, current);
    if (!current()) return;
    const result = await request("/api/whatsapp/pairing-code", {
      token: state.token, method: "POST", body: { phoneNumber },
    });
    if (!current()) return;
    const code = String(result.code || "").replace(/-/g, "").toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(code)) throw new Error("O serviço não retornou um código válido. Tente novamente.");
    state.session = { ...state.session, status: "PAIRING" };
    state.pairMode = "code";
    state.code = code;
    write(get("pairingCode"), code.slice(0, 4) + "-" + code.slice(4));
    get("pairingBox").hidden = false;
    notice("message", "Use o código no WhatsApp antes que ele expire.");
    await refreshSession();
  });
});

get("copyPairingCode").addEventListener("click", async () => {
  const code = state.code;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    if (state.code === code) notice("message", "Código copiado.");
  } catch {
    if (state.code === code) {
      get("pairingCode").focus();
      notice("message", "Selecione o código mostrado e copie manualmente.", "warn");
    }
  }
});

get("connectButton").addEventListener("click", () => {
  if (!canPair()) return;
  const phoneNumber = get("phoneNumber").value.trim();
  const replacing = state.pairNewNumber;
  void perform("qr", async (current) => {
    resetPairing();
    notice("message", "Preparando QR Code…");
    await preparePairingNumber(phoneNumber, current);
    if (!current()) return;
    const session = await request("/api/whatsapp/connect", {
      token: state.token, method: "POST", body: replacing ? { phoneNumber } : undefined,
    });
    if (!current()) return;
    state.session = session;
    state.pairMode = "qr";
    await refreshSession();
    if (current() && state.pairMode === "qr" && !state.qr) {
      notice("message", "O QR Code aparecerá quando estiver disponível.");
    } else if (state.qr) {
      notice("message", "");
    }
  });
});

get("reconnectButton").addEventListener("click", () => {
  if (!canReconnect()) return;
  const account = activeAccount();
  void perform("reconnect", async (current) => {
    state.pairNewNumber = false;
    resetPairing();
    notice("message", "Solicitando reconexão…");
    const session = await request("/api/whatsapp/connect", {
      token: state.token,
      method: "POST",
      body: { reconnect: true },
    });
    if (!current()) return;
    state.session = session;
    await refreshAccounts();
    if (!current()) return;
    await refreshSession();
    if (!current()) return;
    const message = state.session?.connected
      ? "WhatsApp conectado."
      : "Reconexão solicitada. Acompanhe o status da sessão.";
    notice("message", message);
    if (account.pendingPhone && !activeAccount()?.pendingPhone) {
      notice("accountNotice", "Troca de número cancelada.");
    }
  });
});

const logoutDialog = get("logoutDialog");
get("logoutButton").addEventListener("click", () => {
  if (sessionBlocked()) return;
  if (typeof logoutDialog.showModal === "function") {
    logoutDialog.returnValue = "cancel";
    logoutDialog.showModal();
    return;
  }
  if (window.confirm("Apagar a sessão e desconectar o WhatsApp?")) disconnectWhatsApp();
});
logoutDialog.addEventListener("close", () => {
  if (logoutDialog.returnValue === "disconnect") disconnectWhatsApp();
});

function disconnectWhatsApp() {
  void perform("logout", async (current) => {
    resetPairing();
    notice("message", "Limpando a sessão do WhatsApp…");
    const session = await request("/api/whatsapp/logout", { token: state.token, method: "POST" });
    if (!current()) return;
    sessionRequest += 1;
    state.pairNewNumber = false;
    state.session = session;
    notice("message", "Sessão do WhatsApp removida.");
    await refresh();
  });
}

async function start() {
  renderAccess();
  await Promise.all([refreshPublic(), authorize(state.token)]);
  const poll = async () => {
    if (!document.hidden) await refresh();
    setTimeout(poll, 4500);
  };
  setTimeout(poll, 4500);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
void start();
