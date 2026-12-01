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
  code: "",
  qr: null,
};
let accessRevision = 0;
let sessionRequest = 0;
let refreshTask = null;

const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const whatsappStatuses = {
  INITIALIZING: ["Iniciando", "warn", "O serviço está inicializando."],
  CONNECTING: ["Conectando", "warn", "Conectando ao WhatsApp."],
  CONNECTED: ["Conectado", "good", "Pronto para enviar e receber mensagens."],
  DISCONNECTED: ["Desconectado", "neutral", "Use o painel para parear o WhatsApp."],
  DISCONNECTING: ["Desconectando", "warn", "Aguarde o encerramento da sessão."],
  RECONNECTING: ["Reconectando", "warn", "O serviço está tentando reconectar ao WhatsApp."],
  QR: ["Pareamento pendente", "warn", "Aguardando confirmação no celular."],
  WAITING_LOCK: ["Aguardando sessão", "warn", "Aguarde a outra instância liberar a sessão."],
  ACCOUNT_MISMATCH: ["Número divergente", "error", "Confira a conta cadastrada ou limpe a sessão para iniciar um novo pareamento."],
  LOGGED_OUT: ["Sessão encerrada", "neutral", "Faça um novo pareamento para retomar a conexão."],
  DRY_RUN: ["Modo de teste", "warn", "Desative o modo de teste no servidor para usar o WhatsApp."],
  ERROR: ["Falha de conexão", "error", "Confira a sessão do WhatsApp e tente novamente."],
};
const revokedPairingStatuses = new Set([
  "CONNECTED", "DISCONNECTED", "DISCONNECTING", "LOGGED_OUT", "WAITING_LOCK", "ACCOUNT_MISMATCH", "DRY_RUN", "ERROR",
]);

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
  const headers = { Accept: "application/json" };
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
    PAIRING_CODE_FAILED: "Não foi possível gerar o código. Aguarde alguns instantes e tente novamente.",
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
  const [label, tone, detail] = whatsappStatuses[info.whatsapp?.status] ||
    (info.whatsapp?.connected ? whatsappStatuses.CONNECTED : ["Indisponível", "neutral", "Atualize para consultar a sessão."]);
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
  return !state.authorized || !state.session || state.action ||
    state.session.dryRun || ["DRY_RUN", "WAITING_LOCK", "DISCONNECTING"].includes(state.session.status);
}

function canPair() {
  return !sessionBlocked() && !state.session.connected && state.session.status !== "ACCOUNT_MISMATCH";
}

function renderSession() {
  const session = state.session;
  if (!state.authorized) return;
  const available = Boolean(session);
  const connected = Boolean(session?.connected);
  const pairingVisible = available && !connected && !session.dryRun && ![
    "DRY_RUN", "ACCOUNT_MISMATCH", "WAITING_LOCK", "DISCONNECTING",
  ].includes(session.status);

  get("pairingControls").hidden = !pairingVisible;
  get("pairingButton").disabled = !canPair();
  get("connectButton").disabled = !canPair();
  get("logoutButton").disabled = Boolean(sessionBlocked());
  get("sessionActions").hidden = !available || session.dryRun || session.status === "DRY_RUN";
  write(get("logoutButton"), connected ? "Desconectar WhatsApp" : "Limpar sessão do WhatsApp");

  const field = get("phoneNumber");
  if (available) {
    field.readOnly = Boolean(session.pairingPhone);
    if (session.pairingPhone) field.value = "+" + session.pairingPhone;
  }

  get("sessionDetails").hidden = !connected;
  write(get("linkedPhone"), formattedPhone(session?.phone));
  get("linkedNameRow").hidden = !session?.displayName;
  write(get("linkedName"), session?.displayName || "");
  const lastConnected = formattedDate(session?.lastConnectedAt);
  get("lastConnectedRow").hidden = !lastConnected;
  write(get("lastConnected"), lastConnected);

  const status = whatsappStatuses[session?.status];
  const [, tone, detail] = status || [];
  notice("sessionNotice", state.sessionError || (!connected ? detail : "") || "", state.sessionError ? "error" : tone);

  if (connected && state.pairMode) notice("message", "");
  if (!available || revokedPairingStatuses.has(session.status)) {
    resetPairing();
  } else if (session.status === "RECONNECTING") {
    resetPairing({ keepQrMode: true });
  }
}

function endAccess(message, tone = "neutral") {
  accessRevision += 1;
  state.token = "";
  state.authorized = false;
  state.session = null;
  state.sessionError = "";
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
  if (state.authorized) await refreshSession();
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
  try {
    const session = await request("/api/whatsapp/admin-status", { token });
    if (!current()) return;
    state.session = session;
    state.sessionError = "";
    renderSession();
    if (state.pairMode !== "qr" || !session.qrAvailable || session.connected) {
      state.qr = null;
      get("qrPanel").hidden = true;
      get("qrImage").removeAttribute("src");
      return;
    }
    if (state.qr?.generatedAt && state.qr.generatedAt === session.qrGeneratedAt) return;
    const result = await request("/api/whatsapp/qr", { token });
    if (!current() || state.pairMode !== "qr") return;
    if (result.available && /^data:image\/png;base64,/.test(result.dataUrl || "")) {
      state.qr = result;
      get("qrImage").src = result.dataUrl;
      get("qrPanel").hidden = false;
      if (!state.action) notice("message", "");
    }
  } catch (error) {
    if (!current()) return;
    if (error.httpStatus === 401) {
      endAccess("O acesso expirou. Entre novamente para gerenciar o WhatsApp.", "error");
      return;
    }
    state.session = null;
    state.sessionError = actionError(error);
    resetPairing();
    renderSession();
  }
}

function refresh() {
  if (refreshTask) return refreshTask;
  const button = get("refreshButton");
  button.disabled = true;
  refreshTask = Promise.all([refreshPublic(), refreshSession()]).finally(() => {
    refreshTask = null;
    button.disabled = false;
  });
  return refreshTask;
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
get("refreshButton").addEventListener("click", () => { void refresh(); });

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
    const result = await request("/api/whatsapp/pairing-code", {
      token: state.token, method: "POST", body: { phoneNumber },
    });
    if (!current()) return;
    const code = String(result.code || "").replace(/-/g, "").toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(code)) throw new Error("O serviço não retornou um código válido. Tente novamente.");
    state.session = { ...state.session, status: "QR" };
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
  void perform("qr", async (current) => {
    resetPairing();
    notice("message", "Preparando QR Code…");
    const session = await request("/api/whatsapp/connect", { token: state.token, method: "POST" });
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
