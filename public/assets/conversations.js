"use strict";

const byId = (id) => document.getElementById(id);
const ui = {
  gate: byId("conversation-gate"),
  login: byId("conversation-login"),
  token: byId("conversation-token"),
  loginButton: byId("conversation-login-button"),
  loginStatus: byId("conversation-login-status"),
  signOut: byId("conversation-sign-out"),
  connection: byId("conversation-connection"),
  workspace: byId("conversation-workspace"),
  search: byId("conversation-search"),
  list: byId("conversation-list"),
  listStatus: byId("conversation-list-status"),
  moreConversations: byId("load-more-conversations"),
  emptyThread: byId("conversation-no-selection"),
  selected: byId("conversation-selected"),
  back: byId("back-to-conversations"),
  title: byId("conversation-thread-title"),
  detail: byId("conversation-thread-detail"),
  log: byId("conversation-log"),
  threadStatus: byId("conversation-thread-status"),
  messages: byId("conversation-messages"),
  older: byId("load-older-messages"),
  readonly: byId("conversation-readonly"),
  composer: byId("conversation-composer"),
  draft: byId("conversation-draft"),
  send: byId("conversation-send"),
  sendStatus: byId("conversation-send-status"),
  openNew: byId("open-new-conversation"),
  newDialog: byId("conversation-new-dialog"),
  newForm: byId("conversation-new-form"),
  newPhone: byId("conversation-new-phone"),
  newStatus: byId("conversation-new-status"),
  newCancel: byId("conversation-new-cancel"),
};

const sessionKey = "mekAdminToken";
const clock = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });
const shortDate = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" });
const longDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "long" });
const messageTypeLabels = {
  IMAGE: "Imagem",
  VIDEO: "Vídeo",
  AUDIO: "Áudio",
  DOCUMENT: "Documento",
  STICKER: "Figurinha",
  CONTACT: "Contato",
  LOCATION: "Localização",
};
const messageStatusLabels = {
  PENDING: "Em processamento",
  SUBMITTED: "Aceita para envio",
  SENT: "Enviada",
  SERVER_ACK: "Confirmada pelo WhatsApp",
  DELIVERED: "Entregue",
  READ: "Lida",
  PLAYED: "Reproduzida",
  ERROR: "Falha no envio",
};
const sendErrors = {
  WHATSAPP_NOT_CONNECTED: "O WhatsApp está desconectado. Tente novamente quando voltar.",
  MEK_DRY_RUN_BLOCKED: "O envio está indisponível enquanto o modo de teste estiver ativo.",
  REQUEST_ID_CONFLICT: "O envio anterior já está registrado. Confira o histórico da conversa.",
  INVALID_PHONE_NUMBER: "Confira o número de destino.",
  INVALID_MESSAGE: "Escreva uma mensagem de até 4.000 caracteres.",
  INVALID_MESSENGER_MESSAGE: "Escreva uma mensagem de até 2.000 caracteres para o Messenger.",
  MESSENGER_REPLY_UNAVAILABLE: "O Messenger recebe respostas por até 24 horas após a última mensagem do contato.",
  MESSENGER_SEND_UNCONFIRMED: "O Messenger ainda não confirmou o envio. Confira o histórico.",
  MESSENGER_SEND_FAILED: "A Meta recusou o envio. Confira a conexão da Página.",
  MESSAGE_STATE_UNAVAILABLE: "A resposta do WhatsApp chegou. Aguarde a atualização do histórico para verificar o envio.",
};
const state = {
  token: "",
  session: 0,
  connection: null,
  statusRequest: null,
  conversations: new Map(),
  drafts: new Map(),
  search: "",
  searchTimer: null,
  listCursor: null,
  listLoaded: false,
  listRequest: null,
  active: null,
};
let authAttempt = 0;

function savedToken() {
  try { return sessionStorage.getItem(sessionKey) || ""; }
  catch { return ""; }
}

