import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { normalizePairingPhone, WhatsAppManager } from "../whatsapp.js";

const pairingPhone = "5521999999999";
const anotherPhone = "5521988888888";
const jid = (phone) => phone + ":3@s.whatsapp.net";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function makeManager(t, options = {}) {
  const calls = { created: 0, saved: 0, cleared: 0, confirmed: [] };
  const sockets = [];
  let persisted = structuredClone(options.creds || {});
  const authStore = {
    sessionId: "pairing-test",
    hasRegisteredCreds: async () => Boolean(persisted.registered),
    clear: async () => { calls.cleared += 1; persisted = {}; },
    load: async () => {
      const creds = structuredClone(persisted);
      return {
        state: { creds, keys: {} },
        saveCreds: async () => {
          await options.beforeSave?.();
          calls.saved += 1;
          persisted = structuredClone(creds);
        },
      };
    },
  };
  const manager = new WhatsAppManager({ query: async () => {} }, authStore, null, {
    pairingPhone,
    pendingPairing: options.pendingPairing,
    pairingTimeoutMs: options.pairingTimeoutMs,
    onSessionConfirmed: async (phone) => {
      calls.confirmed.push(phone);
      await options.onSessionConfirmed?.();
    },
    socketFactory: ({ auth: { creds } }) => {
      const socket = {
        creds,
        ev: new EventEmitter(),
        get user() { return this.identity ?? creds.me; },
        end() { this.closed = true; },
        async event(name, data) {
          await Promise.all(this.ev.listeners(name).map((handler) => handler(data)));
        },
        async requestPairingCode(phone) {
          creds.me = { id: phone + "@s.whatsapp.net", name: "~" };
          creds.pairingCode = "ABCDEFGH";
          await this.event("creds.update", creds);
          if (this.rejectCode) throw new Error("NETWORK_ERROR");
          return creds.pairingCode;
        },
      };
      calls.created += 1;
      sockets.push(socket);
      return socket;
    },
  });
  t.after(() => {
    manager.generation += 1;
    manager.clearPairingTimer();
    manager.clearReconnectTimer();
  });
  return { manager, calls, sockets, getPersisted: () => persisted };
}

function signedIdentity(phone) {
  return { me: { id: jid(phone), name: "Conta de teste" }, account: { details: Buffer.of(1) } };
}

async function showQr(socket) {
  await socket.event("connection.update", { qr: "test-qr" });
}

function disconnect(socket, statusCode) {
  return socket.event("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode } } },
  });
}

test("normaliza números brasileiros e aceita DDI explícito", () => {
  assert.equal(normalizePairingPhone("(21) 99999-9999"), pairingPhone);
  assert.equal(normalizePairingPhone("+55 (21) 99999-9999"), pairingPhone);
  assert.equal(normalizePairingPhone("+1 202 555 0100"), "12025550100");
  assert.throws(() => normalizePairingPhone("(21) 9999-ABCD"), /INVALID_PHONE_NUMBER/);
});

test("credenciais registradas para outra conta são preservadas", async (t) => {
  const creds = { registered: true, me: { id: jid(anotherPhone) } };
  const { manager, calls, getPersisted } = makeManager(t, { creds });
  await manager.initialize();
  assert.equal(manager.getPublicStatus().status, "PAIRING_FAILED");
  assert.equal(manager.getAdminStatus().lastDisconnectReason, "WHATSAPP_ACCOUNT_MISMATCH");
  assert.equal(manager.getPublicStatus().pairingPhone, undefined);
  assert.equal(manager.getAdminStatus().pairingPhone, pairingPhone);
  await assert.rejects(manager.connect(), { code: "WHATSAPP_ACCOUNT_MISMATCH" });
  assert.equal(calls.created, 0);
  assert.equal(calls.cleared, 0);
  assert.deepEqual(getPersisted(), creds);
});

test("só fica online depois que a conexão abre e o número real é confirmado", async (t) => {
  const entered = deferred();
  const release = deferred();
  const { manager, sockets, calls, getPersisted } = makeManager(t, {
    creds: { registered: true, me: { id: "123456@lid" } },
    pendingPairing: true,
    onSessionConfirmed: async () => { entered.resolve(); await release.promise; },
  });
  await Promise.all([manager.connect(), manager.connect()]);
  assert.equal(calls.created, 1);
  sockets[0].identity = { id: jid(pairingPhone), name: "Conta de teste" };
  const opening = sockets[0].event("connection.update", { connection: "open" });
  await entered.promise;
  try {
    assert.equal(manager.getPublicStatus().connected, false);
    assert.equal(getPersisted().me.id, jid(pairingPhone));
    assert.equal(manager.pendingPairing, true);
  } finally {
    release.resolve();
    await opening;
  }
  assert.deepEqual(calls.confirmed, [pairingPhone]);
  assert.equal(manager.getAdminStatus().phone, pairingPhone);
  assert.equal(manager.getPublicStatus().connected, true);
  assert.equal(manager.pendingPairing, false);
});

