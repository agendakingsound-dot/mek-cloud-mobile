import { AccountError, AccountsStore, PRIMARY_ACCOUNT_ID } from "./accounts-store.js";
import { PostgresAuthStore } from "./auth-store.js";
import { MessageStore } from "./message-store.js";
import { MetaChannels } from "./meta-channels.js";
import { startOperationsWorker } from "./operations-routes.js";
import { OperationsStore } from "./operations-store.js";
import { WhatsAppManager } from "./whatsapp.js";
import { AutomationStore } from "./automation-store.js";
import { startAutomationWorker } from "./automation-worker.js";

const managedSessionId = account => account.pendingSessionId || account.sessionId;

export class AccountRegistry {
  constructor(pool, { dryRun, ready, onInbound, managerFactory } = {}) {
    this.pool = pool;
    this.store = new AccountsStore(pool);
    this.dryRun = dryRun;
    this.ready = ready;
    this.onInbound = onInbound;
    this.managerFactory = managerFactory || ((...args) => new WhatsAppManager(...args));
    this.entries = new Map();
    this.transitions = new Map();
    this.retiredAccountIds = new Set();
  }

  async refresh() {
    const accounts = await this.store.list({ includeRetired: true });
    for (const row of accounts) {
      if (row.retiredAt) this.retiredAccountIds.add(row.id);
    }
    await Promise.allSettled(accounts.map(async row => {
      if (this.retiredAccountIds.has(row.id)) {
        const context = this.entries.get(row.id);
        if (context) await this.retire(context);
        return;
      }
      const context = await this.resolve(row);
      await context.messageStore.expirePending();
    }));
  }

  async resolve(row) {
    if (row.retiredAt || this.retiredAccountIds.has(row.id)) {
      throw new AccountError("ACCOUNT_NOT_FOUND", "Conta MEK não encontrada.", 404);
    }
    const pending = this.transitions.get(row.id);
    if (pending) {
      await pending;
      row = await this.store.get(row.id);
    }
    let context = this.entries.get(row.id);
    if (context && context.sessionId !== managedSessionId(row)) {
      row = await this.store.get(row.id);
      context = this.entries.get(row.id);
    }
    if (context && context.sessionId !== managedSessionId(row)) {
      if (!this.transitions.has(row.id)) {
        this.transitions.set(row.id, this.retire(context).finally(() => this.transitions.delete(row.id)));
      }
      await this.transitions.get(row.id);
      row = await this.store.get(row.id);
      context = this.entries.get(row.id);
    }
    if (!context) {
      const accountId = row.id;
      const sessionId = managedSessionId(row);
      const metaEnv = accountId === PRIMARY_ACCOUNT_ID ? process.env : {};
      const messageStore = new MessageStore(this.pool, {
        accountId, sessionId, onInbound: event => this.onInbound?.(accountId, event),
      });
      const automationStore = new AutomationStore(this.pool, accountId);
      const operationsStore = new OperationsStore(this.pool, { accountId, crm: messageStore.identity, automationStore });
      const manager = this.managerFactory(this.pool, new PostgresAuthStore(this.pool, sessionId), messageStore, {
        pairingPhone: row.pendingPhone || row.phone,
        pendingPairing: Boolean(row.pendingPhone),
        onSessionConfirmed: async phone => {
          if (context.retiring) throw new Error("A sessão de pareamento foi encerrada.");
          if (context.phone === phone && !context.pendingPhone) {
            const active = await this.store.get(accountId);
            if (managedSessionId(active) !== sessionId) throw new Error("A sessão de pareamento foi encerrada.");
            return;
          }
          const confirmed = await this.store.confirmNumber(accountId, sessionId, phone);
          Object.assign(context, confirmed, { sessionId });
          manager.pairingPhone = confirmed.phone;
        },
      });
      manager.accountLockKey = row.lockKey;
      if (this.dryRun) manager.status = "DRY_RUN";
      context = {
        ...row, sessionId, messageStore, operationsStore, automationStore, manager, metaEnv, meta: new MetaChannels({ env: metaEnv }),
        initialized: Boolean(this.dryRun), initialization: null, pairingInProgress: false, retiring: false,
        whatsappStatus: () => ({
          ...manager.getPublicStatus(), ...(this.dryRun ? { dryRun: true, socketBlocked: true } : {}),
        }),
      };
      this.entries.set(accountId, context);
      let labelEvents = Promise.resolve();
      manager.onLabelEvent = event => {
        labelEvents = labelEvents.then(() => {
          if (context.retiring || this.entries.get(accountId) !== context) return;
          return event.label ? this.store.mirrorLabel(context,event) : this.store.mirrorLabelAssignment(context,event);
        }).catch(error => console.error("[ACCOUNTS][LABEL_SYNC]", error.code || error.name));
        return labelEvents;
      };
      context.worker = startOperationsWorker({
        store: operationsStore, ready: () => !context.retiring && this.ready(),
        meta: context.meta, dryRun: this.dryRun, listAccounts: () => [...this.entries.values()],
      });
      context.automationWorker = startAutomationWorker(context, {
        ready: this.ready, dryRun: this.dryRun, resolveAccount: id => this.entries.get(id),
      });
    }
    if (!context.initialized && !context.initialization && !context.retiring) {
      context.initialization = Promise.resolve().then(async () => {
        await context.manager.initialize();
        context.initialized = !context.retiring;
      }).catch(error => {
        console.error("[ACCOUNTS][INITIALIZE]", error.code || error.name);
      }).finally(() => { context.initialization = null; });
    }
    return context;
  }