function persistToken(token) {
  try {
    if (token) sessionStorage.setItem(sessionKey, token);
    else sessionStorage.removeItem(sessionKey);
  } catch {
    // A sessão continua disponível nesta página se o armazenamento estiver bloqueado.
  }
}

function note(element, message = "", tone = "") {
  if (element.textContent !== message) element.textContent = message;
  element.dataset.tone = tone;
}

function make(tag, className, text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

async function request(path, options = {}) {
  const { token = state.token, signal, body, expire = true } = options;
  const session = state.session;
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal,
  });
  if (response.status === 401 && expire && session === state.session) {
    lock("Entre novamente para acessar as conversas.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || "A solicitação encontrou um erro.");
    error.status = response.status;
    error.code = data.error;
    throw error;
  }
  return data;
}

function lock(message = "", focus = false) {
  ++authAttempt;
  ++state.session;
  persistToken("");
  state.token = "";
  state.connection = null;
  state.statusRequest?.abort();
  state.statusRequest = null;
  state.listRequest?.abort();
  state.listRequest = null;
  state.active?.request?.abort();
  state.active = null;
  state.listLoaded = false;
  state.listCursor = null;
  state.conversations.clear();
  state.drafts.clear();
  clearTimeout(state.searchTimer);
  state.search = "";
  ui.search.value = "";
  ui.draft.value = "";
  ui.token.value = "";
  ui.newPhone.value = "";
  ui.list.replaceChildren();
  ui.messages.replaceChildren();
  ui.title.textContent = "";
  ui.detail.textContent = "";
  note(ui.listStatus);
  note(ui.threadStatus);
  note(ui.sendStatus);
  note(ui.loginStatus, message);
  if (ui.newDialog.open) ui.newDialog.close();
  ui.gate.hidden = false;
  ui.workspace.hidden = true;
  ui.openNew.hidden = true;
  ui.connection.hidden = true;
  ui.signOut.hidden = true;
  ui.loginButton.disabled = false;
  if (focus) ui.token.focus();
}

async function authenticate(token, remembered = false) {
  const attempt = ++authAttempt;
  ui.loginButton.disabled = true;
  note(ui.loginStatus, "Verificando acesso…");
  try {
    const access = await request("/api/admin/verify", { token, expire: false });
    if (!access.ok) throw new Error("Autorização indisponível.");
    if (attempt !== authAttempt) return;
    ++state.session;
    state.token = token;
    persistToken(token);
    ui.token.value = "";
    note(ui.loginStatus);
    ui.gate.hidden = true;
    ui.workspace.hidden = false;
    ui.workspace.dataset.view = "list";
    ui.emptyThread.hidden = false;
    ui.selected.hidden = true;
    ui.openNew.hidden = false;
    ui.signOut.hidden = false;
    resetList();
    void refreshConnection();
    if (!remembered) ui.search.focus();
  } catch (error) {
    if (attempt !== authAttempt) return;
    if (error.status === 401) persistToken("");
    note(ui.loginStatus, error.status === 401 ? "Confira o token administrativo." : "Não foi possível verificar o acesso. Tente novamente.", "error");
  } finally {
    if (attempt === authAttempt) ui.loginButton.disabled = false;
  }
}

const asDate = (input) => {
  const parsed = input ? new Date(input) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
};

function conversationTime(input) {
  const date = asDate(input);
  if (!date) return "";
  return date.toDateString() === new Date().toDateString() ? clock.format(date) : shortDate.format(date);
}

function compareIds(first, second) {
  const a = String(first ?? 0);
  const b = String(second ?? 0);
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

function formatPhone(phone) {
  const digits = String(phone);
  const brazilian = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits);
  return brazilian ? `+55 (${brazilian[1]}) ${brazilian[2]}-${brazilian[3]}` : "+" + digits;
}

