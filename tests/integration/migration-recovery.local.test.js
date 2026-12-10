import { test } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { migrate } from "../../scripts/migrate.js";
import { migrationChecksum, ensureSchema } from "../../src/schema.js";

test(
  "partial migration 014 blocks retry and supports explicit inspected reconciliation",
  {
    skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1",
    timeout: 30000,
  },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
    };
    const name = "essra_recovery_test_" + randomUUID().replaceAll("-", "");
    const root = await mysql.createConnection(options),
      original = mysql.createConnection;
    let db;
    const config = {
      DB_HOST: options.host,
      DB_PORT: options.port,
      DB_USER: options.user,
      DB_PASSWORD: options.password,
      DB_NAME: name,
    };
    const directory = new URL("../../migrations/", import.meta.url);
    const file = "014_customer_editing.sql",
      sql = await readFile(new URL(file, directory), "utf8");
    const immutable = await Promise.all(
      [
        "013_customer_registration_source.sql",
        file,
        "015_customer_mobile_unique.sql",
      ].map(async (name) => [
        name,
        migrationChecksum(await readFile(new URL(name, directory), "utf8")),
      ]),
    );
    try {
      await root.query(
        `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
      db = await mysql.createConnection({
        ...options,
        database: name,
        multipleStatements: true,
      });
      await db.query(
        "CREATE TABLE schema_migrations(name VARCHAR(200) PRIMARY KEY,checksum CHAR(64) NOT NULL,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
      );
      for (const name of (await readdir(directory))
        .filter((name) => /^\d{3}_/.test(name) && name < "014")
        .sort()) {
        const text = await readFile(new URL(name, directory), "utf8");
        await db.query(text);
        await db.execute(
          "INSERT INTO schema_migrations(name,checksum) VALUES(?,?)",
          [name, migrationChecksum(text)],
        );
      }
      const user = randomUUID();
      await db.execute(
        "INSERT INTO users(id,name,username,email,phone) VALUES(?,'Legacy','legacy','legacy@example.invalid','+4915112345678')",
        [user],
      );
      await t.test(
        "an interruption leaves committed DDL and a durable attempt marker",
        async () => {
          let inject = true;
          mysql.createConnection = async (...args) => {
            const connection = await original(...args),
              query = connection.query.bind(connection);
            connection.query = async (text, ...rest) => {
              if (inject && text === sql) {
                inject = false;
                const start = text.indexOf("ALTER TABLE");
                await query(text.slice(start, text.indexOf(";", start) + 1));
                throw Object.assign(
                  Error("Local fault after committed users ALTER"),
                  { code: "LOCAL_DDL_INTERRUPTION" },
                );
              }
              return query(text, ...rest);
            };
            return connection;
          };
          try {
            await assert.rejects(
              migrate(config),
              (error) => error.code === "LOCAL_DDL_INTERRUPTION",
            );
          } finally {
            mysql.createConnection = original;
          }
          const [attempts] = await db.execute(
            "SELECT checksum FROM schema_migration_attempts WHERE name=?",
            [file],
          );
          assert.equal(attempts[0].checksum, migrationChecksum(sql));
          const [ledger] = await db.execute(
            "SELECT name FROM schema_migrations WHERE name=?",
            [file],
          );
          assert.equal(ledger.length, 0);
          await assert.rejects(
            migrate(config),
            (error) => error.code === "MIGRATION_RECOVERY_REQUIRED",
          );
        },
      );
      await t.test(
        "legacy partial changes without a marker are also blocked",
        async () => {
          await db.execute(
            "DELETE FROM schema_migration_attempts WHERE name=?",
            [file],
          );
          await assert.rejects(
            migrate(config),
            (error) => error.code === "MIGRATION_RECOVERY_REQUIRED",
          );
        },
      );
      await t.test(
        "operator verifies the boundary, completes only missing DDL and reconciles the original checksum",
        async () => {
          const [columns] = await db.execute(
            "SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME IN ('phone_e164','address_type','link_user_id')",
          );
          assert.deepEqual(
            columns.map((row) => [row.TABLE_NAME, row.COLUMN_NAME]),
            [["users", "phone_e164"]],
          );
          // Explicit local recovery, not the normal runner: users ALTER is complete.
          // Execute remaining statements verbatim from the immutable migration.
          await db.query(sql.slice(sql.indexOf("ALTER TABLE user_addresses")));
          const [indexes] = await db.execute(
            "SHOW INDEX FROM user_addresses WHERE Key_name='one_default_address_per_type'",
          );
          assert.equal(indexes.length, 2);
          const [[constraints]] = await db.execute(
            "SELECT COUNT(*) total FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_NAME IN ('customer_creator','customer_editor','customer_notes_editor','signup_link_customer')",
          );
          assert.equal(Number(constraints.total), 4);
          const [defaults] = await db.execute(
            "SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME IN ('email','username')",
          );
          assert.ok(defaults.every((row) => row.IS_NULLABLE === "YES"));
          await db.execute(
            "INSERT INTO schema_migrations(name,checksum) VALUES(?,?)",
            [file, migrationChecksum(sql)],
          );
          await migrate(config);
          await ensureSchema(db);
          const [[stored]] = await db.execute(
            "SELECT id,phone,phone_e164 FROM users WHERE id=?",
            [user],
          );
          assert.deepEqual(stored, {
            id: user,
            phone: "+4915112345678",
            phone_e164: "+4915112345678",
          });
          await migrate(config); // Applied migrations are safely skipped.
          const [attempts] = await db.execute(
            "SELECT name FROM schema_migration_attempts",
          );
          assert.equal(attempts.length, 0);
        },
      );
      await t.test(
        "a marker left after ledger commit requires reconciliation instead of silent skipping",
        async () => {
          await db.execute(
            "INSERT INTO schema_migration_attempts(name,checksum) VALUES(?,?)",
            [file, migrationChecksum(sql)],
          );
          await assert.rejects(
            migrate(config),
            (error) => error.code === "MIGRATION_RECOVERY_REQUIRED",
          );
          // Operator verifies the existing checksum and physical schema before clearing.
          await ensureSchema(db);
          const [[row]] = await db.execute(
            "SELECT checksum FROM schema_migrations WHERE name=?",
            [file],
          );
          assert.equal(row.checksum, migrationChecksum(sql));
          await db.execute(
            "DELETE FROM schema_migration_attempts WHERE name=? AND checksum=?",
            [file, migrationChecksum(sql)],
          );
          await migrate(config);
        },
      );
      for (const [name, checksum] of immutable)
        assert.equal(
          migrationChecksum(await readFile(new URL(name, directory), "utf8")),
          checksum,
        );
    } finally {
      mysql.createConnection = original;
      if (db) await db.end();
      if (!/^essra_recovery_test_[a-f0-9]{32}$/.test(name))
        throw Error("Unsafe cleanup");
      await root.query(`DROP DATABASE \`${name}\``);
      await root.end();
    }
  },
);