  async get(id = PRIMARY_ACCOUNT_ID) {
    return this.resolve(await this.store.get(id));
  }

  async retire(context) {
    if (context.retirement) return context.retirement;
    context.retiring = true;
    clearInterval(context.worker);
    clearInterval(context.automationWorker);
    context.retirement = (async () => {
      if (context.manager.retireConnection) await context.manager.retireConnection();
      await context.initialization;
      if (this.entries.get(context.id) === context) this.entries.delete(context.id);
    })().finally(() => { context.retirement = null; });
    return context.retirement;
  }

  async deactivate(id, archive) {
    if (this.transitions.has(id)) {
      throw new AccountError("ACCOUNT_BUSY", "A conta está sendo atualizada. Aguarde e tente novamente.", 409);
    }
    const context = this.entries.get(id);
    if (context) context.retiring = true;
    const transition = (async () => {
      let result;
      try {
        result = await this.store.retire(id, archive);
      } catch (error) {
        if (context && !this.retiredAccountIds.has(id)) context.retiring = false;
        throw error;
      }
      this.retiredAccountIds.add(id);
      if (context) await this.retire(context);
      return result;
    })();
    this.transitions.set(id, transition);
    try {
      return await transition;
    } finally {
      this.transitions.delete(id);
    }
  }

  async replace(context, phone) {
    if (context.phone === phone) return context;
    return this.changePairing(context, current => this.store.replaceNumber(current, phone));
  }

  async reconnect(context) {
    if (!context.pendingSessionId || !context.phone || context.phone === context.pendingPhone) return context;
    return this.changePairing(context, current => this.store.cancelReplacement(current));
  }

  async recoverPairing(context) {
    if (!context.phone || context.pendingSessionId || context.manager.lastDisconnectReason !== "WHATSAPP_ACCOUNT_MISMATCH") {
      return context;
    }
    return this.changePairing(context, current =>
      this.store.replaceNumber(current, current.phone, { retrySameNumber: true }));
  }

  async changePairing(context, change) {
    if (this.transitions.has(context.id) || context.retiring || context.pairingInProgress) return null;

    const transition = (async () => {
      const current = await this.store.get(context.id);
      const updated = await change(current);
      if (managedSessionId(updated) !== context.sessionId) {
        await this.retire(context);
        if (!this.dryRun && current.pendingSessionId === context.sessionId && updated.sessionId !== context.sessionId) {
          const auth = new PostgresAuthStore(this.pool, context.sessionId);
          await auth.clear().catch(error => console.error("[ACCOUNTS][PAIRING_CLEAR]", error.code || error.name));
        }
      }
      return updated;
    })();
    this.transitions.set(context.id, transition);
    const row = await transition.finally(() => this.transitions.delete(context.id));
    return this.resolve(row);
  }

  async describe(context, includeMetrics = true) {
    const status = context.whatsappStatus();
    return {
      id: context.id, name: context.name, provider: context.provider,
      phone: context.phone || null, pendingPhone: context.pendingPhone || null,
      status: status.status, connected: status.connected,
      isPrimary: context.id === PRIMARY_ACCOUNT_ID,
      ...(includeMetrics ? { metrics: await this.store.metrics(context.id) } : {}),
    };
  }
}