function titleFor(contact) {
  if (contact.phone) return formatPhone(contact.phone);
  const jid = contact.jid || contact.key.slice(4);
  const label = isMessenger(contact) ? "Messenger" : jid.endsWith("@g.us") ? "Grupo" : "Contato";
  const identifier = jid.split("@", 1)[0];
  return identifier ? `${label} · ${identifier}` : label;
}

function isMessenger(contact) {
  return /^jid:[1-9]\d{3,29}@messenger$/.test(contact?.key || "");
}

function replyTarget(contact) {
  return Boolean(contact?.phone) || isMessenger(contact);
}

function contentFor(content, type) {
  return content || messageTypeLabels[type] || "Mensagem";
}

function renderConversations() {
  const focusedKey = ui.list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const conversations = [...state.conversations.values()].sort((a, b) => compareIds(b.lastId, a.lastId));
  const fragment = document.createDocumentFragment();
  let nextFocus;
  for (const item of conversations) {
    const row = make("button", "conversation-row");
    row.type = "button";
    row.dataset.key = item.key;
    row.setAttribute("aria-pressed", String(state.active?.contact.key === item.key));
    const preview = make("span", "conversation-row-content");
    const direction = item.lastDirection === "OUTBOUND" ? "Você: " : "";
    preview.append(
      make("span", "conversation-row-title", titleFor(item)),
      make("span", "conversation-row-preview", direction + contentFor(item.lastContent, item.lastType)),
    );
    const date = make("time", "conversation-row-time", conversationTime(item.lastAt));
    if (asDate(item.lastAt)) date.dateTime = item.lastAt;
    row.append(preview, date);
    const entry = make("li");
    entry.append(row);
    fragment.append(entry);
    if (item.key === focusedKey) nextFocus = row;
  }
  ui.list.replaceChildren(fragment);
  nextFocus?.focus({ preventScroll: true });
}

function resetList() {
  state.listRequest?.abort();
  state.listRequest = null;
  state.listLoaded = false;
  state.listCursor = null;
  state.conversations.clear();
  ui.list.replaceChildren();
  ui.moreConversations.hidden = true;
  void loadConversations();
}

async function loadConversations({ more = false, quiet = false } = {}) {
  if (!state.token || state.listRequest || (more && !state.listCursor)) return;
  const controller = new AbortController();
  state.listRequest = controller;
  const search = new URLSearchParams({ search: state.search, limit: "30" });
  if (more) search.set("before", state.listCursor);
  if (!quiet) note(ui.listStatus, "Carregando conversas…");
  ui.moreConversations.disabled = true;
  try {
    const result = await request("/api/admin/conversations?" + search, { signal: controller.signal });
    if (state.listRequest !== controller) return;
    let changed = !state.listLoaded;
    if (!state.listLoaded || more) state.listCursor = result.nextBefore;
    state.listLoaded = true;
    for (const item of result.conversations) {
      const previous = state.conversations.get(item.key);
      if (!previous || previous.lastId !== item.lastId || previous.lastContent !== item.lastContent || previous.lastAt !== item.lastAt) changed = true;
      state.conversations.set(item.key, item);
    }
    if (changed) renderConversations();
    ui.moreConversations.hidden = !state.listCursor;
    note(ui.listStatus, state.conversations.size ? "" : state.search ? "Nenhuma conversa encontrada." : "Ainda não há conversas no histórico.");
  } catch (error) {
    if (error.name !== "AbortError" && state.listRequest === controller) {
      note(ui.listStatus, "Não foi possível carregar as conversas. Tentando novamente.", "error");
    }
  } finally {
    if (state.listRequest === controller) {
      state.listRequest = null;
      ui.moreConversations.disabled = false;
    }
  }
}

function draftFor(key) {
  if (!state.drafts.has(key)) {
    state.drafts.set(key, { text: "", attempt: null, sending: false, notice: "", tone: "" });
  }
  return state.drafts.get(key);
}

