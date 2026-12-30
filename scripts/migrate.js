import { requireCleanCustomerPhones } from "../src/customerPhoneMigration.js";
import mysql from "mysql2/promise";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { dbOptions, assertMySql } from "../src/db.js";
import { migrationChecksum, matchesMigrationChecksum } from "../src/schema.js";

async function isSafeOrderClassificationRetry(connection, applied) {
  // 036 first drops the immutable-channel trigger, then drops the old channel
  // CHECK. MariaDB may commit the trigger DDL before rejecting a later statement.
  // Retry only when that is the sole possible schema change from 036.
  if (!applied.some((row) => row.name === "017_order_channel.sql")) return false;
  if (applied.some((row) => row.name === "036_order_classification.sql"))
    return false;

  const [newColumns] = await connection.execute(
    `SELECT TABLE_NAME, COLUMN_NAME
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE()
       AND ((TABLE_NAME='account_orders' AND COLUMN_NAME IN
            ('order_type','sales_org','customer_group','customer_type'))
         OR (TABLE_NAME='users' AND COLUMN_NAME='customer_group'))`,
  );
  if (newColumns.length) return false;

  const [checks] = await connection.execute(
    `SELECT tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE
     FROM information_schema.TABLE_CONSTRAINTS AS tc
     JOIN information_schema.CHECK_CONSTRAINTS AS cc
       ON cc.CONSTRAINT_SCHEMA=tc.CONSTRAINT_SCHEMA
      AND cc.CONSTRAINT_NAME=tc.CONSTRAINT_NAME
     WHERE tc.CONSTRAINT_SCHEMA=DATABASE()
       AND tc.TABLE_NAME='account_orders'
       AND tc.CONSTRAINT_TYPE='CHECK'`,
  );
  const oldChannelCheck = checks.find(
    (row) => row.CONSTRAINT_NAME === "account_orders_channel_valid",
  );
  const normalizedClause = String(oldChannelCheck?.CHECK_CLAUSE ?? "")
    .replace(/[\s`]/g, "")
    .replace(/account_orders\./g, "")
    .toLowerCase();
  if (
    !normalizedClause.includes(
      "order_channelin('online','offline','unverified')",
    )
  )
    return false;
  if (
    checks.some((row) =>
      [
        "account_orders_type_valid",
        "account_orders_customer_type_valid",
        "account_orders_sales_org_valid",
      ].includes(row.CONSTRAINT_NAME),
    )
  )
    return false;

  const [newIndexes] = await connection.execute(
    `SELECT INDEX_NAME
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='account_orders'
       AND INDEX_NAME IN ('account_orders_type_date',
                          'account_orders_sales_org_date',
                          'account_orders_group_date',
                          'account_orders_customer_type_date')`,
  );
  return newIndexes.length === 0;
}

export async function migrate(config, statusOnly = false) {
  const connection = await mysql.createConnection({
    ...dbOptions(config),
    multipleStatements: true,
  });
  let locked = false,
    attemptsReady = false;
  try {
    await assertMySql(connection);
    const [[lock]] = await connection.query(
      "SELECT GET_LOCK('essra_schema_migrations',30) acquired",
    );
    if (Number(lock.acquired) !== 1)
      throw new Error("Another migration is running.");
    locked = true;
    await connection.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations(name VARCHAR(200) PRIMARY KEY, checksum CHAR(64) NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
    );
    const directory = new URL("../migrations/", import.meta.url);
    const files = (await readdir(directory))
      .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
      .sort();
    const [applied] = await connection.query(
      "SELECT name,checksum FROM schema_migrations",
    );
    const migrationNames = new Set(files);
    const unknownMigration = applied.find((row) => !migrationNames.has(row.name));
    if (unknownMigration) {
      const error = new Error(
        `Database contains migration ${unknownMigration.name}, which is newer than or unknown to this backend release. Deploy a matching backend version.`,
      );
      error.code = "UNKNOWN_APPLIED_MIGRATION";
      throw error;
    }
    const [attemptTables] = await connection.execute(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='schema_migration_attempts'",
    );
    const [unfinished] = attemptTables.length
      ? await connection.execute(
          "SELECT name,checksum FROM schema_migration_attempts",
        )
      : [[]];
    const recoverable036 =
      unfinished.length === 1 &&
      unfinished[0].name === "036_order_classification.sql" &&
      (await isSafeOrderClassificationRetry(connection, applied));
    if (recoverable036) {
      if (statusOnly) {
        console.log(
          "Recoverable interrupted migration: 036_order_classification.sql. The schema matches the verified pre-migration state; run npm run db:migrate to safely resume.",
        );
      } else {
        const [cleared] = await connection.execute(
          "DELETE FROM schema_migration_attempts WHERE name=? AND checksum=?",
          [unfinished[0].name, unfinished[0].checksum],
        );
        if (cleared.affectedRows !== 1) {
          const error = new Error(
            "Could not safely clear the verified 036 migration attempt marker. Run db:status and inspect the migration tables.",
          );
          error.code = "MIGRATION_RECOVERY_REQUIRED";
          throw error;
        }
        console.log(
          "Recovered the interrupted 036 attempt marker after verifying the pre-migration schema; resuming migration.",
        );
      }
    } else if (unfinished.length) {
      const error = new Error(
        `Migration recovery required for ${unfinished.map((row) => row.name).join(", ")}. Inspect the schema, ledger and attempt markers using docs/MIGRATION_RECOVERY.md before continuing.`,
      );
      error.code = "MIGRATION_RECOVERY_REQUIRED";
      throw error;
    }
    const pending = [];
    for (const name of files) {
      const sql = await readFile(new URL(name, directory), "utf8"),
        checksum = migrationChecksum(sql),
        previous = applied.find((row) => row.name === name);
      if (previous && !matchesMigrationChecksum(sql, previous.checksum))
        throw new Error(`Migration changed after application: ${name}`);
      if (previous) {
        console.log(`Applied: ${name}`);
        continue;
      }
      if (statusOnly) {
        console.log(`Pending: ${name}`);
        pending.push(name);
        continue;
      }
      if (!attemptsReady) {
        await connection.query(
          "CREATE TABLE IF NOT EXISTS schema_migration_attempts(name VARCHAR(200) PRIMARY KEY,checksum CHAR(64) NOT NULL,started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
        );
        attemptsReady = true;
      }
      const [attempts] = await connection.execute(
        "SELECT checksum FROM schema_migration_attempts WHERE name=?",
        [name],
      );
      if (attempts.length) {
        const error = new Error(
          `Migration recovery required for ${name}. A previous attempt may have committed DDL. Inspect the schema and ledger using docs/MIGRATION_RECOVERY.md; do not retry blindly.`,
        );
        error.code = "MIGRATION_RECOVERY_REQUIRED";
        throw error;
      }
      // Also recognize partial customer DDL left by the older runner, which did
      // not write attempt markers. Never guess whether such DDL was complete.
      const customerDdl = {
        "013_customer_registration_source.sql": [
          "users",
          "registration_source",
        ],
        "014_customer_editing.sql": ["users", "phone_e164"],
      }[name];
      const [unrecorded] = customerDdl
        ? await connection.execute(
            "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?",
            customerDdl,
          )
        : name === "015_customer_mobile_unique.sql"
          ? await connection.execute(
              "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND INDEX_NAME='customer_mobile_unique'",
            )
          : [[]];
      if (unrecorded.length) {
        const error = new Error(
          `Migration recovery required for ${name}: schema changes exist without a matching ledger entry. Follow docs/MIGRATION_RECOVERY.md.`,
        );
        error.code = "MIGRATION_RECOVERY_REQUIRED";
        throw error;
      }
      let customerPhones;
      if (
        ["014_customer_editing.sql", "015_customer_mobile_unique.sql"].includes(
          name,
        )
      )
        customerPhones = await requireCleanCustomerPhones(connection);
      if (name === "015_customer_mobile_unique.sql") {
        await connection.beginTransaction();
        try {
          for (const phone of customerPhones)
            await connection.execute(
              "UPDATE users SET phone_e164=?,phone_country=?,updated_at=updated_at WHERE id=?",
              [phone.number, phone.country, phone.id],
            );
          await connection.commit();
        } catch (error) {
          await connection.rollback();
          throw error;
        }
      }
      // MySQL DDL implicitly commits: do not pretend a failed DDL file can be rolled back.
      // Persist the attempt BEFORE DDL. A lost connection or partial ALTER leaves
      // this marker behind and blocks the next run until explicit reconciliation.
      await connection.execute(
        "INSERT INTO schema_migration_attempts(name,checksum) VALUES(?,?)",
        [name, checksum],
      );
      await connection.query(sql);
      await connection.execute(
        "INSERT INTO schema_migrations(name,checksum) VALUES(?,?)",
        [name, checksum],
      );
      await connection.execute(
        "DELETE FROM schema_migration_attempts WHERE name=?",
        [name],
      );
      console.log(`Migrated: ${name}`);
    }
    if (statusOnly && pending.length) {
      const error = new Error(`Pending migrations: ${pending.join(", ")}`);
      error.code = "MIGRATIONS_PENDING";
      throw error;
    }
  } finally {
    if (locked)
      await connection.query("SELECT RELEASE_LOCK('essra_schema_migrations')");
    await connection.end();
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await migrate(loadConfig(), process.argv.includes("--status"));
}
