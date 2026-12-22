import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  HOST: z.string().min(1).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
  DB_HOST: z.string().default("127.0.0.1"),
  DB_PORT: z.coerce.number().int().min(1).max(65535).default(3306),
  DB_NAME: z
    .string()
    .regex(/^[a-zA-Z0-9_]*$/)
    .default(""),
  DB_USER: z.string().default(""),
  DB_PASSWORD: z.string().default(""),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(50).default(10),
  DB_SSL: z.enum(["true", "false"]).default("false"),
  CORS_ORIGINS: z.string().min(1),
  LOCAL_BROWSER_ORIGINS: z.string().default('http://127.0.0.1:5173,http://localhost:5173'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  SESSION_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  GOOGLE_CLIENT_ID: z.string().default(""),
  ADMIN_GOOGLE_CLIENT_ID: z.string().default(""),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_USER: z.string().default(""),
  SMTP_PASSWORD: z.string().default(""),
  SMTP_FROM: z.union([z.literal(""),z.string().email()]).default(""),
  CONTACT_TO: z.union([z.literal(""),z.string().email()]).default(""),
  OTP_SECRET: z.union([z.literal(""),z.string().min(32)]).default(""),
  CASHFREE_ENABLED: z.enum(["true", "false"]).default("false"),
  CASHFREE_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  CASHFREE_CLIENT_ID: z.string().default(""),
  CASHFREE_CLIENT_SECRET: z.string().default(""),
  CASHFREE_WEBHOOK_SECRET: z.string().default(""),
  CASHFREE_API_VERSION: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default("2025-01-01"),
  CASHFREE_RETURN_URL: z.string().default(""),
  CASHFREE_NOTIFY_URL: z.string().default(""),
  CASHFREE_REFUNDS_ENABLED: z.enum(["true", "false"]).default("false"),
});

export function loadConfig(
  env = process.env,
  { allowUnconfiguredDatabase = false } = {},
) {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Report variable names, never secrets or their contents.
    throw new Error(
      `Invalid configuration: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
    );
  }
  const config = parsed.data;
  // Managed hosting must expose the listener to its reverse proxy. Explicit
  // platform settings always take precedence; local development stays local.
  config.HOST ??= config.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";
  config.PORT ??= config.NODE_ENV === "production" ? 3000 : 4000;
  config.databaseConfigured = Boolean(
    config.DB_NAME && config.DB_USER && config.DB_PASSWORD,
  );
  if (
    !config.databaseConfigured &&
    (!allowUnconfiguredDatabase || config.NODE_ENV === "production")
  ) {
    throw new Error(
      "Configure DB_NAME, DB_USER and DB_PASSWORD before using the database.",
    );
  }
  config.origins = config.CORS_ORIGINS.split(",").map((value) => {
    const url = new URL(value.trim());
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.origin !== value.trim()
    )
      throw new Error("CORS_ORIGINS must contain exact HTTP(S) origins");
    if (config.NODE_ENV === "production" && url.protocol !== "https:")
      throw new Error("Production CORS origins require HTTPS");
    return url.origin;
  });
  // Explicit loopback development sites only. This never accepts arbitrary HTTP
  // origins, LAN addresses, wildcard hosts or other local ports.
  config.localBrowserOrigins = config.LOCAL_BROWSER_ORIGINS.split(',').map(value=>value.trim()).filter(Boolean);
  const allowedLocal = new Set(['http://127.0.0.1:5173','http://localhost:5173']);
  if(config.localBrowserOrigins.some(origin=>!allowedLocal.has(origin))) throw new Error('LOCAL_BROWSER_ORIGINS only supports the approved loopback development origins');
  config.origins = [...new Set([...config.origins,...config.localBrowserOrigins])];
  config.production = config.NODE_ENV === "production";
  config.cookieName = config.production
    ? "__Host-essra_session"
    : "essra_session";
  config.adminCookieName = config.production ? "__Host-essra_admin_session" : "essra_admin_session";
  config.cashfreeBaseUrl = config.CASHFREE_ENV === "production"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
  let cashfreeConfigurationError;
  for (const key of ["CASHFREE_RETURN_URL", "CASHFREE_NOTIFY_URL"]) {
    const value = config[key];
    if (!value) continue;
    let url;
    try { url = new URL(value); } catch {
      cashfreeConfigurationError ??= `invalid_${key.toLowerCase()}`;
      continue;
    }
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (!(["https:"].includes(url.protocol) || (!config.production && local && url.protocol === "http:")) || url.username || url.password)
      cashfreeConfigurationError ??= `invalid_${key.toLowerCase()}`;
    if (key === "CASHFREE_RETURN_URL" &&
        (url.pathname !== "/payments/return" || url.search || url.hash || !config.origins.includes(url.origin)))
      cashfreeConfigurationError ??= "invalid_cashfree_return_url";
  }
  // Cashfree is optional. Bad payment settings disable hosted checkout without
  // preventing unrelated storefront and admin API routes from starting.
  const cashfreeMissingSettings = [
    ["CASHFREE_CLIENT_ID", config.CASHFREE_CLIENT_ID],
    ["CASHFREE_CLIENT_SECRET", config.CASHFREE_CLIENT_SECRET],
    ["CASHFREE_RETURN_URL", config.CASHFREE_RETURN_URL],
    ["CASHFREE_NOTIFY_URL", config.CASHFREE_NOTIFY_URL],
  ].filter(([, value]) => !value).map(([name]) => name);
  config.cashfreeConfigurationError = cashfreeConfigurationError;
  config.cashfreeMissingSettings = cashfreeMissingSettings;
  config.cashfreeConfigured = Boolean(
    !cashfreeConfigurationError && cashfreeMissingSettings.length === 0,
  );
  config.cashfreeCustomerPaymentsAvailable = Boolean(
    config.CASHFREE_ENABLED === "true" && config.cashfreeConfigured,
  );
  return Object.freeze(config);
}

export function cashfreeCustomerPaymentsAvailableFor(config, user) {
  // Sandbox testing is available to every authenticated customer. Sandbox
  // orders remain marked test-only and are excluded from fulfillment/revenue.
  return Boolean(config.cashfreeCustomerPaymentsAvailable && user?.id);
}

export function cashfreeCustomerPaymentUnavailableReason(config, user) {
  if (cashfreeCustomerPaymentsAvailableFor(config, user)) return null;
  if (config.CASHFREE_ENABLED !== 'true') return 'payments_disabled';
  if (!config.cashfreeConfigured) return 'configuration_incomplete';
  return 'payments_unavailable';
}