function updateComposer() {
  const active = state.active;
  if (!replyTarget(active?.contact)) return;
  const messenger = isMessenger(active.contact);
  const unavailable = messenger ? !active.messengerReplyAvailable : state.connection === false;
  const draft = draftFor(active.contact.key);
  if (ui.draft.value !== draft.text) ui.draft.value = draft.text;
  ui.draft.maxLength = messenger ? 2000 : 4000;
  ui.draft.disabled = draft.sending || (messenger && unavailable);
  ui.send.disabled = draft.sending || unavailable || !draft.text.trim();
  ui.send.textContent = draft.sending ? "Enviando…" : "Enviar";
  const unavailableNote = messenger
    ? active.loaded ? "A resposta fica disponível por 24 horas após a última mensagem, com a Página conectada." : ""
    : "O envio volta quando o WhatsApp estiver conectado.";
  note(ui.sendStatus, draft.notice || (unavailable ? unavailableNote : ""), draft.tone);
}

function openConversation(contact, focus = "title") {
  if (state.active?.contact.key !== contact.key) {
    state.active?.request?.abort();
    state.active = { contact, records: new Map(), cursor: null, loaded: false, request: null };
    ui.messages.replaceChildren();
    ui.log.scrollTop = 0;
    ui.older.hidden = true;
    note(ui.threadStatus);
  }
  ui.workspace.dataset.view = "thread";
  ui.emptyThread.hidden = true;
  ui.selected.hidden = false;
  ui.title.textContent = titleFor(contact);
  ui.detail.textContent = isMessenger(contact) ? "Messenger" : contact.phone ? "WhatsApp" : "Histórico em modo de consulta";
  ui.composer.hidden = !replyTarget(contact);
  ui.readonly.hidden = replyTarget(contact);
  updateComposer();
  renderConversations();
  if (focus === "draft" && replyTarget(contact) && !ui.draft.disabled) ui.draft.focus();
  else ui.title.focus({ preventScroll: true });
  if (!state.active.loaded) void loadMessages();
}

function renderMessages(thread, { more = false, first = false } = {}) {
  const previousHeight = ui.log.scrollHeight;
  const previousTop = ui.log.scrollTop;
  const atBottom = previousHeight - previousTop - ui.log.clientHeight < 70;
  const messages = [...thread.records.values()].sort((a, b) => compareIds(a.id, b.id));
  const fragment = document.createDocumentFragment();
  let lastDay;
  for (const message of messages) {
    const timestamp = message.received_at || message.sent_at || message.created_at;
    const date = asDate(timestamp);
    const day = date?.toDateString();
    if (date && day !== lastDay) fragment.append(make("li", "conversation-message-day", longDate.format(date)));
    lastDay = day;
    const outbound = message.direction === "OUTBOUND";
    const entry = make("li", outbound ? "conversation-message conversation-message--outbound" : "conversation-message");
    const direction = make("span", "conversation-visually-hidden", outbound ? "Enviada: " : "Recebida: ");
    const text = make("p", "conversation-message-text", contentFor(message.content, message.message_type));
    const meta = make("div", "conversation-message-meta");
    if (date) {
      const time = make("time", "", clock.format(date));
      time.dateTime = timestamp;
      meta.append(time);
    }
    if (outbound && messageStatusLabels[message.status]) {
      meta.dataset.status = message.status;
      meta.append(make("span", "", messageStatusLabels[message.status]));
    }
    entry.append(direction, text, meta);
    fragment.append(entry);
  }
  ui.messages.replaceChildren(fragment);
  if (more) ui.log.scrollTop = previousTop + ui.log.scrollHeight - previousHeight;
  else if (first || atBottom) ui.log.scrollTop = ui.log.scrollHeight;
}

