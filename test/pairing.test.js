import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { normalizePairingPhone, WhatsAppManager } from "../whatsapp.js";

const pairingPhone = "5521999999999";
const anotherPhone = "5521988888888";

function makeManager(creds = {}) {
  const ev = new EventEmitter();
  const socket = {
    user: null,
    ev,
    closed: false,
    end() { this.closed = true; },
  };
  const calls = { created: 0, saved: 0 };
  const authStore = {
    sessionId: "pairing-test",
    hasRegisteredCreds: async () => Boolean(creds.registered),
    load: async () => ({
      state: { creds, keys: {} },
      saveCreds: async () => { calls.saved += 1; },
    }),
  };
  const states = new EventEmitter();
  const pool = { query: async (_sql, values) => { states.emit(values[1]); } };
  const manager = new WhatsAppManager(pool, authStore, null, {
    pairingPhone,
    socketFactory: () => {
      calls.created += 1;
      return socket;
    },
  });
  return { manager, socket, calls, states };
}

test("normaliza números brasileiros e aceita DDI explícito", () => {
  assert.equal(normalizePairingPhone("(21) 99999-9999"), pairingPhone);
  assert.equal(normalizePairingPhone("+55 (21) 99999-9999"), pairingPhone);
  assert.equal(normalizePairingPhone("+1 202 555 0100"), "12025550100");
  assert.throws(() => normalizePairingPhone("(21) 9999-ABCD"), /INVALID_PHONE_NUMBER/);
});

test("credenciais cadastradas para outra conta não abrem socket", async () => {
  const { manager, calls } = makeManager({
    registered: true,
    me: { id: `${anotherPhone}:3@s.whatsapp.net` },
  });
  await manager.initialize();
  assert.equal(manager.getPublicStatus().status, "ACCOUNT_MISMATCH");
  assert.equal(manager.getPublicStatus().connected, false);
  assert.equal(manager.getPublicStatus().pairingPhone, undefined);
  assert.equal(manager.getAdminStatus().pairingPhone, pairingPhone);
  assert.equal(calls.created, 0);
});

test("conexões concorrentes compartilham o socket e a conta correta fica online", async () => {
  const { manager, socket, calls, states } = makeManager({
    registered: true,
    me: { id: `${pairingPhone}:3@s.whatsapp.net` },
  });
  await Promise.all([manager.connect(), manager.connect()]);
  assert.equal(calls.created, 1);
  socket.user = { id: `${pairingPhone}:3@s.whatsapp.net` };
  const connected = once(states, "CONNECTED");
  socket.ev.emit("connection.update", { connection: "open" });
  await connected;
  assert.equal(manager.getAdminStatus().phone, pairingPhone);
  assert.equal(manager.getPublicStatus().connected, true);
});

test("selecionar outra conta pelo QR rejeita o vínculo e não grava suas credenciais", async () => {
  const creds = {};
  const { manager, socket, calls, states } = makeManager(creds);
  await manager.connect();
  const mismatch = once(states, "ACCOUNT_MISMATCH");
  creds.me = { id: `${anotherPhone}:3@s.whatsapp.net` };
  socket.ev.emit("creds.update");
  await mismatch;
  socket.ev.emit("connection.update", { connection: "open" });
  assert.equal(socket.closed, true);
  assert.equal(manager.socket, null);
  assert.equal(manager.getPublicStatus().connected, false);
  assert.equal(calls.saved, 0);
});
