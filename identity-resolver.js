export const PHONE_PATTERN = "^[1-9][0-9]{9,14}$";
export const PHONE_JID_PATTERN = "^([1-9][0-9]{9,14})(?:_[0-9]+)?(?::[0-9]+)?@(s[.]whatsapp[.]net|c[.]us|hosted)$";
export const LID_JID_PATTERN = "^([0-9]{1,24})(?:_[0-9]+)?(?::[0-9]+)?@(?:hosted[.])?lid$";
const MESSENGER_JID_PATTERN = "^([0-9]{1,32})@messenger$";
const phonePattern = new RegExp(PHONE_PATTERN);
const phoneJidPattern = new RegExp(PHONE_JID_PATTERN);
const lidJidPattern = new RegExp(LID_JID_PATTERN);
const messengerJidPattern = new RegExp(MESSENGER_JID_PATTERN);

export function parseIdentity(jid) {
  if (typeof jid !== "string") return null;
  const pn = phoneJidPattern.exec(jid);
  if (pn) return { kind: "PN", value: pn[1] };
  const lid = lidJidPattern.exec(jid);
  if (lid) return { kind: "LID", value: lid[1] };
  const messenger = messengerJidPattern.exec(jid);
  if (messenger) return { kind: "MESSENGER", value: messenger[1] };
  return null;
}

const emptyIdentity = { customerId: null, chatId: null, phone: null, lid: null };

export class IdentityResolver {
  constructor(pool, accountId) {
    this.pool = pool;
    this.accountId = accountId;
  }

