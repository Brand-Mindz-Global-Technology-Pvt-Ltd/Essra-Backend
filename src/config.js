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
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  SESSION_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  GOOGLE_CLIENT_ID: z.string().default(""),
  ADMIN_EMAILS: z.string().default(""),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_USER: z.string().default(""),
  SMTP_PASSWORD: z.string().default(""),
  SMTP_FROM: z.union([z.literal(""),z.string().email()]).default(""),
  OTP_SECRET: z.union([z.literal(""),z.string().min(32)]).default(""),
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
  config.adminEmails = config.ADMIN_EMAILS.split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  if (config.adminEmails.some(value => !z.string().email().safeParse(value).success))
    throw new Error("ADMIN_EMAILS must contain registered email addresses");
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
  config.production = config.NODE_ENV === "production";
  config.cookieName = config.production
    ? "__Host-essra_session"
    : "essra_session";
  return Object.freeze(config);
}
