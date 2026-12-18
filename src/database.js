import { createPool, assertMySql } from "./db.js";
import { ensureSchema } from "./schema.js";
import { ApiError } from "./http.js";

// Readiness is separate from liveness: never simulate account storage when MySQL is absent.
export function createDatabase(config) {
  const pool = config.databaseConfigured ? createPool(config) : null;
  let initialization;
  let ready = false;
  let retryAfter = 0;
  async function ensureReady() {
    if (!pool)
      throw new ApiError(
        503,
        "DATABASE_NOT_CONFIGURED",
        "Account service is not ready. Please try again later.",
      );
    if (ready) return;
    if (Date.now() < retryAfter)
      throw new ApiError(
        503,
        "DATABASE_NOT_READY",
        "Account service is temporarily unavailable. Please try again later.",
      );
    if (!initialization) {
      initialization = (async () => {
        let stage = "connection";
        try {
          await assertMySql(pool);
          stage = "schema";
          await ensureSchema(pool);
          ready = true;
        } catch (error) {
          // Never log raw driver messages: they may contain SQL or credentials.
          const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
            ? error.code : "READINESS_CHECK_FAILED";
          const migration = typeof error.migration === "string" && /^\d{3}_[a-z0-9_]+\.sql$/.test(error.migration)
            ? error.migration : undefined;
          console.error(JSON.stringify({ event: "database_not_ready", stage, code, ...(migration ? { migration } : {}) }));
          retryAfter = Date.now() + 5000;
          throw new ApiError(
            503,
            "DATABASE_NOT_READY",
            "Account service is temporarily unavailable. Please try again later.",
          );
        } finally {
          initialization = null;
        }
      })();
    }
    return initialization;
  }
  return {
    async execute(...args) {
      await ensureReady();
      return pool.execute(...args);
    },
    async query(...args) {
      await ensureReady();
      return pool.query(...args);
    },
    async getConnection() {
      await ensureReady();
      return pool.getConnection();
    },
    async end() {
      await pool?.end();
    },
  };
}