  async transaction(work) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch {}
      throw error;
    } finally {
      client.release();
    }
  }

  lock(client) {
    return client.query("SELECT pg_advisory_xact_lock(hashtext('mek.identity'), hashtext($1))", [this.accountId]);
  }

  async resolve(input, client = null) {
    if (!client) return this.transaction(connection => this.resolve(input, connection));
    const { remoteJid, alternateJid, phone, name = "", createChat = true } = input;
    const cleanName = typeof name === "string" ? name.trim().slice(0, 120) : "";
    const primary = parseIdentity(remoteJid);
    if (!primary) {
      if (typeof remoteJid !== "string" || !remoteJid.endsWith("@g.us")) return emptyIdentity;
      const chatId = await this.getOrCreateChat(client, "GROUP", remoteJid, null);
      return { ...emptyIdentity, chatId };
    }

    // Serialize updates that can join an existing customer or reposition its messages.
    await this.lock(client);
    const identities = [primary];
    const alternate = parseIdentity(alternateJid);
    if (alternate && alternate.kind !== primary.kind && [primary.kind, alternate.kind].every(kind => ["PN", "LID"].includes(kind))) {
      identities.push(alternate);
    } else if (primary.kind === "LID" && typeof phone === "string" && phonePattern.test(phone) && phone !== primary.value) {
      identities.push({ kind: "PN", value: phone });
    }

    const found = await this.lookup(client, identities);
    const lid = identities.find(identity => identity.kind === "LID");
    const pn = identities.find(identity => identity.kind === "PN");
    const boundLid = found.find(identity => identity.kind === "LID");
    if (pn && boundLid?.phone && boundLid.phone !== pn.value) {
      // A different PN is already confirmed for this LID. Preserve its existing binding.
      identities.splice(0, identities.length, primary);
    }
    const accepted = found.filter(row => identities.some(identity => identity.kind === row.kind && identity.value === row.value));
    const acceptedPhone = identities.find(identity => identity.kind === "PN")?.value;
    let customerId = accepted[0]?.customer_id;
    if (!customerId) {
      const { rows: [customer] } = await client.query(
        "INSERT INTO mek_customers (account_id,name,phone) VALUES ($1,$2,$3) RETURNING id",
        [this.accountId, cleanName, acceptedPhone || null],
      );
      customerId = customer.id;
    }
    const channel = primary.kind === "MESSENGER" ? "MESSENGER" : "WHATSAPP";
    const oldIds = new Set(accepted.map(row => row.customer_id).filter(id => id !== customerId));
    const chatId = createChat || oldIds.size ? await this.getOrCreateChat(client, channel, "customer:" + customerId, customerId) : null;
    for (const oldId of oldIds) await this.mergeCustomer(client, customerId, oldId, chatId);

    for (const identity of identities) {
      await client.query(
        `INSERT INTO mek_customer_identities (account_id,kind,value,customer_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (account_id,kind,value) DO NOTHING`,
        [this.accountId, identity.kind, identity.value, customerId],
      );
    }
    const { rows: [customer] } = await client.query(
      `UPDATE mek_customers SET phone=COALESCE(phone,$3),
           name=CASE WHEN name='' THEN $4 ELSE name END
       WHERE account_id=$1 AND id=$2 RETURNING phone`,
      [this.accountId, customerId, acceptedPhone || null, cleanName],
    );
    return { customerId, chatId, phone: customer.phone, lid: identities.includes(lid) ? lid.value : null };
  }

  async lookup(client, identities) {
    const result = await client.query(
      `SELECT i.kind,i.value,i.customer_id,c.phone
       FROM mek_customer_identities i JOIN mek_customers c ON (c.account_id,c.id)=(i.account_id,i.customer_id)
       WHERE i.account_id=$1 AND (i.kind,i.value) IN (SELECT * FROM unnest($2::text[], $3::text[]))
       ORDER BY i.customer_id`,
      [this.accountId, identities.map(identity => identity.kind), identities.map(identity => identity.value)],
    );
    return result.rows;
  }

  async getOrCreateChat(client, channel, key, customerId) {
    const {rows: [chat]} = await client.query(
      `INSERT INTO mek_chats (account_id,channel,remote_key,customer_id) VALUES ($1,$2,$3,$4)
       ON CONFLICT (account_id,channel,remote_key) DO UPDATE SET remote_key=EXCLUDED.remote_key RETURNING id`,
      [this.accountId, channel, key, customerId],
    );
    return chat.id;
  }

  async mergeCustomer(client, winnerId, oldId, chatId) {
    await client.query("SELECT id FROM mek_customers WHERE account_id=$1 AND id=ANY($2::bigint[]) ORDER BY id FOR UPDATE",
      [this.accountId, [winnerId, oldId]]);
    await client.query(
      `UPDATE mek_whatsapp_messages SET customer_id=$2,chat_id=$4
       WHERE account_id=$1 AND customer_id=$3`,
      [this.accountId, winnerId, oldId, chatId],
    );
    await client.query("UPDATE mek_customer_identities SET customer_id=$2 WHERE account_id=$1 AND customer_id=$3",
      [this.accountId, winnerId, oldId]);
    await client.query(
      `UPDATE mek_customers AS kept SET name=COALESCE(NULLIF(kept.name,''), old.name),
         phone=COALESCE(kept.phone,old.phone), notes=COALESCE(NULLIF(kept.notes,''),old.notes),
         source=COALESCE(NULLIF(kept.source,''),old.source)
       FROM mek_customers old WHERE kept.account_id=$1 AND kept.id=$2 AND old.account_id=$1 AND old.id=$3`,
      [this.accountId, winnerId, oldId],
    );
    const {rows: [tables]} = await client.query(`SELECT to_regclass('mek_customer_labels') IS NOT NULL AS labels,
      to_regclass('mek_customer_label_sync') IS NOT NULL AS label_sync`);
    if (tables.label_sync) {
      await client.query(`
        INSERT INTO mek_customer_label_sync AS kept
          (account_id,customer_id,label_id,active,local_active,sync_status,session_id,attempt_id,updated_at)
        SELECT account_id,$2,label_id,active,local_active,sync_status,session_id,attempt_id,updated_at
        FROM mek_customer_label_sync WHERE account_id=$1 AND customer_id=$3
        ON CONFLICT (account_id,customer_id,label_id) DO UPDATE
        SET active=EXCLUDED.active,local_active=EXCLUDED.local_active,sync_status=EXCLUDED.sync_status,
          session_id=EXCLUDED.session_id,attempt_id=EXCLUDED.attempt_id,updated_at=EXCLUDED.updated_at
        WHERE kept.updated_at<EXCLUDED.updated_at`,[this.accountId,winnerId,oldId]);
      await client.query(`
        INSERT INTO mek_customer_labels AS kept (account_id,customer_id,label_id,sync_status,updated_at)
        SELECT account_id,$2,label_id,sync_status,updated_at FROM mek_customer_labels WHERE account_id=$1 AND customer_id=$3
        ON CONFLICT (account_id,customer_id,label_id) DO UPDATE
        SET sync_status=EXCLUDED.sync_status,updated_at=EXCLUDED.updated_at
        WHERE kept.updated_at<EXCLUDED.updated_at`,[this.accountId,winnerId,oldId]);
      await client.query(`
        DELETE FROM mek_customer_labels l USING mek_customer_label_sync s
        WHERE (l.account_id,l.customer_id,l.label_id)=(s.account_id,s.customer_id,s.label_id)
          AND s.account_id=$1 AND s.customer_id=$2 AND NOT s.active AND l.updated_at<=s.updated_at`,[this.accountId,winnerId]);
    } else if (tables.labels) await client.query(
      `INSERT INTO mek_customer_labels (account_id,customer_id,label_id)
       SELECT account_id,$2,label_id FROM mek_customer_labels WHERE account_id=$1 AND customer_id=$3
       ON CONFLICT DO NOTHING`,
      [this.accountId, winnerId, oldId],
    );
    await client.query("UPDATE mek_customers SET merged_into=$2 WHERE account_id=$1 AND (id=$3 OR merged_into=$3)",
      [this.accountId, winnerId, oldId]);
    await client.query("UPDATE mek_chats SET merged_into=$2 WHERE account_id=$1 AND customer_id=$3",
      [this.accountId, chatId, oldId]);
  }
}
