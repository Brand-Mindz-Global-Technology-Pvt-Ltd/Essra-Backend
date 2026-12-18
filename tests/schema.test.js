import { test } from "node:test";
import assert from "node:assert/strict";
import { digest } from "../src/security.js";
import { migrationChecksum, matchesMigrationChecksum, ensureSchema } from "../src/schema.js";
import { readdir, readFile } from "node:fs/promises";

test("migration checksums survive Linux/Windows deployment but reject SQL edits", () => {
  const sql = "CREATE TABLE example (id INT);\n";
  const windows = sql.replace(/\n/g, "\r\n");
  assert.equal(migrationChecksum(sql), migrationChecksum(windows));
  assert.ok(matchesMigrationChecksum(sql, digest(windows)));
  assert.ok(matchesMigrationChecksum(windows, digest(sql)));
  assert.equal(matchesMigrationChecksum(sql.replace("INT", "TEXT"), digest(windows)), false);
});

test("schema readiness accepts legacy checksums and rejects modified migrations", async () => {
  const directory = new URL("../migrations/", import.meta.url);
  const rows = await Promise.all((await readdir(directory)).filter(name => name.endsWith(".sql")).map(async name => {
    const sql = await readFile(new URL(name, directory), "utf8");
    return { name, checksum: digest(sql.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")) };
  }));
  const pool = { execute: async () => [rows] };
  await ensureSchema(pool);
  rows[0].checksum = digest("different SQL");
  await assert.rejects(ensureSchema(pool), /Missing or changed migration/);
});

test("schema readiness identifies pending and unknown migrations precisely", async () => {
  const directory = new URL("../migrations/", import.meta.url);
  const rows = await Promise.all((await readdir(directory)).filter(name => name.endsWith(".sql")).map(async name => {
    const sql = await readFile(new URL(name, directory), "utf8");
    return { name, checksum: migrationChecksum(sql) };
  }));
  const pool = { execute: async () => [rows] };
  const lastMigration = rows.at(-1);
  rows.pop();
  await assert.rejects(ensureSchema(pool), (error) =>
    error.code === "MIGRATION_NOT_APPLIED" && error.migration === lastMigration.name,
  );
  rows.push(lastMigration, { name: "999_future_migration.sql", checksum: "0".repeat(64) });
  await assert.rejects(ensureSchema(pool), (error) =>
    error.code === "UNKNOWN_APPLIED_MIGRATION" && error.migration === "999_future_migration.sql",
  );
});
