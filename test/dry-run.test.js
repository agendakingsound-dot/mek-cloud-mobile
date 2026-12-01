import test from "node:test";
import assert from "node:assert/strict";

test("MEK_DRY_RUN bloqueia toda criação de socket WhatsApp", async () => {
  process.env.MEK_DRY_RUN = "1";

  const { WhatsAppManager } = await import("../whatsapp.js");
  await import("../single-session-hotfix.js");
  await import("../dry-run-hotfix.js");

  let socketCreations = 0;
  let authStoreAccesses = 0;

  const pool = {
    connect: async () => {
      throw new Error("O dry-run não deve tentar adquirir o lock da sessão.");
    },
  };

  const authStore = {
    sessionId: "dry-run-test",
    hasRegisteredCreds: async () => {
      authStoreAccesses += 1;
      return true;
    },
    load: async () => {
      authStoreAccesses += 1;
      throw new Error("O dry-run não deve carregar credenciais WhatsApp.");
    },
    clear: async () => {
      authStoreAccesses += 1;
    },
  };

  const manager = new WhatsAppManager(pool, authStore, null, {
    socketFactory: () => {
      socketCreations += 1;
      throw new Error("SOCKET_CREATED_DURING_DRY_RUN");
    },
  });

  const initialized = await manager.initialize();

  assert.equal(socketCreations, 0);
  assert.equal(authStoreAccesses, 0);
  assert.equal(manager.socket, null);
  assert.equal(initialized.status, "DRY_RUN");
  assert.equal(initialized.connected, false);
  assert.equal(initialized.socketBlocked, true);
  assert.equal(initialized.qrAvailable, false);
  assert.deepEqual(manager.getQr(), {
    available: false,
    dataUrl: null,
    generatedAt: null,
  });

  await assert.rejects(
    manager.connect(),
    (error) => error?.code === "MEK_DRY_RUN_BLOCKED"
  );
  await assert.rejects(
    manager.logoutAndClear(),
    (error) => error?.code === "MEK_DRY_RUN_BLOCKED"
  );

  assert.equal(socketCreations, 0);
  assert.equal(authStoreAccesses, 0);
  assert.equal(manager.getPublicStatus().status, "DRY_RUN");
  assert.equal(manager.getPublicStatus().connected, false);
  assert.equal(manager.getPublicStatus().socketBlocked, true);
});