async function loadMessages({ more = false, quiet = false } = {}) {
  const thread = state.active;
  if (!state.token || !thread || thread.request || (more && !thread.cursor)) return;
  const controller = new AbortController();
  thread.request = controller;
  const query = new URLSearchParams({ limit: "50" });
  if (more) query.set("before", thread.cursor);
  if (!quiet) note(ui.threadStatus, more ? "Carregando mensagens anteriores…" : "Carregando mensagens…");
  ui.older.disabled = true;
  try {
    const id = encodeURIComponent(thread.contact.key);
    const data = await request(`/api/admin/conversations/${id}/messages?${query}`, { signal: controller.signal });
    if (state.active !== thread || thread.request !== controller) return;
    const first = !thread.loaded;
    if (first || more) thread.cursor = data.nextBefore;
    thread.loaded = true;
    if (isMessenger(thread.contact)) {
      thread.messengerReplyAvailable = data.messengerReplyAvailable === true;
      updateComposer();
    }
    let changed = first;
    for (const message of data.messages) {
      const id = String(message.id);
      const previous = thread.records.get(id);
      if (!previous || previous.status !== message.status || previous.content !== message.content) changed = true;
      thread.records.set(id, message);
    }
    ui.older.hidden = !thread.cursor;
    note(ui.threadStatus, thread.records.size ? "" : "Ainda não há mensagens nesta conversa.");
    if (changed) renderMessages(thread, { first, more });
  } catch (error) {
    if (error.name !== "AbortError" && state.active === thread) {
      note(ui.threadStatus, "Não foi possível carregar as mensagens. Tentando novamente.", "error");
    }
  } finally {
    if (thread.request === controller) {
      thread.request = null;
      if (state.active === thread) ui.older.disabled = false;
    }
  }
}

async function refreshConnection() {
  if (!state.token || state.statusRequest) return;
  const controller = new AbortController();
  state.statusRequest = controller;
  try {
    const data = await request("/api/status", { token: "", expire: false, signal: controller.signal });
    if (state.statusRequest !== controller) return;
    const connected = data.whatsapp?.connected;
    state.connection = typeof connected === "boolean" ? connected : null;
    const text = connected ? "WhatsApp conectado" : data.whatsapp?.dryRun ? "WhatsApp em modo de teste" : "WhatsApp indisponível";
    ui.connection.hidden = state.connection === null;
    ui.connection.dataset.state = connected ? "connected" : "unavailable";
    if (ui.connection.textContent !== text) ui.connection.textContent = text;
    updateComposer();
  } catch (error) {
    if (error.name !== "AbortError" && state.statusRequest === controller) {
      ui.connection.hidden = false;
      ui.connection.dataset.state = "unavailable";
      note(ui.connection, "Status do WhatsApp indisponível");
    }
  } finally {
    if (state.statusRequest === controller) state.statusRequest = null;
  }
}

function requestId() {
  if (typeof crypto.randomUUID === "function") return "painel-" + crypto.randomUUID();
  return "painel-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sendDraft() {
  const thread = state.active;
  const contact = thread?.contact;
  const messenger = isMessenger(contact);
  if (!state.token || !replyTarget(contact) ||
      (messenger ? !thread.messengerReplyAvailable : state.connection === false)) return;
  const originalSession = state.session;
  const draft = draftFor(contact.key);
  const message = draft.text.trim();
  if (!message || draft.sending) return;
  if (draft.attempt?.message !== message) draft.attempt = { message, id: requestId() };
  const attempt = draft.attempt;
  draft.sending = true;
  draft.notice = "";
  draft.tone = "";
  updateComposer();
  try {
    const target = messenger ? { recipient: contact.key.slice(4, -10) } : { phone: "+" + contact.phone };
    const result = await request(messenger ? "/api/admin/messages/messenger" : "/api/admin/messages/text", {
      body: { ...target, message, requestId: attempt.id },
    });
    if (originalSession !== state.session) return;
    const status = result.status || result.message?.status;
    if (result.ok === false || status === "ERROR") {
      const code = result.error || result.message?.error_code;
      draft.notice = sendErrors[code] || "O histórico registra uma falha neste envio.";
      draft.tone = "error";
    } else if (status === "PENDING") {
      draft.notice = "Envio em processamento. Confira o histórico desta conversa.";
    } else {
      draft.text = "";
      draft.attempt = null;
      draft.notice = "Mensagem enviada.";
      draft.tone = "success";
    }
  } catch (error) {
    if (originalSession !== state.session) return;
    draft.notice = sendErrors[error.code] || "Não foi possível confirmar o envio. Confira o histórico ou tente novamente com o mesmo texto.";
    draft.tone = "error";
  } finally {
    if (originalSession === state.session) {
      draft.sending = false;
      if (state.active?.contact.key === contact.key) {
        updateComposer();
        void loadMessages({ quiet: true });
      }
      void loadConversations({ quiet: true });
      void refreshConnection();
    }
  }
}

