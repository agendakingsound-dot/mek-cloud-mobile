
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { automationRoutes } from "../automation-routes.js";

const quoteId = "fab75fa5-e269-4030-95fb-a25b319ab9d9";
const timestamp = "2026-12-02T13:00:00.000Z";
const hash = (...parts) => createHash("sha256").update(parts.join("|")).digest("hex");
const requestId = account => "mek-quote-" + hash(account, quoteId);
const eventId = account => "mek-erp-" + hash(account, "QUOTE_SENT", quoteId);
const phone = "5521999901234";

function payload(account, source = "MEK_CLOUD_WHATSAPP") {
  return {
    event_id: eventId(account), event_type: "QUOTE_SENT", account_id: account, customer_id: "erp-test-01", quote_id: quoteId,
    contract_id: "48", timestamp, source,
    metadata: { customer: { phone: "+" + phone }, quote: {
      ...(source === "MEK_CLOUD_WHATSAPP"
        ? { request_id: requestId(account), message_id: "fixture-message" }
        : { operator_confirmed: true }),
    } },
  };
}

async function fixture(t) {
  const app = express();
  const accounts = new Map();
  const accountFor = id => {
    if (!accounts.has(id)) {
      accounts.set(id, {
        events: new Map(), messages: new Map(),
        automationStore: {
          getEvent: async eventId => accounts.get(id).events.get(eventId),
          ingestEvent: async event => {
            const events = accounts.get(id).events;
            const duplicate = events.has(event.id);
            const conflict = duplicate && JSON.stringify(events.get(event.id)) !== JSON.stringify(event);
            if (!duplicate) events.set(event.id, event);
            return { duplicate, conflict };
          },
        },
        messageStore: {
          getByRequestId: async idOfMessage => accounts.get(id).messages.get(idOfMessage),
        },
      });
    }
    return accounts.get(id);
  };
  const pass = (_req, _res, next) => next();
  app.use(express.json());
  app.use(automationRoutes({ requireApi: (req, res, next) => {
    if (req.get("Authorization") !== "Bearer fixture-only") return res.sendStatus(401);
    next();
  }, requireAdmin: pass, selectAccount: pass, limitEvents: pass, ready: () => true,
  registry: { get: async id => accountFor(id) } }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/api/v1/erp/events";
  return {
    accountFor,
    send: (body, header = body.account_id, token = "fixture-only") => fetch(url, { method: "POST",
      headers: { Authorization: "Bearer " + token, "X-MEK-Account": header, "Content-Type": "application/json" },
      body: JSON.stringify(body) }),
  };
}

test("QUOTE_CREATED mantém referência e origem sem declarar envio", async t => {
  const { send, accountFor } = await fixture(t);
  const body = { ...payload("WA-01"), event_type: "QUOTE_CREATED", event_id: "estimate-fixture",
    source: "ERP_QUOTE_ESTIMATE", metadata: { quote: { id: quoteId } } };
  assert.equal((await send(body)).status, 202);
  const event = accountFor("WA-01").events.get(body.event_id);
  assert.equal(event.type, "QUOTE_CREATED");
  assert.equal(event.quoteId, quoteId);
  assert.equal(event.source, "ERP_QUOTE_ESTIMATE");
});

test("QUOTE_SENT técnico requer envio persistido da conta e o retry usa o mesmo evento", async t => {
  const { send, accountFor } = await fixture(t);
  const account = "WA-01";
  const messages = accountFor(account).messages;
  const message = { account_id: account, direction: "OUTBOUND", status: "PENDING",
    whatsapp_message_id: "fixture-message", phone };
  messages.set(requestId(account), message);
  const body = payload(account);
  assert.equal((await send(body)).status, 409);
  assert.equal(accountFor(account).events.size, 0);
  assert.equal((await send(body, "WA-02")).status, 400);
  message.status = "SENT";
  assert.equal((await send(body)).status, 202);
  const stored = accountFor(account).events.get(body.event_id);
  assert.equal(stored.quoteId, quoteId);
  assert.equal(stored.contractId, "48");
  assert.equal(stored.customerId, "erp-test-01");
  assert.equal(stored.source, "MEK_CLOUD_WHATSAPP");
  messages.clear();
  assert.equal((await send(body)).status, 200);
  assert.equal(accountFor(account).events.size, 1);
  assert.equal((await send({ ...payload("WA-02"), event_id: body.event_id })).status, 400);
  assert.equal((await send(payload("WA-02"))).status, 409);
});

test("QUOTE_SENT manual exige confirmação explícita e isolada", async t => {
  const { send, accountFor } = await fixture(t);
  const body = payload("WA-02", "ERP_MANUAL_CONFIRMED");
  assert.equal((await send(body, "WA-02", "invalid")).status, 401);
  delete body.metadata.quote.operator_confirmed;
  assert.equal((await send(body)).status, 400);
  body.metadata.quote.operator_confirmed = true;
  assert.equal((await send(body)).status, 202);
  assert.equal((await send(body)).status, 200);
  assert.equal(accountFor("WA-02").events.size, 1);
  assert.equal(accountFor("WA-01").events.size, 0);
});
