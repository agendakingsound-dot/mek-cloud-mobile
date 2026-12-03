import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { extractMessageContent, providerMessageTime } from "../whatsapp-message.js";

test("mensagens Baileys preservam texto e mídias de wrappers aninhados", async () => {
  assert.deepEqual(extractMessageContent({ message: { ephemeralMessage: { message: { extendedTextMessage: {
    text: "Olá\nmensagem de teste", contextInfo: { quotedMessage: { conversation: "privada" } },
  } } } } }), { type: "TEXT", text: "Olá\nmensagem de teste", details: {}, media: null });

  const examples = [
    ["imageMessage", "IMAGE"], ["audioMessage", "AUDIO"], ["audioMessage", "PTT"],
    ["videoMessage", "VIDEO"], ["documentMessage", "DOCUMENT"], ["stickerMessage", "STICKER"],
  ];
  for (const [field, type] of examples) {
    const bytes = Buffer.alloc(32, 7);
    const message = { key: { id: "fixture-media" }, message: {
      ephemeralMessage: { message: { viewOnceMessageV2Extension: { message: { [field]: {
        ptt: type === "PTT", mimetype: "audio/ogg; codecs=opus", fileName: "path\\arquivo.ext",
        seconds: 6, fileLength: { toString: () => "12" }, caption: "Legenda",
        mediaKey: bytes, url: "https://mmg.whatsapp.net/v/fixture?private=value",
      } } } } },
    } };
    let accesses = 0;
    const signal = new AbortController().signal;
    const parsed = extractMessageContent(message, (packet, seenSignal) => {
      accesses++;
      assert.equal(seenSignal, signal);
      assert.equal(packet.key.id, "fixture-media");
      assert.equal(packet.message[field].mediaKey, bytes);
      return Readable.from([Buffer.from("fixture")]);
    });
    assert.equal(parsed.type, type);
    assert.equal(parsed.details.viewOnce, true);
    assert.equal(parsed.details.caption, "Legenda");
    assert.equal(parsed.details.fileName, "arquivo.ext");
    assert.equal(parsed.details.mimeType, "audio/ogg");
    assert.equal(parsed.details.declaredSize, 12);
    assert.equal(extractMessageContent(message).media, null);
    assert.doesNotMatch(JSON.stringify(parsed), /private|mediaKey/);
    assert.equal(accesses, 0);
    const chunks = [];
    for await (const bytes of await parsed.media.download(signal)) chunks.push(bytes);
    assert.equal(Buffer.concat(chunks).toString(), "fixture");
    assert.equal(accesses, 1);
  }
});

test("mídia de origem inválida e sem chave fica apenas com metadados", () => {
  const open = () => assert.fail("transferência inesperada");
  for (const imageMessage of [
    { url: "http://mmg.whatsapp.net/v/fixture", mediaKey: Buffer.alloc(32) },
    { url: "https://mmg.whatsapp.net.invalid/v/fixture", mediaKey: Buffer.alloc(32) },
    { directPath: "//invalid/v/fixture", mediaKey: Buffer.alloc(32) },
    { url: "https://mmg.whatsapp.net/v/fixture" },
  ]) {
    const record = extractMessageContent({ imageMessage }, open);
    assert.equal(record.type, "IMAGE");
    assert.equal(record.media, null);
  }
});

test("contato e localização expõem somente campos seguros e hora do provedor permanece exata", () => {
  const contact = extractMessageContent({ contactMessage: { displayName: "Cliente teste",
    vcard: "BEGIN:VCARD\r\nTEL;TYPE=CELL:+1 (202) 555-0101\r\nEMAIL:interna@example.test\r\nEND:VCARD" } });
  assert.deepEqual(contact.details, { contact: { name: "Cliente teste", phones: ["+12025550101"] } });
  const location = extractMessageContent({ locationMessage: { degreesLatitude: 0, degreesLongitude: -42,
    name: "Evento", address: "Local de teste", url: "https://example.test/private", jpegThumbnail: Buffer.alloc(20) } });
  assert.deepEqual(location.details, { location: { latitude: 0, longitude: -42, name: "Evento", address: "Local de teste" } });
  assert.deepEqual(providerMessageTime({ toString: () => "1760000000" }), { seconds: 1760000000,
    occurredAt: "2025-10-09T08:53:20.000Z" });
  assert.equal(providerMessageTime("-1"), null);
});
