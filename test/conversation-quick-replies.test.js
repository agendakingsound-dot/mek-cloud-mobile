import assert from "node:assert/strict";
import test from "node:test";
import { createQuickReplyPicker } from "../public/assets/conversation-quick-replies.js";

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
  const view = { account: "wa01", document, textarea, popup, list, status, requests: [], inserted: [] };
  view.picker = createQuickReplyPicker({
    root, textarea, popup, list, status, getAccount: () => view.account,
    load: (account, signal) => new Promise(resolve => view.requests.push({ account, signal, resolve })),
    onInsert: () => view.inserted.push(textarea.value),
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
