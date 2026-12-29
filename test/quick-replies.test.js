import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { processSyncAction } from "@whiskeysockets/baileys";
import pg from "pg";
import { ensureQuickRepliesSchema, listQuickReplies, saveWhatsAppQuickReply, setQuickReplyCta } from "../quick-replies.js";
import { WhatsAppManager } from "../whatsapp.js";

test("Baileys encaminha a resposta rápida da sessão sem enviar mensagens", async () => {
  const writes = [];
  const socket = { ev: new EventEmitter() };
  const auth = {
    sessionId: "sessao-a",
    load: async () => ({ state: { creds: { registered: true }, keys: {} }, saveCreds: async () => {} }),
  };
  const manager = new WhatsAppManager({
    async query(sql, values) {
      if (sql.includes("INSERT INTO mek_quick_replies")) writes.push(values);
      return { rows: [] };
    },
  }, auth, { accountId: "conta-a" }, { socketFactory: () => socket });
  try {
    await manager.connect();
    const action = (timestamp, quickReplyAction) => processSyncAction({
      index: ["quick_reply", "100"],
      syncAction: { value: { timestamp, quickReplyAction } },
    }, socket.ev);
    action(101, { shortcut: "/dep", message: "Texto de teste\nSegunda linha" });
    action(102, { deleted: true });
    await setImmediate();
    assert.deepEqual(writes, [
      ["conta-a", "sessao-a", "100", "101", "dep", "Texto de teste\nSegunda linha", true],
      ["conta-a", "sessao-a", "100", "102", "", "", false],
    ]);
  } finally {
    manager.clearPairingTimer();
    manager.clearReconnectTimer();
  }
});

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
test("PostgreSQL conserva o ID em edição, replay e reload, isolado pela conta e sessão", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida",
}, async (t) => {
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname));
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  t.after(async () => {
    try { await db.query("ROLLBACK"); }
    finally { await db.end(); }
  });
  const schema = "mek_quick_reply_test_" + randomUUID().replaceAll("-", "");
  await db.query(`BEGIN; CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema};
    CREATE TABLE mek_accounts(id text PRIMARY KEY, session_id text NOT NULL, provider text NOT NULL,
      pending_session_id text, retired_at timestamptz);
    INSERT INTO mek_accounts (id,session_id,provider) VALUES ('a','s1','BAILEYS'),('b','s2','BAILEYS')`);
  await ensureQuickRepliesSchema(db);
  const reply = { providerId: "100", providerTimestamp: "101", shortcut: "/dep", message: "Primeira versão" };
  await saveWhatsAppQuickReply(db, "a", "s1", reply);
  await saveWhatsAppQuickReply(db, "b", "s2", { ...reply, message: "Resposta de outra conta" });
  await saveWhatsAppQuickReply(db, "a", "s2", { ...reply, providerId: "200" });
  const [original] = await listQuickReplies(db, "a");
  assert.deepEqual(await listQuickReplies(db, "a"), [{
    id: original.id, shortcut: "dep", message: "Primeira versão",
    media: null, cta: null, mediaSyncStatus: "unavailable_from_provider",
  }]);
  assert.equal((await listQuickReplies(db, "b"))[0].message, "Resposta de outra conta");

  const cta = { title: "Ver detalhes", url: "https://example.com/evento" };
  assert.equal(await setQuickReplyCta(db, "b", original.id, cta), null);
  assert.deepEqual((await setQuickReplyCta(db, "a", original.id, cta)).cta, cta);

  const edited = { ...reply, providerTimestamp: "102", message: "Nova versão" };
  await saveWhatsAppQuickReply(db, "a", "s1", edited);
  await saveWhatsAppQuickReply(db, "a", "s1", edited);
  await saveWhatsAppQuickReply(db, "a", "s1", reply);
  await ensureQuickRepliesSchema(db);
  assert.deepEqual(await listQuickReplies(db, "a"), [{ ...original, message: "Nova versão", cta }]);

  await saveWhatsAppQuickReply(db, "a", "s1", { providerId: "100", providerTimestamp: "103", deleted: true });
  await saveWhatsAppQuickReply(db, "a", "s1", edited);
  assert.deepEqual(await listQuickReplies(db, "a"), []);
  assert.equal((await listQuickReplies(db, "b")).length, 1);
});
