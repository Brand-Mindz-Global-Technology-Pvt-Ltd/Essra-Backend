import { readdir, readFile } from "node:fs/promises";
import { digest } from "./security.js";

export const migrationChecksum = (sql) => digest(sql.replace(/\r\n/g, "\n"));

export function matchesMigrationChecksum(sql, checksum) {
  const normalized = sql.replace(/\r\n/g, "\n");
  // Accept legacy Windows hashes without changing recorded migration history.
  return checksum === digest(normalized) ||
    checksum === digest(normalized.replace(/\n/g, "\r\n"));
}

export async function ensureSchema(pool) {
  const directory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(directory))
    .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  const [applied] = await pool.execute(
    "SELECT name,checksum FROM schema_migrations",
  );
  for (const name of files) {
    const sql = await readFile(new URL(name, directory), "utf8");
    const row = applied.find((entry) => entry.name === name);
    if (!row) {
      const error = new Error(`Migration is not applied: ${name}`);
      error.code = "MIGRATION_NOT_APPLIED";
      error.migration = name;
      throw error;
    }
    if (!matchesMigrationChecksum(sql, row.checksum)) {
      const error = new Error(`Missing or changed migration: ${name}`);
      error.code = "MIGRATION_CHECKSUM_MISMATCH";
      error.migration = name;
      throw error;
    }
  }
  const known = new Set(files);
  const unknown = applied.find((entry) => !known.has(entry.name));
  if (unknown) {
    const error = new Error(`Database has a migration unknown to this API release: ${unknown.name}`);
    error.code = "UNKNOWN_APPLIED_MIGRATION";
    error.migration = unknown.name;
    throw error;
  }
}
