import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { ensureSchema } from "../db.js";
import { ensureMessagingAccountsSchema, MessageStore } from "../message-store.js";

const { Pool } = pg;
const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const unavailable = { code: "WHATSAPP_NOT_CONNECTED", message: "Conexão indisponível" };

function outbound(requestId, messageId) {
  return {
    requestId,
    messageId,
    phone: "5521990000000",
    remoteJid: "5521990000000@s.whatsapp.net",
    content: "Mensagem de teste",
  };
}

test("reservas e entregas mantêm o histórico consistente no PostgreSQL", {
  skip: databaseUrl ? false : "MEK_TEST_DATABASE_URL não definida",
  timeout: 30000,
}, async (t) => {
  const schema = `mek_test_${randomUUID().replaceAll("-", "")}`;
  const isolatedUrl = new URL(databaseUrl);
  isolatedUrl.searchParams.set("options", `-c search_path=${schema}`);
  const setup = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  const pool = new Pool({ connectionString: isolatedUrl.href, connectionTimeoutMillis: 5000 });
  let schemaCreated = false;

  t.after(async () => {
    try {
      await pool.end();
    } finally {
      try {
        if (schemaCreated) await setup.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await setup.end();
      }
    }
  });

  await setup.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  const { rows: [{ current_schema: currentSchema }] } = await pool.query("SELECT current_schema()");
  assert.equal(currentSchema, schema);
  await ensureSchema(pool);
  const store = new MessageStore(pool);

  await t.test("requisições concorrentes compartilham o ID da única reserva vencedora", async () => {
    const first = outbound("concorrente", "candidato-a");
    const second = outbound("concorrente", "candidato-b");
    const reservations = await Promise.all([
      store.reserveOutbound(first),
      store.reserveOutbound(second),
    ]);

    const owners = reservations.filter(reservation => !reservation.duplicate);
    assert.equal(owners.length, 1);
    const winningId = owners[0].message.whatsapp_message_id;
    assert.ok([first.messageId, second.messageId].includes(winningId));
    assert.deepEqual(reservations.map(({ message }) => message.whatsapp_message_id), [winningId, winningId]);
  });

  await t.test("a mesma mensagem pode ser retomada após indisponibilidade antes do envio", async () => {
    const initial = outbound("retomada", "id-antigo");
    const reservation = await store.reserveOutbound(initial);
    assert.equal((await store.markError(initial.requestId, initial.messageId, unavailable)).status, "ERROR");

    const modified = await store.reserveOutbound({
      ...initial,
      messageId: "id-texto-diferente",
      content: "Outro texto",
    });
    assert.equal(modified.duplicate, true);
    assert.equal(modified.message.whatsapp_message_id, initial.messageId);
    assert.equal(modified.message.content, initial.content);

    const anotherPhone = await store.reserveOutbound({
      ...initial,
      messageId: "id-destino-diferente",
      phone: "5521980000000",
      remoteJid: "5521980000000@s.whatsapp.net",
    });
    assert.equal(anotherPhone.duplicate, true);
    assert.equal(anotherPhone.message.phone, initial.phone);

    const retry = await store.reserveOutbound({ ...initial, messageId: "id-novo" });
    assert.equal(retry.duplicate, false);
    assert.equal(retry.message.id, reservation.message.id);
    assert.equal(retry.message.whatsapp_message_id, "id-novo");
    assert.equal(retry.message.error_code, null);
    assert.equal(retry.message.error_message, null);

    assert.equal(await store.markError(initial.requestId, initial.messageId, unavailable), null);
    assert.equal(await store.markSent(initial.requestId, initial.messageId), null);
    const stillPending = await store.getByRequestId(initial.requestId);
    assert.equal(stillPending.whatsapp_message_id, "id-novo");
    assert.equal(stillPending.status, "PENDING");
  });

  await t.test("uma falha antiga sem ID pode ser retomada com um ID novo", async () => {
    const initial = outbound("retomada-legada", "id-legado-novo");
    const { rows: [legacy] } = await pool.query(
      `INSERT INTO mek_whatsapp_messages
       (request_id, direction, remote_jid, phone, content, status, error_code)
       VALUES ($1, 'OUTBOUND', $2, $3, $4, 'ERROR', 'WHATSAPP_NOT_CONNECTED')
       RETURNING id, whatsapp_message_id`,
      [initial.requestId, initial.remoteJid, initial.phone, initial.content],
    );
    assert.equal(legacy.whatsapp_message_id, null);

    const retry = await store.reserveOutbound(initial);
    assert.equal(retry.duplicate, false);
    assert.equal(retry.message.id, legacy.id);
    assert.equal(retry.message.whatsapp_message_id, initial.messageId);
    assert.equal(retry.message.status, "PENDING");
  });

  await t.test("falha de resultado incerto continua vinculada à tentativa original", async () => {
    const initial = outbound("falha-incerta", "id-incerto");
    await store.reserveOutbound(initial);
    const ambiguous = { code: "WHATSAPP_MESSAGE_ID_MISSING", message: "Sem ID confirmado" };
    assert.equal((await store.markError(initial.requestId, initial.messageId, ambiguous)).status, "ERROR");

    const retry = await store.reserveOutbound({ ...initial, messageId: "id-nao-enviado" });
    assert.equal(retry.duplicate, true);
    assert.equal(retry.message.whatsapp_message_id, initial.messageId);
    assert.equal(retry.message.error_code, ambiguous.code);
  });

  await t.test("confirmação de leitura antes do registro de envio é preservada", async () => {
    const message = outbound("lida-primeiro", "id-lida");
    await store.reserveOutbound(message);
    const receipt = await store.updateDeliveryByWhatsAppId(message.messageId, "READ");
    assert.equal(receipt.status, "READ");
    assert.ok(receipt.delivered_at instanceof Date);
    assert.ok(receipt.read_at instanceof Date);

    const sent = await store.markSent(message.requestId, message.messageId, { sent: true });
    assert.equal(sent.status, "READ");
    assert.ok(sent.sent_at instanceof Date);
    assert.deepEqual(sent.raw_payload, { sent: true });
    for (const earlierStatus of ["PENDING", "SERVER_ACK", "DELIVERED", "ERROR"]) {
      assert.equal(await store.updateDeliveryByWhatsAppId(message.messageId, earlierStatus), null);
    }

    const final = await store.getByRequestId(message.requestId);
    assert.equal(final.status, "READ");
    assert.deepEqual(final.delivered_at, receipt.delivered_at);
    assert.deepEqual(final.read_at, receipt.read_at);
  });

  await t.test("caixa de conversas reúne o número conhecido e mantém identificadores sem número separados", async () => {
    const phone = "5521961016088";
    await store.reserveOutbound({
      requestId: "painel-envio",
      messageId: "painel-outbound",
      phone,
      remoteJid: `${phone}@s.whatsapp.net`,
      content: "painel-amostra, texto anterior",
    });
    const latest = await store.recordInbound({
      remoteJid: "777100000001@lid",
      phone: "777100000001",
      whatsappMessageId: "painel-alternativo",
      messageType: "TEXT",
      content: "painel-amostra, resposta mais recente",
      rawPayload: { key: { remoteJidAlt: `${phone}:12@s.whatsapp.net` } },
    });
    const unknownJid = "777100000002@lid";
    await store.recordInbound({
      remoteJid: unknownJid,
      phone: "777100000002",
      whatsappMessageId: "painel-lid-sem-numero",
      messageType: "TEXT",
      content: "painel-amostra, identificação pendente",
    });
    await store.recordInbound({
      remoteJid: "status@broadcast",
      whatsappMessageId: "painel-status",
      messageType: "TEXT",
      content: "painel-amostra, status",
    });

    const page = await store.listConversations({ search: "painel-amostra", limit: 1 });
    assert.equal(page.conversations[0].key, `jid:${unknownJid}`);
    assert.equal(page.conversations[0].phone, null);
    assert.ok(page.nextBefore);
    const next = await store.listConversations({ search: "painel-amostra", before: page.nextBefore, limit: 1 });
    assert.equal(next.conversations[0].key, `phone:${phone}`);
    assert.equal(next.conversations[0].lastId, latest.id);
    assert.equal(next.nextBefore, null);

    const byPhone = await store.listConversations({ search: "(21) 96101-6088" });
    assert.deepEqual(byPhone.conversations.map(({ key }) => key), [`phone:${phone}`]);
    const byOldText = await store.listConversations({ search: "texto anterior" });
    assert.equal(byOldText.conversations[0].lastContent, latest.content);

    const thread = await store.listConversationMessages(`phone:${phone}`);
    assert.deepEqual(thread.messages.map(({ direction }) => direction), ["OUTBOUND", "INBOUND"]);
    const recent = await store.listConversationMessages(`phone:${phone}`, { limit: 1 });
    assert.deepEqual(recent.messages.map(({ id }) => id), [latest.id]);
    const earlier = await store.listConversationMessages(`phone:${phone}`, { before: recent.nextBefore, limit: 1 });
    assert.equal(earlier.messages[0].direction, "OUTBOUND");
    assert.equal(earlier.nextBefore, null);
  });

  await t.test("contas isolam IDs, histórico e recibos que chegam com os mesmos identificadores", async () => {
    await pool.query(`INSERT INTO mek_accounts (id,name,session_id,lock_key)
      VALUES ('secondary','Segunda conta','sessao-secundaria','lock-secundario')`);
    const secondStore = new MessageStore(pool, { accountId: "secondary" });
    const shared = outbound("request-reutilizado", "provider-reutilizado");
    const primary = await store.reserveOutbound(shared);
    const secondary = await secondStore.reserveOutbound({ ...shared, content: "Apenas na segunda conta" });
    assert.equal(primary.duplicate, false);
    assert.equal(secondary.duplicate, false);
    assert.notEqual(primary.message.customer_id, secondary.message.customer_id);
    assert.notEqual(primary.message.chat_id, secondary.message.chat_id);

    await store.updateDeliveryByWhatsAppId(shared.messageId, "READ");
    assert.equal((await store.getByRequestId(shared.requestId)).status, "READ");
    assert.equal((await secondStore.getByRequestId(shared.requestId)).status, "PENDING");
    assert.deepEqual(await store.listConversations({ search: "Apenas na segunda conta" }), { conversations: [], nextBefore: null });
    const messages = await secondStore.listConversationMessages("phone:" + shared.phone);
    assert.deepEqual(messages.messages.map(row => row.content), ["Apenas na segunda conta"]);
  });

  await t.test("um mapeamento PN/LID tardio preserva cliente, histórico e etiquetas", async () => {
    const lid = "888700000022@lid";
    const phone = "12025550128";
    const pn = phone + "@s.whatsapp.net";
    const fromLid = await store.recordInbound({ remoteJid: lid, whatsappMessageId: "canonical-lid", content: "LID original" });
    assert.deepEqual(await store.getConversationTarget("jid:" + lid), { remoteJid: lid, phone: null });
    const fromPn = await store.recordInbound({ remoteJid: pn, whatsappMessageId: "canonical-pn", content: "PN original" });
    assert.notEqual(fromPn.customer_id, fromLid.customer_id);
    const { rows: [label] } = await pool.query("SELECT id FROM mek_labels WHERE account_id='primary' LIMIT 1");
    await pool.query("INSERT INTO mek_customer_labels VALUES ('primary',$1,$2)", [fromPn.customer_id, label.id]);

    const resolved = await store.recordIdentityMapping(lid, pn);
    assert.equal(resolved.customerId, fromLid.customer_id);
    assert.equal(resolved.phone, phone);
    const fromHostedLid = await store.recordInbound({
      remoteJid: "888700000022:3@hosted.lid", whatsappMessageId: "canonical-hosted-lid", content: "LID com dispositivo",
    });
    assert.equal(fromHostedLid.customer_id, fromLid.customer_id);
    const { messages } = await store.listConversationMessages("jid:" + lid);
    assert.deepEqual(messages.map(message => message.content), ["LID original", "PN original", "LID com dispositivo"]);
    const { conversations } = await store.listConversations({ search: phone });
    assert.deepEqual(conversations.map(chat => [chat.key, chat.customerId]), [["phone:" + phone, fromLid.customer_id]]);
    const { rowCount } = await pool.query("SELECT 1 FROM mek_customer_labels WHERE account_id='primary' AND customer_id=$1 AND label_id=$2",
      [fromLid.customer_id, label.id]);
    assert.equal(rowCount, 1);

    const unrelated = await store.recordInbound({
      remoteJid: "12025550129@s.whatsapp.net", whatsappMessageId: "other-pn", content: "Contato independente",
    });
    await store.recordIdentityMapping(lid, unrelated.remote_jid);
    assert.equal((await store.getConversationTarget("jid:" + lid)).phone, phone);
    assert.deepEqual((await store.listConversationMessages("phone:12025550129")).messages.map(message => message.content), ["Contato independente"]);
  });

  await t.test("uma reserva antiga fica sem confirmação e pode ser confirmada por recibo tardio", async () => {
    const outgoing = outbound("pendente-abandonada", "provider-sem-retorno");
    await store.reserveOutbound(outgoing);
    await pool.query(`UPDATE mek_whatsapp_messages SET updated_at=now() - interval '11 minutes'
      WHERE account_id='primary' AND request_id=$1`, [outgoing.requestId]);
    assert.equal((await store.getByRequestId(outgoing.requestId)).status, "SEND_UNCONFIRMED");
    const retry = await store.reserveOutbound({ ...outgoing, messageId: "nao-reenviar-reserva-antiga" });
    assert.equal(retry.duplicate, true);
    assert.equal(retry.message.whatsapp_message_id, outgoing.messageId);
    assert.equal((await store.updateDeliveryByWhatsAppId(outgoing.messageId, "DELIVERED")).status, "DELIVERED");
    assert.equal(await store.updateDeliveryByWhatsAppId(outgoing.messageId, "SENT"), null);

    const accepted = outbound("resultado-pendente", "provider-aceitou");
    await store.reserveOutbound(accepted);
    const unconfirmed = await store.markUnconfirmed(accepted.requestId, accepted.messageId, true);
    assert.equal(unconfirmed.error_code, "SENT_BUT_PERSISTENCE_UNCONFIRMED");
    assert.equal((await store.markSent(accepted.requestId, accepted.messageId)).status, "SENT");
    assert.equal((await store.getByRequestId(accepted.requestId)).error_code, null);
  });

  await t.test("migração vincula mensagens legadas em lotes sem alterar o conteúdo", async () => {
    const jid = "12025550188@s.whatsapp.net";
    await pool.query(`INSERT INTO mek_whatsapp_messages(direction,remote_jid,whatsapp_message_id,content,status)
      SELECT 'INBOUND',$1,'legacy-batch-' || n,'Registro ' || n,'RECEIVED'
      FROM generate_series(1,275) AS n`, [jid]);
    await ensureMessagingAccountsSchema(pool);
    const {rows: [result]} = await pool.query(`SELECT count(*)::int total, count(DISTINCT customer_id)::int customers,
      count(DISTINCT chat_id)::int chats, count(DISTINCT content)::int contents,
      count(*) FILTER (WHERE crm_conversation_id=$2)::int canonical FROM mek_whatsapp_messages
      WHERE account_id='primary' AND remote_jid=$1`, [jid, "phone:12025550188"]);
    assert.deepEqual(result, { total: 275, customers: 1, chats: 1, contents: 275, canonical: 275 });
  });
});
