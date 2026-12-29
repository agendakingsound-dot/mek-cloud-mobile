import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createMediaStorage } from "../media-storage.js";
import { MessageStore } from "../message-store.js";

const { Pool } = pg;
const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
const projectPath = fileURLToPath(new URL("../", import.meta.url));
const adminToken = "panels-admin-fixture";
const apiToken = "panels-api-fixture";
const adminHeaders = { Authorization: `Bearer ${adminToken}` };
const apiHeaders = { Authorization: `Bearer ${apiToken}` };

async function reservePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => {
    probe.close(error => error ? reject(error) : resolve());
  });
  return port;
}

async function waitForHealth(baseUrl, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok && (await response.json()).schemaReady) return;
    } catch {
      // The listener and database may still be starting.
    }
    await delay(100);
  }
  assert.fail("Servidor de teste não ficou disponível.");
}

test("painéis e rotas administrativas funcionam com o servidor e PostgreSQL", {
  skip: databaseUrl ? false : "MEK_TEST_DATABASE_URL não definida",
  timeout: 40000,
}, async (t) => {
  const schema = `mek_panels_${randomUUID().replaceAll("-", "")}`;
  const setup = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  const isolatedUrl = new URL(databaseUrl);
  isolatedUrl.searchParams.set("options", `-c search_path=${schema}`);
  isolatedUrl.searchParams.set("sslmode", "disable");
  const pool = new Pool({ connectionString: isolatedUrl.href, connectionTimeoutMillis: 5000 });
  let schemaCreated = false;
  let child;
  let childExit;
  let childLogs = "";
  const mediaDirectory = await mkdtemp(join(tmpdir(), "mek-panels-media-"));
  t.after(() => rm(mediaDirectory, { recursive: true, force: true }));

  t.after(async () => {
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        child.kill();
        const exited = await Promise.race([childExit.then(() => true), delay(3000, false, { ref: false })]);
        if (!exited) {
          child.kill("SIGKILL");
          await childExit;
        }
      }
    } finally {
      try {
        await pool.end();
      } finally {
        try {
          if (schemaCreated) await setup.query(`DROP SCHEMA "${schema}" CASCADE`);
        } finally {
          await setup.end();
        }
      }
    }
  });

  await setup.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  const { rows: [{ current_schema: currentSchema }] } = await pool.query("SELECT current_schema()");
  assert.equal(currentSchema, schema);

  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [
    "--import", "./single-session-hotfix.js",
    "--import", "./dry-run-hotfix.js",
    "server.js",
  ], {
    cwd: projectPath,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: isolatedUrl.href,
      ADMIN_TOKEN: adminToken,
      API_TOKEN: apiToken,
      MEK_DRY_RUN: "1",
      MEK_MEDIA_DIR: mediaDirectory,
      WHATSAPP_PHONE_NUMBER: "",
      WHATSAPP_SESSION_ID: schema,
      META_APP_SECRET: "panels-webhook-signature-fixture",
      META_WEBHOOK_VERIFY_TOKEN: "panels-webhook-token-fixture",
      META_WHATSAPP_PHONE_NUMBER_ID: "",
      META_PAGE_ID: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const addLog = chunk => { childLogs = (childLogs + chunk.toString()).slice(-4000); };
  child.stdout.on("data", addLog);
  child.stderr.on("data", addLog);
  childExit = new Promise(resolve => {
    child.once("exit", resolve);
    child.once("error", error => {
      addLog(error.message);
      resolve();
    });
  });

  const request = (path, options = {}) => fetch(`${baseUrl}${path}`, {
    signal: AbortSignal.timeout(5000),
    ...options,
  });

  try {
    await waitForHealth(baseUrl, child);
    assert.deepEqual(await (await request("/ready")).json(), {
      ready: true, database: true, schemaReady: true, operationsReady: true,
    });
    const phone = "5521990000000";
    const jid = `${phone}@s.whatsapp.net`;
    const text = "Mensagem fictícia para validar o painel.";
    const sentAt = new Date("2026-01-01T12:00:00Z").toISOString();
    const { rows: [{ id }] } = await pool.query(
      `INSERT INTO mek_whatsapp_messages
       (direction, remote_jid, phone, content, status, created_at, received_at)
       VALUES ('INBOUND', $1, $2, $3, 'RECEIVED', $4, $4)
       RETURNING id`,
      [jid, phone, text, sentAt],
    );

    for (const [path, asset] of [["/", "admin.js"], ["/conversas", "conversations.js"], ["/operacao", "operations.js"]]) {
      const page = await request(path);
      assert.equal(page.status, 200, path);
      assert.match(page.headers.get("content-type"), /text\/html/);
      assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
      const html = await page.text();
      assert.ok(html.includes(`/assets/${asset}`), `${path} deve carregar ${asset}`);
      for (const privateValue of [adminToken, apiToken, text]) assert.ok(!html.includes(privateValue));
      const script = await request(`/assets/${asset}`);
      assert.equal(script.status, 200, asset);
      assert.match(script.headers.get("content-type"), /javascript/);
      await script.text();
    }

    const css = await request("/assets/panel.css");
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type"), /text\/css/);
    await css.text();

    const key = `phone:${phone}`;
    const listPath = "/api/admin/conversations";
    const threadPath = `${listPath}/${encodeURIComponent(key)}/messages`;
    for (const path of [listPath, threadPath]) {
      for (const headers of [{}, apiHeaders]) {
        const denied = await request(path, { headers });
        assert.equal(denied.status, 401, path);
        assert.deepEqual(await denied.json(), { error: "UNAUTHORIZED" });
      }
    }

    const list = await request(`${listPath}?search=${phone}`, { headers: adminHeaders });
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), {
      conversations: [{
        key, phone, jid, lastId: id, lastContent: text, lastType: "TEXT",
        lastDirection: "INBOUND", lastStatus: "RECEIVED", lastAt: sentAt,
      }],
      nextBefore: null,
    });

    const thread = await request(threadPath, { headers: adminHeaders });
    assert.equal(thread.status, 200);
    assert.deepEqual(await thread.json(), {
      messages: [{
        id, direction: "INBOUND", content: text, message_type: "TEXT", status: "RECEIVED",
        created_at: sentAt, sent_at: null, received_at: sentAt,
      }],
      nextBefore: null,
    });

    const legacy = await request("/api/v1/status", { headers: apiHeaders });
    assert.equal(legacy.status, 200);
    const legacyStatus = await legacy.json();
    assert.equal(legacyStatus.ok, true);
    assert.equal(legacyStatus.databaseReady, true);
    assert.equal(legacyStatus.whatsapp.status, "DRY_RUN");
    const wrongLegacyToken = await request("/api/v1/status", { headers: adminHeaders });
    assert.equal(wrongLegacyToken.status, 401);
    await wrongLegacyToken.json();

    const sendOptions = {
      method: "POST",
      body: JSON.stringify({ phone, message: "dry-run", requestId: "panels-dry-run" }),
    };
    const rejectedSend = await request("/api/admin/messages/text", {
      ...sendOptions,
      headers: { ...apiHeaders, "Content-Type": "application/json" },
    });
    assert.equal(rejectedSend.status, 401);
    await rejectedSend.json();
    const dryRunSend = await request("/api/admin/messages/text", {
      ...sendOptions,
      headers: { ...adminHeaders, "Content-Type": "application/json" },
    });
    assert.equal(dryRunSend.status, 409);
    assert.deepEqual(await dryRunSend.json(), { error: "MEK_DRY_RUN_BLOCKED" });
    const ctaPath = "/api/admin/messages/cta-url";
    const ctaOptions = {
      method: "POST",
      body: JSON.stringify({ phone, message: "Teste local", requestId: "panels-cta",
        cta: { title: "Abrir", url: "https://example.com/cta" } }),
    };
    assert.equal((await request(ctaPath, { ...ctaOptions,
      headers: { ...apiHeaders, "Content-Type": "application/json" } })).status, 401);
    const dryRunCta = await request(ctaPath, { ...ctaOptions,
      headers: { ...adminHeaders, "Content-Type": "application/json" } });
    assert.equal(dryRunCta.status, 409);
    assert.deepEqual(await dryRunCta.json(), { error: "MEK_DRY_RUN_BLOCKED" });

    await t.test("operação exige token administrativo e valida o fluxo sem enviar mensagens", async () => {
      for (const path of ["/operations", "/campaigns", "/leads"]) {
        const denied = await request("/api/admin" + path, { headers: apiHeaders });
        assert.equal(denied.status, 401, path);
      }
      const api = async (path, method = "GET", data) => {
        const response = await request("/api/admin" + path, {
          method,
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
        return [response.status, await response.json()];
      };
      const [summaryStatus, summary] = await api("/operations");
      assert.equal(summaryStatus, 200);
      assert.equal(summary.channels.whatsappBusiness.status, "SETUP_REQUIRED");
      assert.equal(summary.rules.length, 4);
      assert.ok(summary.rules.every(rule => !rule.enabled));

      const [created, { campaign }] = await api("/campaigns", "POST", {
        name: "Agenda de teste", audience: "PAST_CUSTOMERS", templateName: "agenda_setembro", language: "pt_BR",
      });
      assert.equal(created, 201);
      const path = "/campaigns/" + campaign.id;
      const [detailsStatus, empty] = await api(path);
      assert.equal(detailsStatus, 200);
      assert.equal(empty.eligibleContacts, 0);
      assert.deepEqual(empty.jobs, []);

      const [importStatus, imported] = await api("/leads/import", "POST", {
        contacts: [{ phone: "+12025550110", name: "Contato fictício" }],
        stage: "COMPLETED", marketingOptIn: true, consentSource: "Formulário fictício",
      });
      assert.equal(importStatus, 201);
      assert.equal(imported.imported, 1);
      const [, eligible] = await api(path);
      assert.equal(eligible.eligibleContacts, 1);
      const [startStatus, refused] = await api(path + "/start", "POST", { expectedAudienceCount: 1 });
      assert.equal(startStatus, 409);
      assert.equal(refused.error, "MEK_DRY_RUN_BLOCKED");
      const [, stillDraft] = await api(path);
      assert.equal(stillDraft.campaign.status, "DRAFT");
      assert.deepEqual(stillDraft.jobs, []);

      const [saved, { rule }] = await api("/automations/FOLLOW_UP", "PUT", {
        enabled: false, templateName: "retorno_orcamento", language: "pt_BR", delayMinutes: 60,
      });
      assert.equal(saved, 200);
      assert.equal(rule.delayMinutes, 60);
      const [enabled] = await api("/automations/FOLLOW_UP", "PUT", { ...rule, enabled: true });
      assert.equal(enabled, 409);
    });

    await t.test("webhook da Meta verifica o desafio e a assinatura do corpo", async () => {
      const verified = await request("/webhooks/meta?hub.mode=subscribe&hub.verify_token=panels-webhook-token-fixture&hub.challenge=123456");
      assert.equal(verified.status, 200);
      assert.equal(await verified.text(), "123456");
      const forgedChallenge = await request("/webhooks/meta?hub.mode=subscribe&hub.verify_token=incorreto&hub.challenge=123456");
      assert.equal(forgedChallenge.status, 403);
      const body = '{ "object": "page", "entry": [] }';
      const signature = createHmac("sha256", "panels-webhook-signature-fixture").update(body).digest("hex");
      const headers = { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${signature}` };
      assert.equal((await request("/webhooks/meta", { method: "POST", headers, body })).status, 200);
      assert.equal((await request("/webhooks/meta", { method: "POST", headers, body: body.trimEnd() + " " })).status, 403);
    });

    await t.test("API ERP e construtor de regras separam token, conta e evento duplicado", async () => {
      const event = { event_id: "fixture-registration-1", event_type: "REGISTRATION_COMPLETED", account_id: "primary",
        customer_id: "fixture-18", timestamp: new Date().toISOString(), metadata: { customer: { name: "Cadastro fictício" } } };
      const json = { "Content-Type": "application/json" };
      const eventPath = "/api/v1/erp/events";
      const send = (body, headers = apiHeaders) => request(eventPath,
        { method: "POST", headers: { ...headers, ...json }, body: JSON.stringify(body) });
      assert.equal((await send(event, adminHeaders)).status, 401);
      assert.equal((await send(event, { ...apiHeaders, "X-MEK-Account": "wrong" })).status, 400);
      assert.equal((await send(event)).status, 202);
      const duplicate = await send(event);
      assert.equal(duplicate.status, 200);
      assert.equal((await duplicate.json()).duplicate, true);
      assert.equal((await send({ ...event, customer_id: "different" })).status, 409);

      const config = { name: "Cadastro pronto", trigger: { type: "EVENT", eventType: "REGISTRATION_COMPLETED" },
        actions: [{ type: "SEND_WHATSAPP", provider: "BAILEYS", message: "Olá, {{nome}}!" }] };
      const base = "/api/admin/automation-engine";
      const saved = await request(base + "/rules", {
        method: "POST", headers: { ...adminHeaders, ...json }, body: JSON.stringify(config),
      });
      assert.equal(saved.status, 201);
      const { rule } = await saved.json();
      assert.equal(rule.actions[0].templateId, null);
      assert.equal(rule.enabled, false);
      assert.equal((await request(base + "/rules/" + rule.id, { method: "DELETE", headers: adminHeaders })).status, 200);
    });

    await t.test("segunda conta, etiquetas, IA e troca de número preservam o CRM isolado", async () => {
      const denied = await request("/api/admin/accounts", { headers: apiHeaders });
      assert.equal(denied.status, 401);
      const call = async (path, method = "GET", body, selected = "primary") => {
        const result = await request("/api/admin" + path, {
          method, headers: { ...adminHeaders, "Content-Type": "application/json", "X-MEK-Account": selected },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return [result.status, await result.json()];
      };
      const [created, { account }] = await call("/accounts", "POST", { name: "MEK Operacional", phone: "+12025550111" });
      assert.equal(created, 201);
      assert.equal(account.status, "DRY_RUN");
      assert.equal(account.phone, null);
      assert.equal(account.pendingPhone, "12025550111");
      const selection = account.id;
      const [listed, { accounts }] = await call("/accounts");
      assert.equal(listed, 200);
      assert.deepEqual(accounts.map(item => item.id), ["primary", selection]);
      const [, { labels }] = await call("/labels", "GET", undefined, selection);
      assert.equal(labels.length, 9);
      const [, { labels: primaryLabels }] = await call("/labels");
      assert.ok(primaryLabels.every(label => !labels.some(other => other.id === label.id)));

      const [, settings] = await call(`/accounts/${selection}/settings`, "PUT", {
        settings: { quickReplies: ["Obrigado pelo contato"] },
        aiProfile: { enabled: true, objective: "Suporte de teste", prompt: "Responda com clareza" },
      });
      assert.equal(settings.aiProfile.enabled, true);
      const [leadStatus] = await call("/leads", "POST", {
        phone: "+12025550112", name: "Cliente de teste", stage: "QUOTE", marketingOptIn: false,
      }, selection);
      assert.equal(leadStatus, 200);
      const [{id: customerId}] = (await pool.query(
        "SELECT id FROM mek_customers WHERE account_id=$1 AND phone=$2", [selection, "12025550112"],
      )).rows;
      const [forbidden] = await call(`/customers/${customerId}/labels`, "PATCH", { labelIds: [labels[0].id] });
      assert.equal(forbidden, 404);
      const [assigned, tag] = await call(`/customers/${customerId}/labels`, "PATCH", { labelIds: [labels[0].id] }, selection);
      assert.equal(assigned, 200);
      assert.deepEqual(tag.labelIds, [labels[0].id]);
      const [{session_id: initialSession}] = (await pool.query("SELECT session_id FROM mek_accounts WHERE id=$1", [selection])).rows;
      await pool.query("INSERT INTO mek_whatsapp_auth_creds(session_id,payload) VALUES ($1,$2)", [initialSession, "{}"]);
      const [changed, replacement] = await call(`/accounts/${selection}/replace-number`, "POST", { phone: "+12025550114" });
      assert.equal(changed, 200);
      assert.equal(replacement.account.id, selection);
      assert.equal(replacement.account.phone, null);
      assert.equal(replacement.account.pendingPhone, "12025550114");
      const [{session_id: storedSession, pending_session_id: newSession}] = (await pool.query(
        "SELECT session_id,pending_session_id FROM mek_accounts WHERE id=$1", [selection],
      )).rows;
      assert.equal(storedSession, initialSession);
      assert.notEqual(newSession, initialSession);
      assert.equal((await pool.query("SELECT 1 FROM mek_whatsapp_auth_creds WHERE session_id=$1", [initialSession])).rowCount, 1);
      const [, retained] = await call(`/accounts/${selection}/settings`);
      assert.deepEqual(retained, settings);
      const [, retainedLabels] = await call(`/customers/${customerId}/labels`, "GET", undefined, selection);
      assert.deepEqual(retainedLabels, tag);
      const [, primaryLeads] = await call("/leads");
      assert.equal(primaryLeads.leads.some(lead => lead.phone === "12025550112"), false);
      const [, secondaryLeads] = await call("/leads", "GET", undefined, selection);
      assert.equal(secondaryLeads.leads[0].phone, "12025550112");
    });
    await t.test("conversas preservam texto e protegem anexos por conta e conversa", async () => {
      const phone = "12025550201";
      const jid = `${phone}@s.whatsapp.net`;
      let notifications = 0;
      const store = new MessageStore(pool, { sessionId: "primary-fixture", mediaStorage: createMediaStorage({ directory: mediaDirectory }),
        onInbound: () => { notifications += 1; } });
      const created = await request("/api/admin/accounts", {
        method: "POST", headers: { ...adminHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Mídia isolada", phone: "+12025550202" }),
      });
      assert.equal(created.status, 201);
      const { account: secondary } = await created.json();
      const otherStore = new MessageStore(pool, {
        accountId: secondary.id, sessionId: "secondary-fixture", mediaStorage: createMediaStorage({ directory: mediaDirectory }),
      });
      const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nBUAAAAASUVORK5CYII=", "base64");
      let downloads = 0;
      const input = {
        remoteJid: jid, phone, whatsappMessageId: "same-provider-photo",
        messageType: "IMAGE", content: "Legenda preservada", occurredAt: "2026-01-02T06:31:00.000Z",
        media: {
          mediaType: "IMAGE", mimeType: "image/png", fileName: "foto.png", declaredSize: bytes.length,
          download: async () => { downloads += 1; return bytes; },
        },
      };
      const [first, duplicate, other] = await Promise.all([
        store.recordInbound(input), store.recordInbound(input), otherStore.recordInbound(input),
      ]);
      assert.ok(first || duplicate);
      assert.ok(!first || !duplicate);
      assert.equal(downloads, 2);
      const imageId = (first ?? duplicate).id;
      const old = await store.recordInbound({
        remoteJid: jid, phone, whatsappMessageId: "older-wrapper", messageType: "EPHEMERAL",
        rawPayload: { message: { ephemeralMessage: { message: { extendedTextMessage: { text: "Texto recuperado" } } } },
          privateMarker: "não retornar" },
      });
      await store.recordInbound({
        remoteJid: jid, phone, whatsappMessageId: "older-audio", messageType: "AUDIO",
      });
      const incomingArchive = { remoteJid: jid, phone, whatsappMessageId: "provider-backfill", notifyInbound: false };
      const archived = await store.recordInbound({ ...incomingArchive, messageType: "UNKNOWN" });
      await store.recordInbound({ ...incomingArchive, messageType: "TEXT", content: "Restaurado pelo WhatsApp" });
      await store.recordInbound({ ...incomingArchive, messageType: "TEXT", content: "Não sobrescrever original" });
      const outbound = {
        remoteJid: jid, phone, whatsappMessageId: "sent-on-phone", messageType: "TEXT",
        direction: "OUTBOUND", content: "Enviado pelo celular", occurredAt: "2026-01-02T06:32:00.000Z",
      };
      await store.recordInbound(outbound);
      assert.equal(await store.recordInbound(outbound), null);
      const base = "/api/admin/conversations/" + encodeURIComponent("phone:" + phone) + "/messages";
      const response = await request(base, { headers: adminHeaders });
      assert.equal(response.status, 200);
      const payload = await response.text();
      assert.doesNotMatch(payload, /raw_payload|object_key|privateMarker/);
      const { messages } = JSON.parse(payload);
      const image = messages.find(message => message.id === imageId);
      assert.equal(image.content, input.content);
      assert.equal(image.received_at, input.occurredAt);
      assert.equal(image.media.mime_type, "image/png");
      assert.equal(image.media.size, bytes.length);
      assert.equal(messages.find(message => message.id === old.id).content, "Texto recuperado");
      assert.equal(messages.find(message => message.id === archived.id).content, "Restaurado pelo WhatsApp");
      assert.equal(notifications, 3);
      assert.deepEqual(messages.filter(message => message.message_type === "AUDIO").map(message => message.media ?? null), [null]);
      assert.deepEqual(messages.filter(message => message.direction === "OUTBOUND").map(message => message.content), [outbound.content]);
      assert.deepEqual((await pool.query("SELECT content,message_type FROM mek_whatsapp_messages WHERE id=$1", [old.id])).rows,
        [{ content: null, message_type: "EPHEMERAL" }]);

      const path = base + "/" + imageId + "/media";
      assert.equal((await request(path)).status, 401);
      assert.equal((await request(path, { headers: apiHeaders })).status, 401);
      const otherHeaders = { ...adminHeaders, "X-MEK-Account": secondary.id };
      assert.equal((await request(path, { headers: otherHeaders })).status, 404);
      assert.equal((await request(path.replace(phone, "12025550209"), { headers: adminHeaders })).status, 404);
      const file = await request(path, { headers: adminHeaders });
      assert.equal(file.status, 200);
      assert.equal(file.headers.get("content-type"), "image/png");
      assert.equal(file.headers.get("x-content-type-options"), "nosniff");
      assert.match(file.headers.get("cache-control"), /no-store/);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
      const otherHistory = await request(base, { headers: otherHeaders });
      assert.deepEqual((await otherHistory.json()).messages.map(message => message.id), [other.id]);

      const accountsPath = "/api/admin/inbox/accounts";
      const inboxPath = "/api/admin/inbox/conversations";
      const inboxHistory = inboxPath + "/" + encodeURIComponent("phone:" + phone) + "/messages";
      for (const route of [accountsPath, inboxPath, inboxHistory]) {
        assert.equal((await request(route)).status, 401);
        assert.equal((await request(route, { headers: apiHeaders })).status, 401);
      }
      const { accounts } = await (await request(accountsPath, { headers: adminHeaders })).json();
      assert.ok(accounts.some(account => account.id === secondary.id));
      assert.ok(accounts.every(account => !account.connected));
      const all = await request(inboxPath + "?search=" + phone, { headers: otherHeaders });
      assert.equal(all.status, 200);
      const { conversations: allConversations } = await all.json();
      assert.deepEqual(allConversations.map(conversation => conversation.key), ["phone:" + phone]);
      assert.deepEqual(new Set(allConversations[0].sourceAccountIds), new Set(["primary", secondary.id]));
      const filteredPath = inboxPath + "?account=" + secondary.id + "&search=" + phone;
      const { conversations } = await (await request(filteredPath, { headers: adminHeaders })).json();
      assert.equal(conversations.length, 1);
      assert.equal(conversations[0].lastAccountId, secondary.id);

      await otherStore.reserveOutbound({
        remoteJid: jid, phone, requestId: "inbox-reply-fixture", messageId: "outbox-provider-fixture",
        content: "Resposta pela conta secundária",
      });
      const shared = await request(inboxHistory, { headers: otherHeaders });
      assert.equal(shared.status, 200);
      const sharedPayload = await shared.text();
      assert.doesNotMatch(sharedPayload, /raw_payload|object_key|privateMarker/);
      const { messages: sharedMessages } = JSON.parse(sharedPayload);
      assert.ok(sharedMessages.every(message => message.conversation_id === "phone:" + phone));
      const imageCopies = sharedMessages.filter(message => message.message_id === input.whatsappMessageId);
      assert.deepEqual(new Map(imageCopies.map(message => [message.account_id, message.session_id])),
        new Map([["primary", "primary-fixture"], [secondary.id, "secondary-fixture"]]));
      assert.equal(sharedMessages.find(message => message.id === imageId).media.size, bytes.length);
      assert.equal(sharedMessages.find(message => message.id === old.id).content, "Texto recuperado");
      assert.deepEqual(sharedMessages.filter(message => message.message_id === "outbox-provider-fixture")
        .map(message => [message.account_id, message.session_id, message.direction]),
      [[secondary.id, "secondary-fixture", "OUTBOUND"]]);
    });
  } catch (error) {
    if (childLogs) t.diagnostic(childLogs);
    throw error;
  }
});
