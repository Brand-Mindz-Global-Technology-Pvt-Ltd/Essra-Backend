import { readdir, readFile } from "node:fs/promises";
import { digest } from "./security.js";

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
    const checksum = digest(await readFile(new URL(name, directory), "utf8"));
    if (!applied.some((row) => row.name === name && row.checksum === checksum))
      throw new Error(`Missing or changed migration: ${name}`);
  }
}
