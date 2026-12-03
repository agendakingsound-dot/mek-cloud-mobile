import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { AccountsStore, ensureAccountsSchema } from "../accounts-store.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;
test("vínculo WhatsApp confirma somente sessão e número esperados", {
  skip: databaseUrl ? false : "MEK_TEST_DATABASE_URL não definida", timeout: 20000,
}, async t => {
  const schema = "mek_pending_account_" + randomUUID().replaceAll("-", "");
  const scopedUrl = new URL(databaseUrl);
  scopedUrl.searchParams.set("options", "-c search_path=" + schema);
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: scopedUrl.href });
  t.after(async () => {
    await pool.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await pool.query(`
    CREATE TABLE mek_whatsapp_state(session_id text PRIMARY KEY,phone text);
    CREATE TABLE mek_whatsapp_auth_keys(session_id text PRIMARY KEY);
    CREATE TABLE mek_whatsapp_auth_creds(session_id text PRIMARY KEY);
  `);
  const legacyPhone = "12025550190";
  const legacySession = "legacy-session";
  await ensureAccountsSchema(pool, { legacyPhone, legacySession });
  const store = new AccountsStore(pool);
  const primary = await store.get("primary");
  assert.equal(primary.phone, legacyPhone);
  assert.equal(primary.pendingPhone, null);
  assert.equal(primary.pendingSessionId, null);

  await t.test("cadastro concorrente reserva um número sem registrá-lo antes da confirmação", async () => {
    const phone = "12025550191";
    const attempts = await Promise.allSettled([
      store.create({ name: "Conta A", phone: "+" + phone }),
      store.create({ name: "Conta B", phone }),
    ]);
    const pending = attempts.find(result => result.status === "fulfilled")?.value;
    assert.ok(pending);
    assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(attempts.find(result => result.status === "rejected").reason.code, "NUMBER_IN_USE");
    assert.equal(pending.phone, null);
    assert.equal(pending.pendingPhone, phone);
    assert.equal(pending.pendingSessionId, pending.sessionId);
    assert.deepEqual(await store.cancelReplacement(pending), pending);
    await assert.rejects(store.confirmNumber(pending.id, pending.sessionId, "12025550192"), { code: "NUMBER_MISMATCH" });
    assert.deepEqual(await store.get(pending.id), pending);
    const confirmed = await store.confirmNumber(pending.id, pending.sessionId, phone);
    assert.equal(confirmed.phone, phone);
    assert.equal(confirmed.sessionId, pending.sessionId);
    assert.equal(confirmed.pendingSessionId, null);
    assert.equal(confirmed.pendingPhone, null);
    assert.deepEqual(await store.confirmNumber(pending.id, pending.sessionId, phone), confirmed);
  });

  await t.test("troca preserva vínculo anterior e só limpa credenciais durante promoção atômica", async () => {
    const phone = "12025550193";
    const staged = await store.replaceNumber(primary, "+" + phone);
    assert.equal(staged.id, primary.id);
    assert.equal(staged.phone, legacyPhone);
    assert.equal(staged.sessionId, legacySession);
    assert.equal(staged.lockKey, primary.lockKey);
    assert.equal(staged.pendingPhone, phone);
    assert.notEqual(staged.pendingSessionId, legacySession);
    assert.deepEqual(await store.replaceNumber(primary, phone), staged);
    await assert.rejects(store.replaceNumber(primary, "12025550194"), { code: "ACCOUNT_CHANGED" });
    await assert.rejects(store.create({ name: "Duplicada", phone }), { code: "NUMBER_IN_USE" });
    await assert.rejects(store.create({ name: "Ainda vinculada", phone: legacyPhone }), { code: "NUMBER_IN_USE" });
    await assert.rejects(store.confirmNumber(primary.id, staged.pendingSessionId, "12025550194"), { code: "NUMBER_MISMATCH" });
    assert.deepEqual(await store.confirmNumber(primary.id, legacySession, legacyPhone), staged);

    const sessions = [legacySession, staged.pendingSessionId, "unrelated-session"];
    await pool.query("INSERT INTO mek_whatsapp_auth_keys SELECT unnest($1::text[])", [sessions]);
    await pool.query("INSERT INTO mek_whatsapp_auth_creds SELECT unnest($1::text[])", [sessions]);
    await pool.query(`
      CREATE FUNCTION reject_fixture_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'falha de limpeza de teste'; END; $$;
      CREATE TRIGGER reject_fixture_cleanup BEFORE DELETE ON mek_whatsapp_auth_creds
      FOR EACH ROW EXECUTE FUNCTION reject_fixture_delete();
    `);
    await assert.rejects(store.confirmNumber(primary.id, staged.pendingSessionId, phone), /falha de limpeza de teste/);
    assert.deepEqual(await store.get(primary.id), staged);
    assert.equal((await pool.query("SELECT * FROM mek_whatsapp_auth_keys")).rowCount, 3);
    assert.equal((await pool.query("SELECT * FROM mek_whatsapp_auth_creds")).rowCount, 3);
    await pool.query("DROP TRIGGER reject_fixture_cleanup ON mek_whatsapp_auth_creds");

    const confirmed = await store.confirmNumber(primary.id, staged.pendingSessionId, phone);
    assert.equal(confirmed.id, primary.id);
    assert.equal(confirmed.phone, phone);
    assert.equal(confirmed.sessionId, staged.pendingSessionId);
    assert.equal(confirmed.pendingPhone, null);
    assert.equal(confirmed.pendingSessionId, null);
    assert.equal(confirmed.lockKey, primary.lockKey);
    for (const table of ["mek_whatsapp_auth_keys", "mek_whatsapp_auth_creds"]) {
      const credentials = await pool.query(`SELECT session_id FROM ${table} ORDER BY session_id`);
      assert.deepEqual(credentials.rows.map(row => row.session_id), sessions.slice(1).sort());
    }
    await assert.rejects(store.confirmNumber(primary.id, legacySession, legacyPhone), { code: "ACCOUNT_CHANGED" });
  });

  await t.test("Reconectar cancela a candidata sem limpar a sessão ativa ou substituir tentativa mais nova", async () => {
    const current = await store.get(primary.id);
    assert.deepEqual(await store.replaceNumber(current, current.phone), current);
    const pending = await store.replaceNumber(current, current.phone, { retrySameNumber: true });
    assert.equal(pending.pendingPhone, current.phone);
    assert.notEqual(pending.pendingSessionId, current.sessionId);
    assert.deepEqual(await store.cancelReplacement(pending), current);
    assert.deepEqual(await store.cancelReplacement(pending), current);
    const next = await store.replaceNumber(current, "12025550194");
    await assert.rejects(store.cancelReplacement(pending), { code: "ACCOUNT_CHANGED" });
    assert.deepEqual(await store.get(current.id), next);
    const {rowCount} = await pool.query("SELECT 1 FROM mek_whatsapp_auth_creds WHERE session_id=$1", [current.sessionId]);
    assert.equal(rowCount, 1);
  });

  await t.test("confirmação de legado sem telefone e reserva concorrente não tomam o mesmo número", async () => {
    const phone = "12025550195";
    await pool.query("INSERT INTO mek_accounts(id,name,session_id,lock_key) VALUES ('orphan','Legado','orphan-session','orphan-lock')");
    const attempts = await Promise.allSettled([
      store.confirmNumber("orphan", "orphan-session", phone),
      store.create({ name: "Concorrente", phone }),
    ]);
    assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(attempts.find(result => result.status === "rejected").reason.code, "NUMBER_IN_USE");
    const { rows } = await pool.query("SELECT id FROM mek_accounts WHERE phone=$1 OR pending_phone=$1", [phone]);
    assert.equal(rows.length, 1);
  });
});
