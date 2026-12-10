import { requireCleanCustomerPhones } from '../src/customerPhoneMigration.js';
import mysql from "mysql2/promise";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { dbOptions, assertMySql } from "../src/db.js";
import { migrationChecksum, matchesMigrationChecksum } from "../src/schema.js";

export async function migrate(config, statusOnly = false) {
  const connection = await mysql.createConnection({
    ...dbOptions(config),
    multipleStatements: true,
  });
  let locked = false;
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
        continue;
      }
      let customerPhones;
      if (['014_customer_editing.sql','015_customer_mobile_unique.sql'].includes(name)) customerPhones = await requireCleanCustomerPhones(connection);
      if(name === '015_customer_mobile_unique.sql') {
        await connection.beginTransaction();
        try {
          for(const phone of customerPhones) await connection.execute('UPDATE users SET phone_e164=?,phone_country=?,updated_at=updated_at WHERE id=?',[phone.number,phone.country,phone.id]);
          await connection.commit();
        } catch(error) { await connection.rollback(); throw error; }
      }
      // MySQL DDL implicitly commits: do not pretend a failed DDL file can be rolled back.
      await connection.query(sql);
      await connection.execute(
        "INSERT INTO schema_migrations(name,checksum) VALUES(?,?)",
        [name, checksum],
      );
      console.log(`Migrated: ${name}`);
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