function normalizePhone(input) {
  const value = input.trim();
  if (!/^\+?[\d().\s-]+$/.test(value)) return null;
  let digits = value.replace(/\D/g, "");
  if (!value.startsWith("+") && (digits.length === 10 || digits.length === 11)) digits = "55" + digits;
  return /^[1-9]\d{9,14}$/.test(digits) ? digits : null;
}

function refreshVisible() {
  if (!state.token || document.visibilityState === "hidden") return;
  if (!state.searchTimer) void loadConversations({ quiet: true });
  void loadMessages({ quiet: true });
  void refreshConnection();
}

ui.login.addEventListener("submit", (event) => {
  event.preventDefault();
  const token = ui.token.value.trim();
  if (token) void authenticate(token);
});
ui.signOut.addEventListener("click", () => lock("Sessão encerrada.", true));
ui.search.addEventListener("input", () => {
  state.listRequest?.abort();
  state.listRequest = null;
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    state.searchTimer = null;
    const input = ui.search.value.trim();
    if (input !== state.search) {
      state.search = input;
      resetList();
    } else void loadConversations();
  }, 230);
});
ui.list.addEventListener("click", (event) => {
  const key = event.target.closest("button[data-key]")?.dataset.key;
  if (state.conversations.has(key)) openConversation(state.conversations.get(key));
});
ui.moreConversations.addEventListener("click", () => void loadConversations({ more: true }));
ui.older.addEventListener("click", () => void loadMessages({ more: true }));
ui.back.addEventListener("click", () => {
  ui.workspace.dataset.view = "list";
  const selected = ui.list.querySelector('[aria-pressed="true"]');
  (selected || ui.search).focus({ preventScroll: true });
});
ui.draft.addEventListener("input", () => {
  if (!replyTarget(state.active?.contact)) return;
  const draft = draftFor(state.active.contact.key);
  draft.text = ui.draft.value;
  if (draft.attempt?.message !== draft.text.trim()) draft.attempt = null;
  draft.notice = "";
  draft.tone = "";
  updateComposer();
});
ui.draft.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !ui.send.disabled) {
    event.preventDefault();
    ui.composer.requestSubmit();
  }
});
ui.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  void sendDraft();
});
ui.openNew.addEventListener("click", () => {
  ui.newForm.reset();
  note(ui.newStatus);
  ui.newDialog.showModal();
  ui.newPhone.focus();
});
ui.newCancel.addEventListener("click", () => ui.newDialog.close());
ui.newForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const phone = normalizePhone(ui.newPhone.value);
  if (!phone) {
    note(ui.newStatus, "Informe um número válido com DDD.", "error");
    ui.newPhone.focus();
    return;
  }
  const key = "phone:" + phone;
  ui.newDialog.close();
  openConversation(state.conversations.get(key) || { key, phone }, "draft");
});
document.addEventListener("visibilitychange", refreshVisible);
setInterval(refreshVisible, 6000);

const remembered = savedToken();
if (remembered) void authenticate(remembered, true);
