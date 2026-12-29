import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { AccountRegistry } from "../account-registry.js";
import { AccountError, AccountsStore, ensureAccountsSchema } from "../accounts-store.js";

const databaseUrl = process.env.MEK_TEST_DATABASE_URL;

test("a retirada bloqueia a conta selecionada antes de persistir e impede sua reativação", async () => {
  const stopped = [];
  const initialized = [];
  const retiredAt = new Date();
  const source = [
    { id: "primary", name: "Comercial", phone: "12025550160", sessionId: "session-primary", lockKey: "primary" },
    { id: "secondary", name: "Operacional", phone: "12025550161", sessionId: "session-secondary", lockKey: "secondary" },
  ];
  const rows = new Map(source.map(row => [row.id, row]));
  const registryOptions = {
    ready: () => false,
    managerFactory(_pool, auth) {
      return {
        async initialize() { initialized.push(auth.sessionId); },
        async retireConnection() { stopped.push(auth.sessionId); },
        logoutAndClear() { assert.fail("A retirada não deve apagar credenciais."); },
        getPublicStatus() { return { status: "CONNECTED", connected: true }; },
      };
    },
  };
  const pool = { query: async () => ({ rows: [], rowCount: 0 }) };
  const get = async id => {
    const row = rows.get(id);
    if (!row || row.retiredAt) throw new AccountError("ACCOUNT_NOT_FOUND", "Conta não encontrada.", 404);
    return row;
  };
  const list = async ({ includeRetired } = {}) => [...rows.values()].filter(row => includeRetired || !row.retiredAt);

  const registry = new AccountRegistry(pool, registryOptions);
  registry.store.get = get;
  registry.store.list = list;
  registry.store.retire = async () => { throw new Error("archive unavailable"); };
  const [first, second] = await Promise.all([registry.get(), registry.get("secondary")]);
  await Promise.all([first.initialization, second.initialization]);
  await assert.rejects(registry.deactivate(first.id), /archive unavailable/);
  assert.equal(first.retiring, false);
  assert.deepEqual(stopped, []);

  const checkpoint = Promise.withResolvers();
  registry.store.retire = async id => {
    await checkpoint.promise;
    const account = { ...rows.get(id), retiredAt };
    rows.set(id, account);
    return { account, archivedCount: 0 };
  };
  const removal = registry.deactivate(first.id);
  assert.equal(first.retiring, true);
  assert.equal(second.retiring, false);
  assert.deepEqual(stopped, []);
  checkpoint.resolve();
  const result = await removal;
  assert.equal(result.account.retiredAt, retiredAt);
  assert.deepEqual(stopped, [first.sessionId]);
  await assert.rejects(registry.get(), { code: "ACCOUNT_NOT_FOUND" });
  await assert.rejects(registry.resolve(source[0]), { code: "ACCOUNT_NOT_FOUND" });
  assert.equal(registry.entries.get(second.id), second);

  const restarted = new AccountRegistry(pool, registryOptions);
  restarted.store.get = get;
  restarted.store.list = list;
  await restarted.refresh();
  assert.ok(restarted.retiredAccountIds.has(first.id));
  assert.deepEqual([...restarted.entries.keys()], [second.id]);
  assert.deepEqual(initialized, [first.sessionId, second.sessionId, second.sessionId]);
});

test("a retirada preserva a sessão e libera números após a migração da unicidade legada", {
  skip: databaseUrl ? false : "MEK_TEST_DATABASE_URL não definida", timeout: 20000,
}, async t => {
  const schema = "mek_retired_account_" + randomUUID().replaceAll("-", "");
  const scopedUrl = new URL(databaseUrl);
  scopedUrl.searchParams.set("options", "-c search_path=" + schema);
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: scopedUrl.href });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await pool.query(`
    CREATE TABLE mek_whatsapp_state(session_id text PRIMARY KEY, phone text);
    CREATE TABLE mek_whatsapp_auth_creds(session_id text PRIMARY KEY);
    CREATE TABLE mek_whatsapp_auth_keys(session_id text PRIMARY KEY);
    CREATE TABLE archive_fixture(account_id text);
    CREATE TABLE mek_accounts (
      id text PRIMARY KEY, name text NOT NULL, phone text UNIQUE, provider text NOT NULL DEFAULT 'BAILEYS',
      session_id text NOT NULL UNIQUE, lock_key text NOT NULL UNIQUE,
      pending_phone text, pending_session_id text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX mek_accounts_pending_phone ON mek_accounts(pending_phone) WHERE pending_phone IS NOT NULL;
  `);
  const legacyPhone = "12025550165";
  const legacySession = "session-legacy-retirement";
  const legacy = { legacyPhone, legacySession };
  await ensureAccountsSchema(pool, legacy);
  const store = new AccountsStore(pool);
  await pool.query("INSERT INTO mek_whatsapp_auth_creds VALUES ($1)", [legacySession]);
  await pool.query("INSERT INTO mek_whatsapp_auth_keys VALUES ($1)", [legacySession]);
  await assert.rejects(store.create({ name: "Outra conta", phone: legacyPhone }), { code: "NUMBER_IN_USE" });

  const archive = async (client, id) => {
    await client.query("INSERT INTO archive_fixture VALUES ($1)", [id]);
    const { rows } = await client.query("SELECT retired_at FROM mek_accounts WHERE id=$1", [id]);
    assert.ok(rows[0].retired_at);
    return { count: 1 };
  };
  await assert.rejects(store.retire("primary", async (client, id) => {
    await archive(client, id);
    throw new Error("archive transaction failed");
  }), /archive transaction failed/);
  assert.equal((await store.get("primary")).retiredAt, null);
  assert.equal((await pool.query("SELECT * FROM archive_fixture")).rowCount, 0);

  const { account, archivedCount } = await store.retire("primary", archive);
  assert.ok(account.retiredAt);
  assert.equal(archivedCount, 1);
  assert.equal((await store.retire("primary", archive)).archivedCount, 0);
  assert.equal((await pool.query("SELECT * FROM archive_fixture")).rowCount, 1);
  await assert.rejects(store.get("primary"), { code: "ACCOUNT_NOT_FOUND" });
  assert.equal((await store.get("primary", { includeRetired: true })).sessionId, legacySession);
  assert.deepEqual(await store.list(), []);
  assert.equal((await pool.query("SELECT * FROM mek_whatsapp_auth_creds")).rowCount, 1);
  assert.equal((await pool.query("SELECT * FROM mek_whatsapp_auth_keys")).rowCount, 1);

  const replacement = await store.create({ name: "Novo vínculo", phone: legacyPhone });
  await store.confirmNumber(replacement.id, replacement.sessionId, legacyPhone);
  await ensureAccountsSchema(pool, legacy);
  assert.deepEqual((await store.list()).map(row => row.id), [replacement.id]);
  assert.deepEqual((await store.list({ includeRetired: true })).map(row => row.id), ["primary", replacement.id]);

  const phone = "12025550166";
  const pending = await store.create({ name: "Pareamento pendente", phone });
  await store.retire(pending.id);
  const retry = await store.create({ name: "Novo pareamento", phone });
  assert.equal(retry.pendingPhone, phone);
  assert.equal((await store.get(pending.id, { includeRetired: true })).pendingPhone, phone);
});
