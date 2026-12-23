import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import {
  ensureQuickRepliesSchema, getQuickReplyMedia, listQuickReplies, MAX_QUICK_REPLY_MEDIA_BYTES,
  removeQuickReplyMedia, replaceQuickReplyMedia, saveWhatsAppQuickReply,
} from "../quick-replies.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nBUAAAAASUVORK5CYII=", "base64");
const transparentPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=", "base64");
const pngUpload = { buffer: png, mimeType: "image/png", fileName: "../Catálogo.svg" };

test("anexo rejeita volume acima do limite, tipo disfarçado e imagem incompleta", async () => {
  const db = { query() { assert.fail("Imagem inválida não deve chegar ao PostgreSQL"); } };
  const upload = value => replaceQuickReplyMedia(db, "a", "1", value);
  await assert.rejects(upload({ ...pngUpload, buffer: Buffer.alloc(MAX_QUICK_REPLY_MEDIA_BYTES + 1) }),
    { status: 413 });
  await assert.rejects(upload({ ...pngUpload, buffer: Buffer.alloc(0) }), { status: 400 });
  await assert.rejects(upload({ ...pngUpload, mimeType: "image/jpeg" }), { status: 415 });
  await assert.rejects(upload({ ...pngUpload, mimeType: "image/svg+xml" }), { status: 415 });
  await assert.rejects(upload({ ...pngUpload, buffer: Buffer.from("<svg/>") }), { status: 415 });
  await assert.rejects(upload({ ...pngUpload, buffer: png.subarray(0, -1) }), { status: 415 });
  assert.equal(await replaceQuickReplyMedia(db, "a", "9223372036854775808", pngUpload), null);
});

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
test("anexo local sobrevive à edição e à reconexão e só a conta e sessão titulares podem lê-lo ou removê-lo", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 20000,
}, async t => {
  const schema = "mek_reply_image_test_" + randomUUID().replaceAll("-", "");
  const url = new URL(databaseUrl);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new pg.Pool({ connectionString: url.href });
  url.searchParams.set("options", "-c search_path=" + schema);
  let pool = new pg.Pool({ connectionString: url.href });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await pool.query(`CREATE TABLE mek_accounts (id text PRIMARY KEY,session_id text NOT NULL,
    provider text NOT NULL,pending_session_id text);
    INSERT INTO mek_accounts VALUES ('a','s1','BAILEYS',NULL),('b','s2','BAILEYS',NULL)`);
  await ensureQuickRepliesSchema(pool);
  const reply = { providerId: "100", providerTimestamp: "100", shortcut: "dep", message: "Primeira versão" };
  await saveWhatsAppQuickReply(pool, "a", "s1", reply);
  await saveWhatsAppQuickReply(pool, "b", "s2", { ...reply, message: "Outra conta" });
  const [before] = await listQuickReplies(pool, "a");
  const initial = await replaceQuickReplyMedia(pool, "a", before.id, pngUpload);
  assert.equal(initial.message, before.message);
  assert.deepEqual(initial.media, { type: "IMAGE", mimeType: "image/png", fileName: "Catálogo.png",
    size: png.length, source: "LOCAL", sha256: createHash("sha256").update(png).digest("hex") });
  assert.equal(initial.mediaSyncStatus, "unavailable_from_provider");

  assert.equal(await getQuickReplyMedia(pool, "b", before.id), null);
  assert.equal(await replaceQuickReplyMedia(pool, "b", before.id, pngUpload), null);
  assert.equal(await removeQuickReplyMedia(pool, "b", before.id), null);
  assert.equal((await listQuickReplies(pool, "b"))[0].media, null);

  await saveWhatsAppQuickReply(pool, "a", "s1", { ...reply, providerTimestamp: "101", message: "Nova versão" });
  await saveWhatsAppQuickReply(pool, "a", "s1", reply);
  await pool.end();
  pool = new pg.Pool({ connectionString: url.href });
  await ensureQuickRepliesSchema(pool);
  assert.deepEqual(await listQuickReplies(pool, "a"), [{ ...initial, message: "Nova versão" }]);
  assert.deepEqual(await getQuickReplyMedia(pool, "a", before.id), { ...initial.media, buffer: png, sessionId: "s1" });

  await pool.query("UPDATE mek_accounts SET session_id='another' WHERE id='a'");
  assert.equal(await removeQuickReplyMedia(pool, "a", before.id), null);
  assert.equal(await getQuickReplyMedia(pool, "a", before.id), null);
  assert.deepEqual(await listQuickReplies(pool, "a"), []);
  await pool.query("UPDATE mek_accounts SET session_id='s1' WHERE id='a'");
  const replacement = await replaceQuickReplyMedia(pool, "a", before.id, { ...pngUpload, buffer: transparentPng });
  assert.notEqual(replacement.media.sha256, initial.media.sha256);
  assert.deepEqual((await getQuickReplyMedia(pool, "a", before.id)).buffer, transparentPng);
  const removed = await removeQuickReplyMedia(pool, "a", before.id);
  assert.deepEqual(removed, { ...replacement, media: null });
  assert.equal(await getQuickReplyMedia(pool, "a", before.id), null);
  assert.deepEqual(await listQuickReplies(pool, "a"), [removed]);
});
