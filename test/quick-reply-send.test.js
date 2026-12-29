import assert from "node:assert/strict";
import { generateWAMessageContent } from "@whiskeysockets/baileys";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import pg from "pg";
import { ensureSchema } from "../db.js";
import { getInboxConversation } from "../inbox-store.js";
import { createMediaStorage } from "../media-storage.js";
import { MessageStore } from "../message-store.js";
import { OutboundQueue } from "../outbound-queue.js";
import { listQuickReplies, removeQuickReplyMedia, replaceQuickReplyMedia, saveWhatsAppQuickReply, setQuickReplyCta } from "../quick-replies.js";
import { WhatsAppManager } from "../whatsapp.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const phone = "12025550169";
const jid = phone + "@s.whatsapp.net";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nBUAAAAASUVORK5CYII=", "base64");

test("imagem e legenda saem juntas uma única vez e ficam no histórico da mesma conta", {
  skip: !databaseUrl && "MEK_TEST_DATABASE_URL não definida", timeout: 20000,
}, async t => {
  const url = new URL(databaseUrl);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  const admin = new pg.Pool({ connectionString: url.href });
  const schema = "mek_quick_reply_send_" + randomUUID().replaceAll("-", "");
  await admin.query('CREATE SCHEMA "' + schema + '"');
  url.searchParams.set("options", "-c search_path=" + schema);
  const pool = new pg.Pool({ connectionString: url.href });
  const directory = await mkdtemp(join(tmpdir(), "mek-quick-reply-send-"));
  t.after(async () => {
    await pool.end();
    try { await admin.query('DROP SCHEMA "' + schema + '" CASCADE'); }
    finally {
      await admin.end();
      if (dirname(resolve(directory)) === resolve(tmpdir())) await rm(directory, { recursive: true, force: true });
    }
  });
  await ensureSchema(pool, { legacySession: "qr-live", legacyPhone: "12025550166" });
  await pool.query("INSERT INTO mek_accounts(id,name,provider,session_id,lock_key) VALUES ('b','Conta B','BAILEYS','qr-other','qr-other')");
  const mediaStorage = createMediaStorage({ directory });
  const sent = [];
  function account(id, sessionId) {
    const messageStore = new MessageStore(pool, { accountId: id, sessionId, mediaStorage });
    const manager = new WhatsAppManager(pool, { sessionId }, messageStore);
    manager.status = "CONNECTED";
    manager.socket = { sendMessage: async (target, content, { messageId }) => {
      sent.push({ account: id, target, content, messageId });
      return { key: { id: messageId, remoteJid: target, fromMe: true } };
    } };
    return { id, sessionId, messageStore, manager };
  }
  const primary = account("primary", "qr-live");
  const other = account("b", "qr-other");
  const queue = new OutboundQueue(pool, { mediaStorage, getAccounts: () => [primary, other], retryDelayMs: 0 });
  await primary.messageStore.recordInbound({ remoteJid: jid, phone, whatsappMessageId: "fixture-in", content: "Histórico" });
  await saveWhatsAppQuickReply(pool, primary.id, primary.sessionId,
    { providerId: "100", providerTimestamp: "101", shortcut: "modelo", message: "Legenda padrão" });
  const [item] = await listQuickReplies(pool, primary.id);
  const { media } = await replaceQuickReplyMedia(pool, primary.id, item.id,
    { buffer: png, mimeType: "image/png", fileName: "modelo.png" });
  const input = { accountId: primary.id, requestId: "quick-image", remoteJid: jid, phone,
    conversationId: "phone:" + phone, content: "Legenda editada", allowFailover: true,
    quickReplyMedia: { id: item.id, revision: media.sha256, sessionId: primary.sessionId } };
  await setQuickReplyCta(pool, primary.id, item.id, { title: "Ver detalhes", url: "https://example.com/evento" });
  const [{ cta }] = await listQuickReplies(pool, primary.id);
  const native = await queue.enqueue({ ...input, requestId: "quick-cta", cta });
  assert.equal(native.message.status, "CTA_PENDING");
  const legacy = await pool.query("SELECT id FROM mek_whatsapp_messages WHERE id=$1 AND status IN ('PENDING','RETRY_WAIT')",
    [native.message.id]);
  assert.equal(legacy.rowCount, 0);
  assert.equal((await queue.enqueue({ ...input, requestId: "quick-cta", cta })).duplicate, true);
  assert.equal((await queue.enqueue({ ...input, requestId: "quick-cta", cta: { ...cta, title: "Outra ação" } })).conflict, true);
  assert.equal((await queue.enqueue({ ...input, requestId: "quick-cta" })).conflict, true);
  await queue.dispatch(native.message.id);
  await queue.dispatch(native.message.id);
  const imageSend = sent.shift();
  assert.deepEqual(imageSend, { account: primary.id, target: jid, messageId: native.message.whatsapp_message_id,
    content: { interactive: { body: input.content, header: { image: png, mimetype: "image/png" },
      nativeFlow: { buttons: [{ type: "cta_url", text: cta.title, url: cta.url }] } } } });
  const imageMessage = await generateWAMessageContent(imageSend.content, {
    upload: async () => ({ mediaUrl: "https://mmg.whatsapp.net/fixture", directPath: "/fixture" }),
  });
  const imageCard = imageMessage.interactiveMessage ?? imageMessage.viewOnceMessage?.message?.interactiveMessage;
  assert.equal(imageCard.header.imageMessage.mimetype, "image/png");
  assert.equal(imageCard.body.text, input.content);
  assert.equal(imageCard.nativeFlowMessage.buttons[0].name, "cta_url");
  assert.deepEqual((await queue.get(native.message.id)).message_details.cta, cta);

  const textCta = await queue.enqueue({ ...input, requestId: "text-cta", quickReplyMedia: null, cta });
  await queue.dispatch(textCta.message.id);
  const sdkMessage = await generateWAMessageContent(sent.shift().content, {});
  const card = sdkMessage.interactiveMessage ?? sdkMessage.viewOnceMessage?.message?.interactiveMessage;
  assert.equal(card.body.text, input.content);
  const [button] = card.nativeFlowMessage.buttons;
  assert.equal(card.nativeFlowMessage.buttons.length, 1);
  assert.equal(button.name, "cta_url");
  assert.deepEqual(JSON.parse(button.buttonParamsJson), { display_text: cta.title, url: cta.url });

  await assert.rejects(queue.enqueue({ ...input, accountId: other.id,
    quickReplyMedia: { ...input.quickReplyMedia, sessionId: other.sessionId } }), { code: "QUICK_REPLY_MEDIA_NOT_FOUND" });
  await assert.rejects(queue.enqueue({ ...input,
    quickReplyMedia: { ...input.quickReplyMedia, revision: "0".repeat(64) } }), { code: "QUICK_REPLY_MEDIA_CHANGED" });
  const { message } = await queue.enqueue(input);
  assert.equal(message.dispatch_allow_failover, false);
  await removeQuickReplyMedia(pool, primary.id, item.id);
  assert.equal((await queue.enqueue(input)).duplicate, true);
  assert.equal((await queue.enqueue({ ...input, content: "Outra legenda" })).conflict, true);
  await queue.dispatch(message.id);
  await queue.dispatch(message.id);
  assert.deepEqual(sent, [{ account: primary.id, target: jid, messageId: message.whatsapp_message_id,
    content: { image: png, mimetype: "image/png", caption: input.content } }]);
  const row = await queue.get(message.id);
  assert.equal(row.status, "SENT");
  assert.equal(row.crm_conversation_id, input.conversationId);
  assert.equal(row.account_id, primary.id);
  const history = await getInboxConversation(pool, { accountIds: [primary.id, other.id], key: input.conversationId, limit: 10 });
  assert.ok(history.messages.some(message => message.direction === "INBOUND"));
  const image = history.messages.find(entry => entry.id === message.id);
  assert.equal(image.message_type, "IMAGE");
  assert.equal(image.media.caption, input.content);

  const pendingText = await queue.enqueue({ ...input, requestId: "quick-link-fallback", quickReplyMedia: null,
    quickReplyLinkPreview: true, content: "Texto enviável http://localhost", allowFailover: false });
  await queue.dispatch(pendingText.message.id);
  assert.deepEqual(sent[1].content, { text: "Texto enviável http://localhost", linkPreview: null });
});
