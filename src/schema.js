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
  if (applied.length !== files.length)
    throw new Error(
      "Database schema differs from this API version. Apply the matching migrations before startup.",
    );
  for (const name of files) {
    const sql = await readFile(new URL(name, directory), "utf8");
    if (!applied.some((row) => row.name === name && matchesMigrationChecksum(sql, row.checksum)))
      throw new Error(`Missing or changed migration: ${name}`);
  }
}
