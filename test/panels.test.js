import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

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
  } catch (error) {
    if (childLogs) t.diagnostic(childLogs);
    throw error;
  }
});
