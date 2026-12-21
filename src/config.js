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
  CASHFREE_API_VERSION: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default("2026-01-01"),
  CASHFREE_RETURN_URL: z.string().default(""),
  CASHFREE_NOTIFY_URL: z.string().default(""),
  CASHFREE_SANDBOX_RETURN_URL: z.string().default(""),
  CASHFREE_SANDBOX_TESTING_ENABLED: z.enum(["true", "false"]).default("false"),
  CASHFREE_SANDBOX_CHECKOUT_ENABLED: z.enum(["true", "false"]).default("false"),
  CASHFREE_SANDBOX_TESTER_ADMINS: z.string().default(""),
  CASHFREE_SANDBOX_TEST_CUSTOMER_NAME: z.string().trim().min(1).max(120).default("ESSRA Sandbox Tester"),
  CASHFREE_SANDBOX_TEST_CUSTOMER_EMAIL: z.string().trim().email().max(254).default("essra-sandbox-tester@example.invalid"),
  CASHFREE_SANDBOX_TEST_CUSTOMER_PHONE: z.string().regex(/^\+?[\d ()-]{7,20}$/).default("+919999999999"),
  CASHFREE_SANDBOX_TEST_AMOUNT: z.string().regex(/^\d{1,10}\.\d{2}$/).default("1.00"),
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
  config.cashfreeConfigured = Boolean(
    config.CASHFREE_CLIENT_ID && config.CASHFREE_CLIENT_SECRET &&
    config.CASHFREE_RETURN_URL && config.CASHFREE_NOTIFY_URL,
  );
  config.cashfreeSandboxReturnUrlValid = (() => {
    if (!config.CASHFREE_SANDBOX_RETURN_URL) return false;
    try {
      const url = new URL(config.CASHFREE_SANDBOX_RETURN_URL);
      return ['http:', 'https:'].includes(url.protocol) &&
        !url.username && !url.password && !url.hash &&
        (config.NODE_ENV !== 'production' || url.protocol === 'https:') &&
        (config.NODE_ENV !== 'production' || config.origins.includes(url.origin)) &&
        url.pathname === '/admin' && url.searchParams.get('view') === 'payments';
    } catch { return false; }
  })();
  config.cashfreeSandboxTesterAdmins = config.CASHFREE_SANDBOX_TESTER_ADMINS.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (config.cashfreeSandboxTesterAdmins.some((email) => !z.string().email().safeParse(email).success))
    throw new Error("Invalid configuration: CASHFREE_SANDBOX_TESTER_ADMINS");
  config.cashfreeSandboxTestingAvailable = Boolean(
    config.CASHFREE_ENV === "sandbox" &&
    config.CASHFREE_SANDBOX_TESTING_ENABLED === "true" &&
    config.cashfreeConfigured &&
    config.cashfreeSandboxReturnUrlValid &&
    config.cashfreeSandboxTesterAdmins.length,
  );
  config.cashfreeSandboxCheckoutAvailable = Boolean(
    config.cashfreeSandboxTestingAvailable &&
    config.CASHFREE_SANDBOX_CHECKOUT_ENABLED === "true",
  );
  config.cashfreeCustomerPaymentsAvailable = Boolean(
    config.CASHFREE_ENV === "production" &&
    config.CASHFREE_ENABLED === "true" &&
    config.cashfreeConfigured,
  );
  for (const key of ["CASHFREE_RETURN_URL", "CASHFREE_NOTIFY_URL"]) {
    const value = config[key];
    if (!value) continue;
    let url;
    try { url = new URL(value); } catch { throw new Error(`Invalid configuration: ${key}`); }
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (!(["https:"].includes(url.protocol) || (!config.production && local && url.protocol === "http:")) || url.username || url.password)
      throw new Error(`Invalid configuration: ${key}`);
  }
  return Object.freeze(config);
}
