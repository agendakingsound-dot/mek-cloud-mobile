"use strict";

import { accountHeaders, resolveSelectedAccount, selectAccount, selectedAccountId } from "./account-selection.js";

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
  accounts: byId("conversation-accounts"),
  accountsStatus: byId("conversation-accounts-status"),
  accountName: byId("conversation-account-name"),
  backAccounts: byId("back-to-accounts"),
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
  labels: byId("conversation-labels"),
  labelList: byId("conversation-label-list"),
  labelEdit: byId("conversation-edit-labels"),
  labelDialog: byId("conversation-label-dialog"),
  labelForm: byId("conversation-label-form"),
  labelOptions: byId("conversation-label-options"),
  labelStatus: byId("conversation-label-status"),
  labelCancel: byId("conversation-label-cancel"),
  labelSave: byId("conversation-label-save"),
  createLabel: byId("conversation-new-label-form"),
  createLabelInput: byId("conversation-new-label"),
  createLabelSave: byId("conversation-new-label-save"),
};

const sessionKey = "mekAdminToken";
const clock = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });
const shortDate = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" });
const longDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "long" });
const messageTypeLabels = {
  IMAGE: "Imagem",
  VIDEO: "Vídeo",
  AUDIO: "Áudio",
  VOICE: "Mensagem de voz",
  PTT: "Mensagem de voz",
  DOCUMENT: "Documento",
  STICKER: "Figurinha",
  CONTACT: "Contato",
  LOCATION: "Localização",
};
const attachmentTypes = new Set(["IMAGE", "VIDEO", "AUDIO", "VOICE", "PTT", "DOCUMENT", "STICKER"]);
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);
const audioTypes = new Set(["audio/ogg", "audio/opus", "audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/webm", "audio/x-m4a", "audio/flac", "audio/amr"]);
const videoTypes = new Set(["video/mp4", "video/webm", "video/ogg", "video/quicktime", "video/3gpp"]);
const previewLimit = 4 * 1024 * 1024;
const attachmentLimit = 25 * 1024 * 1024;
const cacheLimit = 48 * 1024 * 1024;
const maxCachedAttachments = 12;
const messageStatusLabels = {
  PENDING: "Em processamento",
  UNCERTAIN: "Envio sem confirmação",
  SEND_UNCONFIRMED: "Envio sem confirmação",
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
  SEND_UNCONFIRMED: "O envio ainda não foi confirmado. Acompanhe o histórico desta conversa.",
  SENT_BUT_PERSISTENCE_UNCONFIRMED: "O canal aceitou a mensagem e o registro ainda aguarda confirmação.",
  MESSENGER_SEND_FAILED: "A Meta recusou o envio. Confira a conexão da Página.",
  MESSAGE_STATE_UNAVAILABLE: "A resposta do WhatsApp chegou. Aguarde a atualização do histórico para verificar o envio.",
  SENT_BUT_PERSISTENCE_UNCONFIRMED: "O WhatsApp confirmou o envio. Aguarde a atualização do histórico.",
  SEND_FAILED: "O WhatsApp informou uma falha no envio.",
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
  accounts: [],
  account: null,
  labelSaving: false,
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
  const { token = state.token, signal, body, method = body ? "POST" : "GET", expire = true, raw = false } = options;
  const session = state.session;
  const headers = { Accept: "application/json", ...accountHeaders(path) };
  if (token) headers.Authorization = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal,
  });
  if (response.status === 401 && expire && session === state.session) {
    lock("Entre novamente para acessar as conversas.");
  }
  if (raw && response.ok) return response;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || "A solicitação encontrou um erro.");
    error.status = response.status;
    error.code = data.error;
    throw error;
  }
  return data;
}

function clearConversationState() {
  ++state.session;
  state.connection = null;
  state.statusRequest?.abort();
  state.statusRequest = null;
  state.listRequest?.abort();
  state.listRequest = null;
  releaseThread(state.active);
  state.active = null;
  state.listLoaded = false;
  state.listCursor = null;
  state.conversations.clear();
  state.drafts.clear();
  clearTimeout(state.searchTimer);
  state.searchTimer = null;
  state.search = "";
  ui.search.value = "";
  ui.draft.value = "";
  ui.newPhone.value = "";
  ui.list.replaceChildren();
  ui.messages.replaceChildren();
  ui.title.textContent = "";
  ui.detail.textContent = "";
  note(ui.listStatus);
  note(ui.threadStatus);
  note(ui.sendStatus);
  if (ui.newDialog.open) ui.newDialog.close();
  if (ui.labelDialog.open) ui.labelDialog.close();
  ui.labels.hidden = true;
  ui.labelList.replaceChildren();
  ui.emptyThread.hidden = false;
  ui.selected.hidden = true;
  ui.connection.hidden = true;
}

