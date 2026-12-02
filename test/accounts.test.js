import assert from "node:assert/strict";
import test from "node:test";
import { AccountRegistry } from "../account-registry.js";
import { PostgresAuthStore } from "../auth-store.js";

const first = { id: "primary", name: "Comercial", phone: null, sessionId: "legacy", lockKey: "legacy" };
const second = { id: "secondary", name: "Operacional", phone: null, sessionId: "second", lockKey: "second" };

test("duas contas inicializam separadamente e uma falha pode ser repetida", async () => {
  const initialized = new Map();
  const registry = new AccountRegistry({}, {
    ready: () => true,
    managerFactory(_pool, authStore) {
      return {
        async initialize() {
          const count = (initialized.get(authStore.sessionId) || 0) + 1;
          initialized.set(authStore.sessionId, count);
          if (authStore.sessionId === first.sessionId && count === 1) throw new Error("retry");
          this.status = "CONNECTED";
        },
        getPublicStatus() { return { status: this.status }; },
      };
    },
  });

  const [commercial, same, operational] = await Promise.all([
    registry.resolve(first), registry.resolve(first), registry.resolve(second),
  ]);
  assert.equal(commercial, same);
  assert.notEqual(commercial.manager, operational.manager);
  assert.equal(commercial.manager.accountLockKey, first.lockKey);
  assert.equal(operational.manager.accountLockKey, second.lockKey);
  await Promise.all([commercial.initialization, operational.initialization]);
  assert.equal(commercial.initialized, false);
  assert.equal(operational.initialized, true);
  await registry.resolve(first);
  await commercial.initialization;
  assert.equal(commercial.initialized, true);
  assert.deepEqual([...initialized.values()], [2, 1]);
});

test("dry-run não lê credenciais de nenhuma conta", async () => {
  let initialized = 0;
  const registry = new AccountRegistry({}, {
    dryRun: true,
    ready: () => true,
    managerFactory() {
      return { initialize() { initialized += 1; }, getPublicStatus() { return { status: this.status }; } };
    },
  });
  const accounts = await Promise.all([registry.resolve(first), registry.resolve(second)]);
  assert.equal(initialized, 0);
  assert.ok(accounts.every(context => context.whatsappStatus().status === "DRY_RUN"));
});

test("credenciais cifradas são autenticadas por sessão e registros antigos podem ser lidos", () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const credentials = { registered: true, noiseKey: Buffer.from("fixture") };
  const encrypted = new PostgresAuthStore(null, "session-one", key);
  const other = new PostgresAuthStore(null, "session-two", key);
  const legacy = new PostgresAuthStore(null, "session-one", "");
  const payload = encrypted.serialize(credentials);
  assert.ok(payload.startsWith("mek:v1."));
  assert.notEqual(payload, encrypted.serialize(credentials));
  assert.deepEqual(encrypted.deserialize(payload), credentials);
  assert.deepEqual(encrypted.deserialize(legacy.serialize(credentials)), credentials);
  assert.throws(() => other.deserialize(payload));
  assert.throws(() => legacy.deserialize(payload), /SESSION_ENCRYPTION_KEY_REQUIRED/);
});
