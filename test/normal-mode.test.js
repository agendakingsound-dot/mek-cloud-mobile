import test from "node:test";
import assert from "node:assert/strict";

test("modo normal preserva a criação do socket WhatsApp", async () => {
  delete process.env.MEK_DRY_RUN;
  process.env.WHATSAPP_WEB_VERSION = "2.3000.1234567890";

  const { WhatsAppManager } = await import("../whatsapp.js");
  await import("../dry-run-hotfix.js");

  let socketCreations = 0;
  const eventHandlers = new Map();

  const pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
  };

  const authStore = {
    sessionId: "normal-mode-test",
    load: async () => ({
      state: {
        creds: {},
        keys: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      saveCreds: async () => {},
    }),
  };

  const manager = new WhatsAppManager(pool, authStore, null, {
    socketFactory: (options) => {
      assert.deepEqual(options.version, [2, 3000, 1234567890]);
      socketCreations += 1;
      return {
        user: null,
        ev: {
          on: (event, handler) => eventHandlers.set(event, handler),
        },
      };
    },
  });

  const result = await manager.connect();

  assert.equal(socketCreations, 1);
  assert.equal(result.status, "CONNECTING");
  assert.equal(result.socketBlocked, undefined);
  assert.ok(manager.socket);
  assert.ok(eventHandlers.has("connection.update"));
});