function lock(message = "", focus = false) {
  ++authAttempt;
  clearConversationState();
  persistToken("");
  state.token = "";
  state.accounts = [];
  state.account = null;
  ui.accounts.replaceChildren();
  ui.token.value = "";
  note(ui.loginStatus, message);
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
    const { accounts } = await request("/api/admin/accounts", { token, expire: false });
    if (attempt !== authAttempt) return;
    ++state.session;
    state.token = token;
    persistToken(token);
    ui.token.value = "";
    note(ui.loginStatus);
    ui.gate.hidden = true;
    ui.workspace.hidden = false;
    ui.signOut.hidden = false;
    state.accounts = accounts;
    state.account = resolveSelectedAccount(accounts);
    renderAccounts();
    if (state.account) {
      activateAccount(state.account, "accounts");
      if (!remembered) ui.accounts.querySelector('[aria-pressed="true"]')?.focus();
    } else {
      ui.workspace.dataset.view = "accounts";
      note(ui.accountsStatus, "Cadastre uma conta em Administração.");
    }
  } catch (error) {
    if (attempt !== authAttempt) return;
    if (error.status === 401) persistToken("");
    note(ui.loginStatus, error.status === 401 ? "Confira o token administrativo." : "Não foi possível verificar o acesso. Tente novamente.", "error");
  } finally {
    if (attempt === authAttempt) ui.loginButton.disabled = false;
  }
}

function renderAccounts() {
  ui.accounts.replaceChildren(...state.accounts.map(account => {
    const entry = make("li");
    const button = make("button", "conversation-row");
    const content = make("span", "conversation-row-content");
    const number = account.phone ? formatPhone(account.phone) : "";
    button.type = "button";
    button.dataset.account = account.id;
    button.setAttribute("aria-pressed", String(account.id === selectedAccountId()));
    const status = account.connected ? "Conectado" : ({
      DRY_RUN: "Modo de teste", ERROR: "Erro", QR: "Pareamento pendente",
      DISCONNECTED: "Desconectado", LOGGED_OUT: "Desconectado",
    }[account.status] || "Aguardando conexão");
    content.append(make("span", "conversation-row-title", account.name),
      make("span", "conversation-row-preview", [number, status].filter(Boolean).join(" · ")));
    button.append(content);
    entry.append(button);
    return entry;
  }));
}

function activateAccount(account, view = "list") {
  clearConversationState();
  selectAccount(account.id);
  state.account = account;
  ui.accountName.textContent = account.name;
  ui.workspace.dataset.view = view;
  ui.openNew.hidden = false;
  note(ui.accountsStatus);
  renderAccounts();
  resetList();
  void refreshConnection();
  if (view === "list") ui.search.focus({ preventScroll: true });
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
  if (contact.customerName) return contact.customerName;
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
  return Boolean(contact?.phone) || isMessenger(contact) ||
    Boolean(contact?.customerId && /^jid:[^\s@]+@(?:hosted\.)?lid$/.test(contact.key));
}

