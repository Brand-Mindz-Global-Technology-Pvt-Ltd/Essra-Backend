import { normalizeMobile } from "./customerValidation.js";

export async function inspectCustomerPhones(connection) {
  const [columns] = await connection.execute(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='phone_country'",
  );
  const [rows] = await connection.execute(
    `SELECT id,phone,${columns.length ? "phone_country" : "NULL phone_country"} FROM users WHERE phone IS NOT NULL`,
  );
  const normalized = [],
    issues = [],
    seen = new Map();
  for (const row of rows) {
    try {
      const phone = normalizeMobile(row.phone, row.phone_country);
      if (seen.has(phone.number))
        issues.push({
          type: "duplicate",
          customerIds: [seen.get(phone.number), row.id],
        });
      else seen.set(phone.number, row.id);
      normalized.push({ id: row.id, ...phone });
    } catch {
      issues.push({
        type: "invalid_or_country_unverified",
        customerIds: [row.id],
      });
    }
  }
  return { normalized, issues };
}
export async function requireCleanCustomerPhones(connection) {
  const audit = await inspectCustomerPhones(connection);
  if (audit.issues.length)
    throw new Error(
      `Customer phone migration blocked; verify conflicting records without merging or deleting: ${JSON.stringify(audit.issues)}`,
    );
  return audit.normalized;
}
