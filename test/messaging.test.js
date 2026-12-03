import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import test from "node:test";
import { getMediaKeys } from "@whiskeysockets/baileys";
import { Agent } from "undici";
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

test("histórico próprio usa a hora do provedor e reserva o download Baileys até o armazenamento pedir", async t => {
  const records = [];
  const remoteJid = "12025550112@s.whatsapp.net";
  const key = Buffer.alloc(32, 6);
  const { cipherKey, iv } = await getMediaKeys(key, "image");
  const encrypt = createCipheriv("aes-256-cbc", cipherKey, iv);
  const sample = Buffer.from("anexo de teste");
  const body = Buffer.concat([encrypt.update(sample), encrypt.final(), Buffer.alloc(10)]);
  let response = "normal";
  const transport = t.mock.method(Agent.prototype, "dispatch", (options, handler) => {
    assert.equal(String(options.origin), "https://mmg.whatsapp.net");
    assert.equal(options.path, "/v/fixture");
    queueMicrotask(() => {
      handler.onConnect(error => queueMicrotask(() => handler.onError(error)), {});
      if (response === "redirect") {
        handler.onHeaders(302, [Buffer.from("Location"), Buffer.from("https://media.example.test")], () => {}, "Found");
      } else {
        handler.onHeaders(200, [], () => {}, "OK");
        if (response === "stall") return;
        handler.onData(body);
      }
      handler.onComplete([]);
    });
    return true;
  });
  const { handlers } = await connectedManager({}, {
    recordInbound: async (record) => { records.push(record); },
  });
  const image = { ephemeralMessage: { message: { imageMessage: { mediaKey: key, directPath: "/v/fixture",
    mimetype: "image/jpeg", caption: "Legenda" } } } };
  const packet = { key: { id: "history-native-outbound", fromMe: true, remoteJid },
    message: image, messageTimestamp: 1760000000, pushName: "Nome próprio" };
  await handlers.get("messages.upsert")({ type: "append", messages: [packet,
    { ...packet, key: { id: "history-inbound", fromMe: false, remoteJid } }] });

  assert.equal(records.length, 2);
  const [record, archived] = records;
  assert.equal(record.direction, "OUTBOUND");
  assert.equal(archived.direction, "INBOUND");
  assert.equal(archived.notifyInbound, false);
  assert.equal(archived.content, "Legenda");
  assert.equal(record.messageType, "IMAGE");
  assert.equal(record.occurredAt, "2025-10-09T08:53:20.000Z");
  assert.equal(record.rawPayload.pushName, null);
  assert.doesNotMatch(JSON.stringify(record.rawPayload), /mediaKey|directPath|Legenda/);
  assert.equal(transport.mock.callCount(), 0);
  const stream = await record.media.download();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), sample);

  const signal = AbortSignal.abort(new Error("fixture-cancelled"));
  await assert.rejects(record.media.download(signal), /fixture-cancelled/);
  assert.equal(transport.mock.callCount(), 1);
  response = "redirect";
  await assert.rejects(record.media.download(), error => error.cause?.message === "WHATSAPP_MEDIA_ORIGIN_BLOCKED");
  assert.equal(transport.mock.callCount(), 2);
  response = "stall";
  const controller = new AbortController();
  const stalled = await record.media.download(controller.signal);
  controller.abort(new Error("fixture-interrupted"));
  await assert.rejects(stalled.toArray(), /fixture-interrupted/);
});