function contentFor(content, type) {
  return content || messageTypeLabels[type] || "Conteúdo indisponível";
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
  if (!state.token || !state.account || state.listRequest || (more && !state.listCursor)) return;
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
      if (!previous || previous.lastId !== item.lastId || previous.lastContent !== item.lastContent ||
          previous.lastAt !== item.lastAt || previous.customerName !== item.customerName) changed = true;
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
    releaseThread(state.active);
    state.active = {
      contact, records: new Map(), views: new Map(), attachments: new Map(), cache: new Map(),
      cacheBytes: 0, previewQueue: new Set(), previewsLoading: 0,
      cursor: null, loaded: false, request: null, labels: [], labelIds: [],
    };
    ui.messages.replaceChildren();
    ui.log.scrollTop = 0;
    ui.older.hidden = true;
    note(ui.threadStatus);
    ui.labelList.replaceChildren();
    if (contact.customerId) void loadCustomerLabels(state.active);
  }
  ui.workspace.dataset.view = "thread";
  ui.emptyThread.hidden = true;
  ui.selected.hidden = false;
  ui.title.textContent = titleFor(contact);
  const channel = isMessenger(contact) ? "Messenger" : replyTarget(contact) ? "WhatsApp" : "Histórico em modo de consulta";
  const details = [state.account?.name, channel];
  if (contact.customerName && contact.phone) details.push(formatPhone(contact.phone));
  ui.detail.textContent = details.filter(Boolean).join(" · ");
  ui.labels.hidden = !contact.customerId;
  ui.composer.hidden = !replyTarget(contact);
  ui.readonly.hidden = replyTarget(contact);
  updateComposer();
  renderConversations();
  if (focus === "draft" && replyTarget(contact) && !ui.draft.disabled) ui.draft.focus();
  else ui.title.focus({ preventScroll: true });
  if (!state.active.loaded) void loadMessages();
}

function releaseThread(thread) {
  if (!thread) return;
  thread.request?.abort();
  thread.imageObserver?.disconnect();
  thread.previewQueue.clear();
  for (const attachment of thread.attachments.values()) {
    attachment.controller?.abort();
    clearAttachment(thread, attachment);
  }
  thread.attachments.clear();
}

function customerLabelsPath(thread) {
  return "/api/admin/customers/" + encodeURIComponent(thread.contact.customerId) + "/labels";
}

function renderCustomerLabels(thread) {
  const ids = new Set(thread.labelIds.map(String));
  ui.labelList.replaceChildren(...thread.labels
    .filter(label => ids.has(String(label.id))).map(label => make("li", "", label.name)));
}

function labelOption(label, checked) {
  const wrapper = make("label");
  const check = make("input");
  check.type = "checkbox";
  check.value = String(label.id);
  check.checked = checked;
  wrapper.append(check, document.createTextNode(label.name));
  return wrapper;
}

async function loadCustomerLabels(thread, edit = false) {
  const revision = (thread.labelsRevision || 0) + 1;
  thread.labelsRevision = revision;
  try {
    const [{ labels }, { labelIds }] = await Promise.all([
      request("/api/admin/labels"), request(customerLabelsPath(thread)),
    ]);
    if (state.active !== thread || thread.labelsRevision !== revision) return;
    thread.labels = labels;
    thread.labelIds = labelIds;
    renderCustomerLabels(thread);
    if (edit) {
      const selected = new Set(labelIds.map(String));
      const options = labels.map(label => labelOption(label, selected.has(String(label.id))));
      ui.labelOptions.replaceChildren(...options);
      ui.createLabel.reset();
      note(ui.labelStatus, labels.length ? "" : "Ainda não há etiquetas nesta conta.");
      ui.labelSave.disabled = !labels.length;
      if (!ui.labelDialog.open) ui.labelDialog.showModal();
    }
  } catch {
    if (edit && state.active === thread) note(ui.threadStatus, "Não foi possível carregar as etiquetas.", "error");
  }
}

function mimeName(value) {
  return typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";
}

function attachmentMode(type, mime) {
  if (["IMAGE", "STICKER"].includes(type) && imageTypes.has(mime)) return "image";
  if (["AUDIO", "VOICE", "PTT"].includes(type) && audioTypes.has(mime)) return "audio";
  if (type === "VIDEO" && videoTypes.has(mime)) return "video";
  return "download";
}

