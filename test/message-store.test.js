import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { ensureSchema } from "../db.js";
import { MessageStore } from "../message-store.js";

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
});
