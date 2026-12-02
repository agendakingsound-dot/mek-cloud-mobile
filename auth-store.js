import {
  BufferJSON,
  initAuthCreds,
  proto,
} from "@whiskeysockets/baileys";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const envelope = "mek:v1";

export class PostgresAuthStore {
  constructor(pool, sessionId = "primary", encryptionKey = process.env.WHATSAPP_SESSION_ENCRYPTION_KEY || "") {
    this.pool = pool;
    this.sessionId = sessionId;
    this.key = encryptionKey ? Buffer.from(encryptionKey, "base64") : null;
    if (this.key && this.key.length !== 32) throw new Error("INVALID_SESSION_ENCRYPTION_KEY");
  }

  serialize(value) {
    const json = JSON.stringify(value, BufferJSON.replacer);
    if (!this.key) return json;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(this.sessionId));
    const ciphertext = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
    return [envelope, iv.toString("base64"), cipher.getAuthTag().toString("base64"), ciphertext.toString("base64")].join(".");
  }

  deserialize(value) {
    if (!value.startsWith(envelope + ".")) return JSON.parse(value, BufferJSON.reviver);
    if (!this.key) throw new Error("SESSION_ENCRYPTION_KEY_REQUIRED");
    const [, iv, tag, ciphertext] = value.split(".");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
    decipher.setAAD(Buffer.from(this.sessionId));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8"), BufferJSON.reviver);
  }

  async hasRegisteredCreds() {
    const result = await this.pool.query(
      `SELECT payload
       FROM mek_whatsapp_auth_creds
       WHERE session_id = $1`,
      [this.sessionId]
    );

    if (!result.rowCount) {
      return false;
    }

    return Boolean(this.deserialize(result.rows[0].payload)?.registered);
  }

  async load() {
    const credsResult = await this.pool.query(
      `SELECT payload
       FROM mek_whatsapp_auth_creds
       WHERE session_id = $1`,
      [this.sessionId]
    );

    const creds = credsResult.rowCount
      ? this.deserialize(credsResult.rows[0].payload)
      : initAuthCreds();

    const keys = {
      get: async (type, ids) => {
        if (!ids?.length) {
          return {};
        }

        const result = await this.pool.query(
          `SELECT key_id, payload
           FROM mek_whatsapp_auth_keys
           WHERE session_id = $1
             AND category = $2
             AND key_id = ANY($3::text[])`,
          [this.sessionId, type, ids]
        );

        const data = {};

        for (const row of result.rows) {
          let value = this.deserialize(row.payload);

          if (type === "app-state-sync-key" && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }

          data[row.key_id] = value;
        }

        return data;
      },

      set: async (data) => {
        const client = await this.pool.connect();

        try {
          await client.query("BEGIN");

          for (const category of Object.keys(data || {})) {
            const entries = data[category] || {};

            for (const [keyId, value] of Object.entries(entries)) {
              if (value === null || typeof value === "undefined") {
                await client.query(
                  `DELETE FROM mek_whatsapp_auth_keys
                   WHERE session_id = $1
                     AND category = $2
                     AND key_id = $3`,
                  [this.sessionId, category, keyId]
                );
              } else {
                await client.query(
                  `INSERT INTO mek_whatsapp_auth_keys
                    (session_id, category, key_id, payload, updated_at)
                   VALUES ($1, $2, $3, $4, NOW())
                   ON CONFLICT (session_id, category, key_id)
                   DO UPDATE SET
                     payload = EXCLUDED.payload,
                     updated_at = NOW()`,
                  [
                    this.sessionId,
                    category,
                    keyId,
                    this.serialize(value),
                  ]
                );
              }
            }
          }

          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      },

      clear: async () => {
        await this.clear();
      },
    };

    const saveCreds = async () => {
      await this.pool.query(
        `INSERT INTO mek_whatsapp_auth_creds
          (session_id, payload, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (session_id)
         DO UPDATE SET
           payload = EXCLUDED.payload,
           updated_at = NOW()`,
        [this.sessionId, this.serialize(creds)]
      );
    };

    return {
      state: {
        creds,
        keys,
      },
      saveCreds,
    };
  }

  async clear() {
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");

      await client.query(
        `DELETE FROM mek_whatsapp_auth_keys WHERE session_id = $1`,
        [this.sessionId]
      );

      await client.query(
        `DELETE FROM mek_whatsapp_auth_creds WHERE session_id = $1`,
        [this.sessionId]
      );

      await client.query(
        `DELETE FROM mek_whatsapp_state WHERE session_id = $1`,
        [this.sessionId]
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
