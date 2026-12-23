import assert from "node:assert/strict";
import test from "node:test";
import { createQuickReplyLinkPreview, createQuickReplyMediaPreview, createQuickReplyPicker } from "../public/assets/conversation-quick-replies.js";

class Element {
  children = [];
  dataset = {};
  attributes = new Map();
  listeners = new Map();
  textContent = "";

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  emit(type, target) { this.listeners.get(type)?.({ target }); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  append(...children) { for (const child of children) child.parent = this; this.children.push(...children); }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  closest() { return this.dataset.index !== undefined ? this : this.parent?.closest(); }
  focus() { this.focused = true; }
  scrollIntoView() {}
  setSelectionRange(start, end) { this.selection = [start, end]; }
}

function fixture() {
  const document = new Element();
  document.createElement = () => new Element();
  const root = new Element();
  root.ownerDocument = document;
  const textarea = Object.assign(new Element(), { value: "", maxLength: 4000 });
  const popup = Object.assign(new Element(), { hidden: true });
  const list = Object.assign(new Element(), { id: "quick-reply-list" });
  const status = new Element();
  root.append(textarea, popup);
  popup.append(list, status);
  const view = { account: "wa01", document, textarea, popup, list, status, requests: [], inserted: [], selected: [] };
  view.picker = createQuickReplyPicker({
    root, textarea, popup, list, status, getAccount: () => view.account,
    load: (account, signal) => new Promise(resolve => view.requests.push({ account, signal, resolve })),
    onInsert: (reply, sender) => {
      view.inserted.push(textarea.value);
      view.selected.push({ reply, sender });
    },
  });
  view.type = value => { textarea.value = value; view.picker.refresh(); };
  view.shortcuts = () => list.children.map(option => option.children[0].textContent);
  view.key = (key, modifiers = {}) => {
    const event = { key, preventDefault() { this.prevented = true; }, ...modifiers };
    return [view.picker.onKeyDown(event), Boolean(event.prevented)];
  };
  return view;
}

const replies = [
  { id: "1", shortcut: "pagamento", message: "Seu orçamento foi atualizado." },
  { id: "2", shortcut: "/orçamento", message: "Aqui está a proposta.\nPosso ajudar?" },
  { id: "3", shortcut: "saudação", message: "Olá, tudo bem?" },
];

test("filtra pelo atalho antes do conteúdo e insere texto editável com Enter", async () => {
  const view = fixture();
  view.type("Uma barra no meio /");
  assert.equal(view.requests.length, 0);
  view.type("/");
  view.type("/orcamento\nUma observação");
  assert.equal(view.requests.length, 1);
  view.requests[0].resolve(replies);
  await Promise.resolve();
  assert.deepEqual(view.shortcuts(), ["/orçamento", "/pagamento"]);
  assert.equal(view.textarea.attributes.get("aria-activedescendant"), "quick-reply-list-0");
  assert.deepEqual(view.key("Enter", { ctrlKey: true }), [true, true]);
  assert.deepEqual(view.inserted, []);
  assert.deepEqual(view.key("Enter"), [true, true]);
  assert.deepEqual(view.inserted, [replies[1].message + "\nUma observação"]);
  assert.equal(view.popup.hidden, true);
  assert.equal(view.textarea.focused, true);
  assert.deepEqual(view.textarea.selection, [replies[1].message.length, replies[1].message.length]);
  view.type(view.textarea.value + " editada");
  assert.equal(view.popup.hidden, true);
});

test("troca de conta cancela a consulta anterior e ignora uma resposta atrasada", async () => {
  const view = fixture();
  view.type("/");
  view.account = "wa02";
  view.picker.sync();
  assert.deepEqual(view.requests.map(request => request.account), ["wa01", "wa02"]);
  assert.equal(view.requests[0].signal.aborted, true);
  view.requests[1].resolve(replies.slice(2));
  await Promise.resolve();
  view.requests[0].resolve(replies);
  await Promise.resolve();
  assert.deepEqual(view.shortcuts(), ["/saudação"]);
  view.list.emit("click", view.list.children[0].children[1]);
  assert.deepEqual(view.inserted, [replies[2].message]);
  assert.equal(view.popup.hidden, true);
});

test("Escape, toque fora e remoção da barra fecham as sugestões sem alterar o rascunho", async () => {
  const view = fixture();
  view.type("/");
  assert.deepEqual(view.key("Escape"), [true, true]);
  assert.equal(view.requests[0].signal.aborted, true);
  assert.equal(view.textarea.value, "/");
  view.type("/pag");
  view.document.emit("pointerdown", new Element());
  assert.equal(view.requests[1].signal.aborted, true);
  assert.equal(view.textarea.value, "/pag");
  view.type("/");
  view.requests[2].resolve(replies);
  await Promise.resolve();
  assert.deepEqual(view.key("ArrowDown"), [true, true]);
  assert.equal(view.textarea.attributes.get("aria-activedescendant"), "quick-reply-list-1");
  view.type("");
  assert.equal(view.popup.hidden, true);
  assert.equal(view.textarea.attributes.has("aria-activedescendant"), false);
  assert.deepEqual(view.inserted, []);
});

test("mantém o comando se a resposta rápida exceder o limite do campo", async () => {
  const view = fixture();
  view.type("/");
  view.textarea.maxLength = 12;
  view.requests[0].resolve(replies);
  await Promise.resolve();
  assert.deepEqual(view.key("Enter"), [true, true]);
  assert.equal(view.textarea.value, "/");
  assert.equal(view.popup.hidden, false);
  assert.equal(view.status.textContent, "O texto excede o limite desta mensagem.");
});

test("indica imagem e seleciona resposta rápida sem legenda na conta atual", async () => {
  const view = fixture();
  const media = { type: "IMAGE", mimeType: "image/png", fileName: "tabela.png", sha256: "a".repeat(64) };
  view.type("/tabela");
  view.requests[0].resolve([{ id: "4", shortcut: "tabela", message: "", media }]);
  await Promise.resolve();
  assert.deepEqual(view.shortcuts(), ["/tabela · Imagem"]);
  assert.equal(view.list.children[0].children[1].textContent, "tabela.png");
  view.list.emit("click", view.list.children[0]);
  assert.equal(view.textarea.value, "");
  assert.deepEqual(view.selected, [{ reply: { id: "4", shortcut: "tabela", message: "", media }, sender: "wa01" }]);
});

test("cancela prévia anterior ao trocar anexo e revoga o blob na remoção", async () => {
  const image = Object.assign(new Element(), { hidden: true });
  const status = new Element();
  const loads = [];
  const preview = createQuickReplyMediaPreview({
    image, status,
    load: (attachment, signal) => new Promise(resolve => loads.push({ attachment, signal, resolve })),
  });
  preview.show({ id: "old", accountId: "wa01" });
  preview.show({ id: "new", accountId: "wa02" });
  assert.equal(loads[0].signal.aborted, true);
  loads[0].resolve(new Blob(["imagem anterior"], { type: "image/png" }));
  await Promise.resolve();
  assert.equal(image.hidden, true);
  loads[1].resolve(new Blob(["imagem atual"], { type: "image/png" }));
  await Promise.resolve();
  assert.equal(image.hidden, false);
  const url = image.src;
  assert.equal(await (await fetch(url)).text(), "imagem atual");
  preview.show(null);
  assert.equal(image.hidden, true);
  await assert.rejects(fetch(url));
});

test("usa o rascunho mais recente e descarta a prévia quando muda o link ou a conta", async () => {
  const card = Object.assign(new Element(), { hidden: true });
  const image = Object.assign(new Element(), { hidden: true });
  const domain = new Element();
  const title = new Element();
  const description = new Element();
  const loads = [];
  const ready = () => new Promise(resolve => setTimeout(resolve, 0));
  const preview = createQuickReplyLinkPreview({
    card, image, domain, title, description, debounceMs: 0,
    load: (account, message, signal) => new Promise(resolve => loads.push({ account, message, signal, resolve })),
  });
  preview.update("wa01", "Original https://primeiro.example");
  preview.update("wa01", "Editado https://primeiro.example");
  await ready();
  assert.deepEqual(loads.map(item => [item.account, item.message]), [["wa01", "Editado https://primeiro.example"]]);
  preview.update("wa01", "Editei o início https://primeiro.example");
  await ready();
  assert.equal(loads.length, 1);
  preview.update("wa02", "Novo https://atual.example");
  assert.equal(loads[0].signal.aborted, true);
  await ready();
  loads[0].resolve({ domain: "primeiro.example", title: "Ignorada" });
  await Promise.resolve();
  assert.equal(card.hidden, true);
  loads[1].resolve({ domain: "atual.example", title: "Página atual", description: "Descrição", thumbnail: "https://externo.example/image.jpg" });
  await Promise.resolve();
  assert.equal(card.hidden, false);
  assert.deepEqual([domain.textContent, title.textContent, description.textContent], ["atual.example", "Página atual", "Descrição"]);
  assert.equal(image.src, undefined);
  assert.equal(image.hidden, true);
  preview.update("wa02", "Mensagem sem URL");
  assert.equal(card.hidden, true);
});

test("exibe apenas o JPEG embutido e cancela a prévia ao fechar", async () => {
  const card = Object.assign(new Element(), { hidden: true });
  const image = Object.assign(new Element(), { hidden: true });
  const ready = () => new Promise(resolve => setTimeout(resolve, 0));
  const loads = [];
  const preview = createQuickReplyLinkPreview({
    card, image, domain: new Element(), title: new Element(), description: new Element(), debounceMs: 0,
    load: (account, message, signal) => new Promise(resolve => loads.push({ signal, resolve })),
  });
  preview.update("wa01", "https://exemplo.example");
  await ready();
  const thumbnail = "data:image/jpeg;base64,/9j/2Q==";
  loads[0].resolve({ domain: "exemplo.example", thumbnail });
  await Promise.resolve();
  assert.equal(image.src, thumbnail);
  assert.equal(image.hidden, false);
  preview.update("wa01", "https://outro.example");
  await ready();
  preview.clear();
  assert.equal(loads[1].signal.aborted, true);
  assert.equal(card.hidden, true);
  assert.equal(image.hidden, true);
});
