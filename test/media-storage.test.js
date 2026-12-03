import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { createMediaStorage, MAX_MEDIA_BYTES } from "../media-storage.js";

async function fixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "mek-media-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = createMediaStorage({ directory });
  async function files() {
    const accounts = await readdir(directory);
    return (await Promise.all(accounts.map(account => readdir(join(directory, account))))).flat();
  }
  return { storage, files };
}

const example = {
  accountId: "primary",
  messageId: "3EB0001",
  mediaType: "image",
  mimeType: "Image/JPG",
  download: async () => Buffer.from("conteúdo"),
};

test("configuração vazia desativa o armazenamento e referências inválidas são recusadas", async t => {
  const { storage, files } = await fixture(t);
  assert.equal(createMediaStorage({ directory: "" }), null);
  assert.throws(() => createMediaStorage({ directory: "media" }), { code: "MEDIA_INVALID_DIRECTORY" });
  await assert.rejects(storage.put({ ...example, accountId: "../primary" }), { code: "MEDIA_INVALID_REFERENCE" });
  await assert.rejects(storage.open("primary", "../primary/conteudo"), { code: "MEDIA_INVALID_REFERENCE" });
  await assert.rejects(storage.open("primary/secondary", "a".repeat(64)), { code: "MEDIA_INVALID_REFERENCE" });
  assert.equal(await storage.open("primary", "a".repeat(64)), null);
  assert.deepEqual(await files(), []);
});

test("escreve e lê os bytes, normaliza PTT e guarda somente metadados seguros", async t => {
  const { storage } = await fixture(t);
  const bytes = Buffer.from("01234567");
  const metadata = await storage.put({
    ...example,
    mediaType: "ptt",
    mimeType: " Audio/Ogg; codecs=opus ",
    fileName: "../anterior\\áudio\r\n.ogg",
    duration: 12,
    caption: "Olá\0, equipe",
    declaredSize: String(bytes.byteLength),
    mediaKey: Buffer.from("secret"),
    raw: { apiToken: "secret" },
    download: async function*(signal) {
      assert.ok(signal instanceof AbortSignal);
      yield bytes.subarray(0, 4);
      yield bytes.subarray(4);
    },
  });
  assert.match(metadata.objectKey, /^[a-f0-9]{64}$/);
  assert.deepEqual(metadata, {
    objectKey: metadata.objectKey,
    mediaType: "PTT",
    mimeType: "audio/ogg",
    fileName: "áudio.ogg",
    size: bytes.byteLength,
    duration: 12,
    caption: "Olá, equipe",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const opened = await storage.open(example.accountId, metadata.objectKey);
  assert.equal(opened.size, bytes.byteLength);
  assert.deepEqual(await buffer(opened.stream), bytes);
});

test("não repete arquivos concorrentes e isola referências entre contas e mensagens", async t => {
  const { storage, files } = await fixture(t);
  const [first, second, third] = await Promise.all([
    storage.put(example),
    storage.put(example),
    storage.put(example),
  ]);
  assert.deepEqual(first, second);
  assert.deepEqual(first, third);
  assert.deepEqual(await files(), [first.objectKey]);

  const otherAccount = await storage.put({ ...example, accountId: "commercial" });
  const otherMessage = await storage.put({ ...example, messageId: "3EB0002" });
  assert.notEqual(otherAccount.objectKey, first.objectKey);
  assert.notEqual(otherMessage.objectKey, first.objectKey);
  assert.equal(await storage.open("commercial", first.objectKey), null);
  assert.equal(await storage.open("primary", otherAccount.objectKey), null);
  assert.deepEqual(new Set(await files()), new Set([first.objectKey, otherAccount.objectKey, otherMessage.objectKey]));
});

test("recusa tipo, declaração e stream inválidos antes de disponibilizar o arquivo", async t => {
  const { storage, files } = await fixture(t);
  const download = async () => assert.fail("não deveria iniciar o download");
  await assert.rejects(storage.put({ ...example, mimeType: "image/svg+xml", download }), { code: "MEDIA_UNSUPPORTED_MIME" });
  await assert.rejects(storage.put({ ...example, declaredSize: -1, download }), { code: "MEDIA_INVALID_SIZE" });
  await assert.rejects(storage.put({ ...example, declaredSize: MAX_MEDIA_BYTES + 1, download }), { code: "MEDIA_TOO_LARGE" });
  await assert.rejects(storage.put({ ...example, declaredSize: 1 }), { code: "MEDIA_SIZE_MISMATCH" });
  await assert.rejects(storage.put({ ...example, declaredSize: 20 }), { code: "MEDIA_SIZE_MISMATCH" });
  await assert.rejects(storage.put({ ...example, download: async () => Buffer.alloc(0) }), { code: "MEDIA_INVALID_SIZE" });
  let downloadSignal;
  await assert.rejects(storage.put({
    ...example,
    download: signal => {
      downloadSignal = signal;
      return [Buffer.from("parte válida"), "texto em vez de bytes"];
    },
  }), { code: "MEDIA_INVALID_DOWNLOAD" });
  assert.equal(downloadSignal.aborted, true);
  await assert.rejects(storage.put({
    ...example,
    download: async function*() {
      const chunk = Buffer.alloc(1024 * 1024);
      for (let bytes = 0; bytes <= MAX_MEDIA_BYTES; bytes += chunk.byteLength) yield chunk;
    },
  }), { code: "MEDIA_TOO_LARGE" });
  assert.deepEqual(await files(), []);
});