function downloadName(value, type) {
  const clean = typeof value === "string" ? value.replace(/[\/\\<>:"|?*\u0000-\u001f\u007f]/g, "_").trim() : "";
  const extensions = { IMAGE: ".img", AUDIO: ".audio", PTT: ".audio", VOICE: ".audio", VIDEO: ".video", STICKER: ".webp" };
  return clean.slice(0, 120) || "anexo" + (extensions[type] || "");
}

function attachmentDetails(info) {
  const size = Number(info.size);
  const length = Math.floor(Number(info.duration));
  const details = [];
  if (Number.isFinite(size) && size > 0) {
    const mb = size >= 1024 * 1024;
    const count = Math.round(size / (mb ? 1024 * 1024 : 1024) * 10) / 10;
    details.push(count.toLocaleString("pt-BR") + (mb ? " MB" : " KB"));
  }
  if (Number.isSafeInteger(length) && length > 0) {
    details.push(`${Math.floor(length / 60)}:${String(length % 60).padStart(2, "0")}`);
  }
  return details.join(" · ");
}

function clearAttachment(thread, attachment) {
  const asset = attachment.asset;
  if (!asset) return;
  attachment.preview.querySelectorAll("audio, video").forEach(node => node.pause());
  URL.revokeObjectURL(asset.url);
  thread.cache.delete(attachment.id);
  thread.cacheBytes -= asset.size;
  attachment.asset = null;
  attachment.preview.replaceChildren();
  attachment.button.hidden = false;
}

function renderAttachment(thread, attachment, blob, mode) {
  while (thread.cache.size && (thread.cache.size >= maxCachedAttachments || thread.cacheBytes + blob.size > cacheLimit)) {
    clearAttachment(thread, thread.cache.values().next().value);
  }
  const url = URL.createObjectURL(blob);
  attachment.asset = { size: blob.size, url };
  thread.cache.set(attachment.id, attachment);
  thread.cacheBytes += blob.size;
  let element;
  let imageLink;
  if (mode === "image") {
    element = make("img", "conversation-media-image");
    element.src = url;
    element.decoding = "async";
    element.alt = attachment.caption || attachment.label;
    imageLink = make("a", "conversation-media-open");
    imageLink.href = url;
    imageLink.target = "_blank";
    imageLink.rel = "noopener noreferrer";
    imageLink.setAttribute("aria-label", "Abrir visualização");
    imageLink.append(element);
  } else if (mode === "download") {
    element = make("a", "button button-secondary", "Baixar " + attachment.label.toLowerCase());
    element.href = url;
    element.download = attachment.fileName;
  } else {
    element = make(mode, "conversation-media-player");
    element.controls = true;
    element.preload = "metadata";
    element.playsInline = true;
    element.src = url;
    element.setAttribute("aria-label", attachment.label);
  }
  element.addEventListener("error", () => {
    if (state.active !== thread || attachment.asset?.url !== url) return;
    attachment.preview.replaceChildren();
    const link = make("a", "button button-secondary", "Baixar arquivo");
    link.href = url;
    link.download = attachment.fileName;
    attachment.preview.append(link);
    note(attachment.status, "Prévia indisponível neste navegador.");
  }, { once: true });
  attachment.preview.replaceChildren(imageLink ?? element);
  attachment.button.hidden = true;
}

async function readAttachment(response, mimeType, limit) {
  if (Number(response.headers.get("Content-Length")) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error("ATTACHMENT_TOO_LARGE");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("ATTACHMENT_EMPTY");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("ATTACHMENT_TOO_LARGE");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (size === 0) throw new Error("ATTACHMENT_EMPTY");
  return new Blob(chunks, { type: mimeType });
}

async function loadAttachment(thread, attachment, automatic = false) {
  if (state.active !== thread || attachment.controller || attachment.asset) return;
  thread.imageObserver?.unobserve(attachment.container);
  const controller = new AbortController();
  attachment.controller = controller;
  attachment.button.disabled = true;
  note(attachment.status, "Carregando…");
  const key = encodeURIComponent(thread.contact.key);
  const path = `/api/admin/conversations/${key}/messages/${encodeURIComponent(attachment.id)}/media`;
  const current = () => state.active === thread && attachment.controller === controller &&
    thread.attachments.get(attachment.id) === attachment;
  try {
    const response = await request(path, { signal: controller.signal, raw: true });
    const mime = mimeName(response.headers.get("Content-Type"));
    const mode = attachmentMode(attachment.type, mime);
    const limit = automatic ? previewLimit : attachmentLimit;
    const blob = await readAttachment(response, mode === "download" ? "application/octet-stream" : mime, limit);
    if (!current()) return;
    renderAttachment(thread, attachment, blob, mode);
    note(attachment.status);
  } catch (error) {
    if (!current() || error.name === "AbortError") return;
    const message = error.message === "ATTACHMENT_TOO_LARGE"
      ? automatic ? "Use o botão para carregar a imagem." : "O arquivo excede o limite de visualização."
      : "Anexo indisponível. Tente novamente.";
    note(attachment.status, message, automatic ? "" : "error");
  } finally {
    if (current()) {
      attachment.controller = null;
      attachment.button.disabled = false;
    }
  }
}

function observeImage(thread, attachment) {
  if (typeof IntersectionObserver !== "function") return;
  thread.imageObserver ??= new IntersectionObserver(entries => {
    if (state.active !== thread) return;
    for (const visible of entries) {
      if (!visible.isIntersecting) continue;
      const item = thread.attachments.get(visible.target.dataset.attachmentId);
      if (item?.container === visible.target) {
        thread.imageObserver.unobserve(item.container);
        thread.previewQueue.add(item);
      }
    }
    loadImagePreviews(thread);
  }, { root: ui.log, rootMargin: "72px" });
  thread.imageObserver.observe(attachment.container);
}

function loadImagePreviews(thread) {
  while (state.active === thread && thread.previewsLoading < 2 && thread.previewQueue.size) {
    const item = thread.previewQueue.values().next().value;
    thread.previewQueue.delete(item);
    thread.previewsLoading += 1;
    void loadAttachment(thread, item, true).finally(() => {
      thread.previewsLoading -= 1;
      loadImagePreviews(thread);
    });
  }
}

function createAttachment(thread, message, type, caption) {
  const info = message.media;
  const id = String(message.id);
  const label = messageTypeLabels[type];
  const container = make("div", "conversation-media");
  container.dataset.attachmentId = id;
  const heading = make("p", "conversation-media-title", type === "DOCUMENT" && info.file_name ? info.file_name : label);
  const details = [type === "DOCUMENT" ? mimeName(info.mime_type) : "", attachmentDetails(info)].filter(Boolean).join(" · ");
  const preview = make("div", "conversation-media-preview");
  const button = make("button", "button button-secondary", type === "DOCUMENT" ? "Preparar download" : "Carregar " + label.toLowerCase());
  const status = make("p", "conversation-note");
  status.setAttribute("role", "status");
  button.type = "button";
  container.append(heading);
  if (details) container.append(make("p", "conversation-media-detail", details));
  container.append(preview, button, status);
  const attachment = { id, type, label, fileName: downloadName(info.file_name, type), caption, container, preview, button, status };
  thread.attachments.set(id, attachment);
  button.addEventListener("click", () => void loadAttachment(thread, attachment));
  const size = Number(info.size);
  if (attachmentMode(type, mimeName(info.mime_type)) === "image" && (!Number.isFinite(size) || size <= previewLimit)) {
    observeImage(thread, attachment);
  }
  return container;
}

function appendContact(container, contact) {
  if (typeof contact.name === "string" && contact.name) {
    container.append(make("strong", "conversation-media-title", contact.name));
  }
  for (const phone of Array.isArray(contact.phones) ? contact.phones : []) {
    if (typeof phone !== "string" || !/^[+\d][\d ().-]{4,30}$/.test(phone)) continue;
    const digits = phone.replace(/[^\d+]/g, "");
    if (digits.length < 5) continue;
    const link = make("a", "conversation-contact-phone", phone);
    link.href = "tel:" + digits;
    container.append(link);
  }
}

function appendLocation(container, location) {
  for (const field of ["name", "address"]) {
    if (typeof location[field] === "string" && location[field]) {
      container.append(make("p", "conversation-message-text", location[field]));
    }
  }
  const latitude = location.latitude;
  const longitude = location.longitude;
  if (latitude == null || longitude == null || latitude === "" || longitude === "" ||
      !Number.isFinite(Number(latitude)) || !Number.isFinite(Number(longitude)) ||
      Math.abs(Number(latitude)) > 90 || Math.abs(Number(longitude)) > 180) return;
  const coords = new URLSearchParams({ query: `${Number(latitude)},${Number(longitude)}`, api: "1" });
  container.append(make("p", "conversation-media-detail", `${Number(latitude).toFixed(6)}, ${Number(longitude).toFixed(6)}`));
  const link = make("a", "conversation-contact-phone", "Abrir no mapa");
  link.href = "https://www.google.com/maps/search/?" + coords;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  container.append(link);
}

function renderMessageBody(thread, view, message) {
  const id = String(message.id);
  const oldAttachment = thread.attachments.get(id);
  if (oldAttachment) {
    thread.imageObserver?.unobserve(oldAttachment.container);
    thread.previewQueue.delete(oldAttachment);
    oldAttachment.controller?.abort();
    clearAttachment(thread, oldAttachment);
    thread.attachments.delete(id);
  }
  const details = message.details || {};
  const messageType = String(message.message_type || "").toUpperCase();
  const mediaType = String(message.media?.media_type || "").toUpperCase();
  const attachmentType = attachmentTypes.has(messageType) ? messageType : mediaType;
  const bodyText = message.content === details.fileName || message.content === message.media?.file_name ? "" : message.content;
  const caption = [details.caption, message.media?.caption, bodyText].find(value => typeof value === "string" && value.trim());
  const isAttachment = attachmentTypes.has(attachmentType);
  view.body.replaceChildren();
  if (isAttachment && message.media) {
    view.body.append(createAttachment(thread, message, attachmentType, caption));
    if (caption) view.body.append(make("p", "conversation-message-text", caption));
  } else if (messageType === "CONTACT" && (details.contact || details.contacts?.length)) {
    view.body.append(make("p", "conversation-media-title", messageTypeLabels.CONTACT));
    const contacts = Array.isArray(details.contacts) && details.contacts.length ? details.contacts : [details.contact];
    for (const contact of contacts) {
      if (!contact) continue;
      const contactCard = make("div", "conversation-contact-card");
      appendContact(contactCard, contact);
      view.body.append(contactCard);
    }
  } else if (messageType === "LOCATION" && details.location) {
    view.body.append(make("p", "conversation-media-title", details.location.live ? "Localização em tempo real" : messageTypeLabels.LOCATION));
    appendLocation(view.body, details.location);
  } else {
    view.body.append(make("p", "conversation-message-text", contentFor(message.content || caption, messageType)));
    if (isAttachment) view.body.append(make("p", "conversation-media-detail", "Anexo indisponível."));
  }
}

function messageSignature(message) {
  return JSON.stringify([message.message_type, message.content, message.details, message.media]);
}

function timestampFor(message) {
  return message.direction === "OUTBOUND"
    ? message.sent_at || message.created_at
    : message.received_at || message.created_at;
}

function renderMessages(thread, { more = false, first = false } = {}) {
  const previousHeight = ui.log.scrollHeight;
  const previousTop = ui.log.scrollTop;
  const atBottom = previousHeight - previousTop - ui.log.clientHeight < 70;
  const messages = [...thread.records.values()].sort((a, b) => compareIds(a.id, b.id));
  const nodes = [];
  let lastDay;
  for (const message of messages) {
    const timestamp = timestampFor(message);
    const date = asDate(timestamp);
    const day = date?.toDateString();
    if (date && day !== lastDay) nodes.push(make("li", "conversation-message-day", longDate.format(date)));
    lastDay = day;
    const outbound = message.direction === "OUTBOUND";
    const id = String(message.id);
    let view = thread.views.get(id);
    if (!view) {
      const entry = make("li", outbound ? "conversation-message conversation-message--outbound" : "conversation-message");
      const direction = make("span", "conversation-visually-hidden", outbound ? "Enviada: " : "Recebida: ");
      const body = make("div", "conversation-message-body");
      const meta = make("div", "conversation-message-meta");
      entry.append(direction, body, meta);
      view = { entry, body, meta };
      thread.views.set(id, view);
    }
    const signature = messageSignature(message);
    if (signature !== view.signature) {
      renderMessageBody(thread, view, message);
      view.signature = signature;
    }
    const { meta } = view;
    meta.replaceChildren();
    if (date) {
      const time = make("time", "", clock.format(date));
      time.dateTime = timestamp;
      meta.append(time);
    }
    if (outbound && messageStatusLabels[message.status]) {
      meta.dataset.status = message.status;
      meta.append(make("span", "", messageStatusLabels[message.status]));
    }
    nodes.push(view.entry);
  }
  const retained = new Set(nodes);
  for (const node of [...ui.messages.children]) {
    if (!retained.has(node)) node.remove();
  }
  let position = ui.messages.firstElementChild;
  for (const node of nodes) {
    if (node === position) position = position.nextElementSibling;
    else ui.messages.insertBefore(node, position);
  }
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
      if (!previous || previous.status !== message.status || timestampFor(previous) !== timestampFor(message) ||
          messageSignature(previous) !== messageSignature(message)) changed = true;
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
  if (!state.token || !state.account || state.statusRequest) return;
  const controller = new AbortController();
  state.statusRequest = controller;
  try {
    const data = await request("/api/whatsapp/admin-status", { signal: controller.signal });
    if (state.statusRequest !== controller) return;
    const connected = data.connected;
    state.connection = typeof connected === "boolean" ? connected : null;
    const text = connected ? "WhatsApp conectado" : data.dryRun ? "WhatsApp em modo de teste" : "WhatsApp indisponível";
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
    const target = messenger ? { recipient: contact.key.slice(4, -10) }
      : contact.phone ? { phone: "+" + contact.phone } : { conversationKey: contact.key };
    const result = await request(messenger ? "/api/admin/messages/messenger" : "/api/admin/messages/text", {
      body: { ...target, message, requestId: attempt.id },
    });
    if (originalSession !== state.session) return;
    const status = result.status || result.message?.status;
    if (result.ok === false || status === "ERROR") {
      const code = result.error || result.message?.error_code;
      draft.notice = sendErrors[code] || "O histórico registra uma falha neste envio.";
      draft.tone = "error";
    } else if (["PENDING", "UNCERTAIN", "SEND_UNCONFIRMED"].includes(status)) {
      draft.notice = status === "PENDING" ? "Envio em processamento. Confira o histórico desta conversa."
        : "Envio sem confirmação. Confira o histórico desta conversa.";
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
ui.accounts.addEventListener("click", event => {
  const id = event.target.closest("button[data-account]")?.dataset.account;
  const account = state.accounts.find(item => item.id === id);
  if (!account) return;
  if (account.id !== state.account?.id) activateAccount(account);
  else {
    ui.workspace.dataset.view = "list";
    ui.search.focus({ preventScroll: true });
  }
});
ui.backAccounts.addEventListener("click", () => {
  ui.workspace.dataset.view = "accounts";
  ui.accounts.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
});
ui.labelEdit.addEventListener("click", () => {
  if (state.active?.contact.customerId) void loadCustomerLabels(state.active, true);
});
ui.labelCancel.addEventListener("click", () => ui.labelDialog.close());
ui.createLabel.addEventListener("submit", async event => {
  event.preventDefault();
  const thread = state.active;
  if (!thread?.contact.customerId || state.labelSaving) return;
  const name = ui.createLabelInput.value.trim();
  if (!name) return;
  state.labelSaving = true;
  ui.createLabelSave.disabled = true;
  try {
    const { label } = await request("/api/admin/labels", { body: { name } });
    if (state.active !== thread || !ui.labelDialog.open) return;
    const existing = Array.from(ui.labelOptions.querySelectorAll("input")).find(input => input.value === String(label.id));
    if (existing) existing.checked = true;
    else {
      thread.labels.push(label);
      ui.labelOptions.append(labelOption(label, true));
    }
    ui.createLabel.reset();
    ui.labelSave.disabled = false;
    note(ui.labelStatus, "Etiqueta disponível. Salve para associá-la ao cliente.", "success");
  } catch (error) {
    if (state.active === thread) note(ui.labelStatus, error.message || "Não foi possível criar a etiqueta.", "error");
  } finally {
    state.labelSaving = false;
    ui.createLabelSave.disabled = false;
  }
});
ui.labelForm.addEventListener("submit", async event => {
  event.preventDefault();
  const thread = state.active;
  if (!thread?.contact.customerId || state.labelSaving) return;
  const labelIds = [...ui.labelOptions.querySelectorAll("input:checked")].map(input => input.value);
  thread.labelsRevision += 1;
  state.labelSaving = true;
  ui.labelSave.disabled = true;
  note(ui.labelStatus);
  try {
    const result = await request(customerLabelsPath(thread), { method: "PATCH", body: { labelIds } });
    if (state.active !== thread) return;
    thread.labelIds = result.labelIds;
    renderCustomerLabels(thread);
    ui.labelDialog.close();
    note(ui.threadStatus, "Etiquetas atualizadas.", "success");
  } catch (error) {
    if (state.active === thread) note(ui.labelStatus, error.message || "Não foi possível salvar as etiquetas.", "error");
  } finally {
    state.labelSaving = false;
    ui.labelSave.disabled = false;
  }
});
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
  ui.messages.querySelectorAll("audio, video").forEach(node => node.pause());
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
