import assert from "node:assert/strict";
import test from "node:test";
import { normalizePhone, phoneToJid } from "../message-store.js";
import { WhatsAppManager } from "../whatsapp.js";

async function connectedManager(socketOverrides, messageStore = null) {
  const handlers = new Map();
  const authStore = {
    sessionId: "messaging-test",
    load: async () => ({
      state: {
        creds: {},
        keys: { get: async () => ({}), set: async () => {} },
      },
      saveCreds: async () => {},
    }),
  };
  const socket = {
    user: { id: "5521990000000@s.whatsapp.net" },
    ev: { on: (event, handler) => handlers.set(event, handler) },
    ...socketOverrides,
  };
  const pool = { query: async () => ({ rows: [] }) };
  const manager = new WhatsAppManager(pool, authStore, messageStore, {
    socketFactory: () => socket,
  });

  await manager.connect();
  await handlers.get("connection.update")({ connection: "open" });
  return { manager, handlers };
}

test("normaliza o número brasileiro com DDD 55 e preserva um DDI explícito", () => {
  assert.equal(normalizePhone("(55) 99000-0000"), "5555990000000");
  assert.equal(normalizePhone("5521990000000"), "5521990000000");
  assert.equal(normalizePhone("+1 203 555 0123"), "12035550123");
  assert.equal(phoneToJid("+1 203 555 0123"), "12035550123@s.whatsapp.net");
});

test("envio preserva o ID alocado e dispensa consultas de diagnóstico", async () => {
  const remoteJid = "12035550123@s.whatsapp.net";
  const messageId = "mensagem-teste";
  const text = "Mensagem de teste";
  const calls = [];
  const { manager } = await connectedManager({
    sendMessage: async (...args) => {
      calls.push(args);
      return {
        key: { id: messageId, remoteJid, fromMe: true },
        message: { conversation: text },
      };
    },
    onWhatsApp: async () => { calls.push("onWhatsApp"); },
    getUSyncDevices: async () => { calls.push("getUSyncDevices"); },
  });

  const result = await manager.sendText({ remoteJid, text, messageId });

  assert.deepEqual(calls, [[remoteJid, { text }, { messageId }]]);
  assert.equal(result.id, messageId);
  assert.equal(result.remoteJid, remoteJid);
  assert.equal(result.fromMe, true);
});

test("resposta de envio sem ID não é sucesso", async () => {
  const { manager } = await connectedManager({
    sendMessage: async () => ({ key: {} }),
  });

  await assert.rejects(
    manager.sendText({
      remoteJid: "5521980000000@s.whatsapp.net",
      text: "Mensagem de teste",
      messageId: "id-alocado",
    }),
    { code: "WHATSAPP_MESSAGE_ID_MISSING" },
  );
});

test("histórico de mensagens recebidas diferencia número de telefone de LID", async () => {
  const records = [];
  const mappingLookups = [];
  const alternateLid = "100000000001@lid";
  const mappedLid = "100000000002@lid";
  const unknownLid = "100000000003@lid";
  const { handlers } = await connectedManager({
    signalRepository: {
      lidMapping: {
        getPNForLID: async (lid) => {
          mappingLookups.push(lid);
          return lid === mappedLid ? "5521970000000:2@s.whatsapp.net" : null;
        },
      },
    },
  }, {
    recordInbound: async (record) => { records.push(record); },
  });
  const keys = [
    { id: "direto", remoteJid: "5521990000000:4@s.whatsapp.net" },
    { id: "alternativo", remoteJid: alternateLid, remoteJidAlt: "5521980000000@s.whatsapp.net" },
    { id: "mapeado", remoteJid: mappedLid },
    { id: "desconhecido", remoteJid: unknownLid },
  ];

  await handlers.get("messages.upsert")({
    type: "notify",
    messages: keys.map(key => ({ key, message: { conversation: "Mensagem de teste" } })),
  });

  assert.deepEqual(mappingLookups, [mappedLid, unknownLid]);
  assert.deepEqual(
    records.map(({ remoteJid, phone, whatsappMessageId }) => [remoteJid, phone, whatsappMessageId]),
    [
      [keys[0].remoteJid, "5521990000000", "direto"],
      [alternateLid, "5521980000000", "alternativo"],
      [mappedLid, "5521970000000", "mapeado"],
      [unknownLid, null, "desconhecido"],
    ],
  );
});
