import { loadConfig } from "./config.js";
import { createDatabase } from "./database.js";
import { createApp } from "./app.js";

const config = loadConfig(process.env, { allowUnconfiguredDatabase: true });
const pool = createDatabase(config);
if (config.cashfreeConfigurationError || config.cashfreeMissingSettings.length)
  console.error(JSON.stringify({
    level: "error",
    event: config.cashfreeConfigurationError
      ? "cashfree_configuration_invalid"
      : "cashfree_configuration_incomplete",
    ...(config.cashfreeConfigurationError
      ? { code: config.cashfreeConfigurationError }
      : { missing: config.cashfreeMissingSettings }),
    onlinePayments: "disabled",
  }));
if (!config.databaseConfigured)
  console.warn(
    "MySQL is not configured. API is live; account endpoints return 503 until .env is configured and the API restarted.",
  );
const app = createApp({ pool, config });
const server = app.listen(config.PORT, config.HOST, () =>
  console.log(`ESSRA API listening on ${config.HOST}:${config.PORT}`),
);
server.requestTimeout = 30000;
server.headersTimeout = 15000;
const cleanup = setInterval(
  () => {
    pool
      .execute(
        "DELETE FROM sessions WHERE expires_at<=UTC_TIMESTAMP() LIMIT 1000",
      )
      .catch(() => console.error("Session cleanup failed"));
    pool.execute("DELETE FROM admin_sessions WHERE expires_at<=UTC_TIMESTAMP() LIMIT 1000").catch(()=>console.error("Admin session cleanup failed"));
    pool.execute("DELETE FROM google_customer_verifications WHERE expires_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR)").catch(()=>console.error("Google verification cleanup failed"));
    pool.execute("DELETE FROM mobile_change_challenges WHERE expires_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR) LIMIT 1000").catch(()=>console.error("Mobile verification cleanup failed"));
    pool.execute("DELETE FROM signup_verifications WHERE expires_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR)").catch(()=>console.error("Verification cleanup failed"));
  },
  60 * 60 * 1000,
).unref();

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(cleanup);
  const force = setTimeout(() => process.exit(1), 10000).unref();
  server.close(async () => {
    await pool.end();
    clearTimeout(force);
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
