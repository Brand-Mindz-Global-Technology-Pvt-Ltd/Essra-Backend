import express from "express";
import helmet from "helmet";
import cors from "cors";
import cookieParser from "cookie-parser";
import { rateLimit } from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { ApiError, errorHandler, ok, fail } from "./http.js";
import { authMiddleware, authRouter } from "./routes/auth.routes.js";
import { accountRouter } from "./routes/account.routes.js";
import { adminRouter } from "./routes/admin.routes.js";
import { adminMiddleware, adminAuthRouter } from "./routes/adminAuth.routes.js";
import { createSignupMailer } from "./mail.js";
import { contactRouter } from "./routes/contact.routes.js";
import { productRouter } from './routes/product.routes.js';

export function createApp({ pool, config, logRequests = true, mailer = createSignupMailer(config) }) {
  const app = express();
  app.disable("x-powered-by");
  if (config.TRUST_PROXY_HOPS) app.set("trust proxy", config.TRUST_PROXY_HOPS);
  app.use((req, res, next) => {
    req.id = randomUUID();
    res.set("X-Request-Id", req.id);
    if (logRequests)
      res.on("finish", () =>
        console.log(
          JSON.stringify({
            requestId: req.id,
            method: req.method,
            path: req.path,
            status: res.statusCode,
          }),
        ),
      );
    next();
  });
  app.use(helmet());
  app.use((req, res, next) => {
    const origin = req.get("Origin");
    if (origin && !config.origins.includes(origin))
      return next(
        new ApiError(403, "ORIGIN_DENIED", "This origin is not allowed."),
      );
    next();
  });
  app.use(
    cors({
      origin: (origin, callback) =>
        callback(null, !origin || config.origins.includes(origin)),
      credentials: true,
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "X-CSRF-Token"],
      exposedHeaders: ["X-Request-Id"],
    }),
  );
  app.use('/api/v1/contact', express.json({ limit: '3mb' }));
  app.use("/api/v1/admin/products", express.json({ limit: "4mb" }));
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());
  app.use(
    "/api",
    rateLimit({
      windowMs: 60 * 1000,
      limit: 200,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      handler: (req, res) =>
        res.status(429).json({
          error: {
            code: "RATE_LIMITED",
            message: "Too many requests. Please try again later.",
            requestId: req.id,
          },
        }),
    }),
  );
  app.get("/", (req, res) => {
    res.set("Cache-Control", "no-store");
    return ok(res, { service: "ESSRA API", status: "ok" });
  });
  app.get("/health/live", (req, res) => ok(res, { status: "ok" }));
  app.get("/health/ready", async (req, res) => {
    try {
      await pool.execute("SELECT 1");
      return ok(res, { status: "ready" });
    } catch {
      fail(503, "NOT_READY", "Database is unavailable.");
    }
  });
  // Brief release guard while schema 019 and its matching application are installed.
  app.use((req,res,next)=>{
    const accountWrite=!['GET','HEAD','OPTIONS'].includes(req.method) && /^\/api\/v1\/account(?:\/|$)/.test(req.path) && !(req.method==='POST' && /^\/api\/v1\/account\/orders\/?$/.test(req.path));
    const registration=req.method==='POST' && /^\/api\/v1\/auth\/(signup(?:\/(verify|resend))?|google(?:\/.*)?)$/.test(req.path);
    if(accountWrite || registration) return res.status(503).set('Cache-Control','no-store').json({error:{code:'SECTION2_RELEASE_MAINTENANCE',message:'Account updates are briefly paused. Please try again shortly.'}});
    next();
  });
  const authenticate = authMiddleware(pool, config);
  app.use("/api/v1", (req, res, next) => {
    // Account responses must never be cached by shared proxies.
    res.set("Cache-Control", "no-store");
    if (
      !["GET", "HEAD", "OPTIONS", "DELETE"].includes(req.method) &&
      !req.is("application/json")
    ) {
      return next(
        new ApiError(
          415,
          "JSON_REQUIRED",
          "Use Content-Type: application/json.",
        ),
      );
    }
    next();
  });
  app.use("/api/v1/auth", authRouter(pool, config, authenticate, mailer));
  app.use('/api/v1/catalog/products',productRouter(pool,{publicRead:true}));
  app.use('/api/v1/contact', contactRouter(mailer));
  app.use("/api/v1/account", accountRouter(pool, authenticate));
  const authenticateAdmin = adminMiddleware(pool, config);
  app.use("/api/v1/admin/auth", adminAuthRouter(pool, config, authenticateAdmin, { mailer }));
  app.use("/api/v1/admin", adminRouter(pool, config, authenticateAdmin));

  app.use((req, res, next) =>
    next(new ApiError(404, "NOT_FOUND", "Endpoint not found.")),
  );
  app.use(errorHandler);
  return app;
}