test("o número provisório do código não comprova a conta ou persiste credenciais", async (t) => {
  const { manager, sockets, calls } = makeManager(t, { pendingPairing: true });
  await manager.connect();
  const socket = sockets[0];
  await showQr(socket);
  assert.equal(await manager.requestPairingCode(pairingPhone), "ABCDEFGH");
  socket.creds.registered = true;
  await socket.event("creds.update", { registered: true });
  assert.deepEqual(calls.confirmed, []);
  assert.equal(calls.saved, 0);
  await socket.event("connection.update", { connection: "open" });
  assert.equal(manager.getPublicStatus().connected, false);
  assert.equal(manager.getAdminStatus().lastDisconnectReason, "WHATSAPP_ACCOUNT_UNVERIFIED");
  assert.equal(calls.cleared, 1);
});

test("uma falha na emissão do código preserva o QR para completar o vínculo", async (t) => {
  const { manager, sockets, calls } = makeManager(t);
  await manager.connect();
  const socket = sockets[0];
  await showQr(socket);
  const qr = manager.qrDataUrl;
  socket.rejectCode = true;
  await assert.rejects(manager.requestPairingCode(pairingPhone), /NETWORK_ERROR/);
  assert.equal(socket.closed, undefined);
  assert.equal(manager.qrDataUrl, qr);
  assert.equal(socket.creds.me, undefined);
  assert.equal(socket.creds.pairingCode, undefined);
  const signed = signedIdentity(pairingPhone);
  Object.assign(socket.creds, signed);
  await socket.event("creds.update", signed);
  assert.deepEqual(calls.confirmed, []);
  await socket.event("connection.update", { connection: "open" });
  assert.equal(manager.getPublicStatus().connected, true);
  assert.deepEqual(calls.confirmed, [pairingPhone]);
});

test("selecionar outra conta por QR limpa só a tentativa e permite recomeçar", async (t) => {
  const { manager, sockets, calls, getPersisted } = makeManager(t, { pendingPairing: true });
  await manager.connect();
  const socket = sockets[0];
  const signed = signedIdentity(anotherPhone);
  Object.assign(socket.creds, signed);
  await socket.event("creds.update", signed);
  assert.deepEqual(calls.confirmed, []);
  await socket.event("connection.update", { connection: "open" });
  assert.equal(manager.getAdminStatus().lastDisconnectReason, "WHATSAPP_ACCOUNT_MISMATCH");
  assert.equal(socket.closed, true);
  assert.equal(manager.getPublicStatus().connected, false);
  assert.equal(calls.cleared, 1);
  assert.deepEqual(getPersisted(), {});
  await manager.connect();
  assert.equal(calls.created, 2);
});

test("o reinício 515 aguarda a gravação e confirma o número na abertura seguinte", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = deferred();
  const release = deferred();
  const { manager, sockets, calls } = makeManager(t, {
    pendingPairing: true,
    beforeSave: async () => { entered.resolve(); await release.promise; },
  });
  await manager.connect();
  const socket = sockets[0];
  const signed = signedIdentity(pairingPhone);
  Object.assign(socket.creds, signed);
  const saving = socket.event("creds.update", signed);
  await entered.promise;
  const closing = disconnect(socket, 515);
  t.mock.timers.tick(1000);
  assert.equal(calls.created, 1);
  release.resolve();
  await Promise.all([saving, closing]);
  t.mock.timers.tick(250);
  await setImmediate();
  assert.equal(calls.created, 2);
  assert.equal(sockets[1].creds.registered, true);
  assert.equal(sockets[1].creds.me.id, jid(pairingPhone));
  assert.deepEqual(calls.confirmed, []);
  await sockets[1].event("connection.update", { connection: "open" });
  assert.equal(manager.getPublicStatus().connected, true);
  assert.deepEqual(calls.confirmed, [pairingPhone]);
});

test("uma tentativa não registrada expira com limpeza", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { manager, calls, sockets } = makeManager(t, { pairingTimeoutMs: 20 });
  await manager.connect();
  t.mock.timers.tick(20);
  await setImmediate();
  assert.equal(sockets[0].closed, true);
  assert.equal(manager.getPublicStatus().status, "PAIRING_FAILED");
  assert.equal(calls.cleared, 1);
});

test("a desvinculação confirmada pelo WhatsApp remove as credenciais da sessão ativa", async (t) => {
  const { manager, sockets, calls, getPersisted } = makeManager(t, {
    creds: { ...signedIdentity(pairingPhone), registered: true },
  });
  await manager.connect();
  await sockets[0].event("connection.update", { connection: "open" });
  assert.equal(manager.getPublicStatus().connected, true);
  await disconnect(sockets[0], 401);
  assert.equal(manager.getPublicStatus().status, "LOGGED_OUT");
  assert.equal(manager.getAdminStatus().pairingPhone, pairingPhone);
  assert.equal(calls.cleared, 1);
  assert.deepEqual(getPersisted(), {});
});

test("reinícios solicitados pelo WhatsApp têm um limite por tentativa", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { manager, calls, sockets } = makeManager(t);
  await manager.connect();
  for (let index = 0; index < 7; index++) {
    await disconnect(sockets[index], 515);
    t.mock.timers.tick(250);
    await setImmediate();
  }
  assert.equal(calls.created, 7);
  assert.equal(manager.getPublicStatus().status, "PAIRING_FAILED");
  assert.equal(calls.cleared, 1);
});
