import { customerRegistrationFor } from '../customerRegistration.js';
import { lockActiveCustomer } from '../customerSession.js';
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  digest,
  newToken,
  safeEqual,
  verifyPassword,
} from "../security.js";
import { parse, text, ok, fail } from "../http.js";
import { transaction } from "../db.js";
import { createSignupVerification } from "../signupVerification.js";
import { sessionCookieName, sessionCookieOptions } from '../sessionCookies.js';

const email = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const password = z.string().min(12).max(128);
const phone = z
  .string()
  .trim()
  .max(30)
  .refine(
    (value) =>
      /^\+?[\d ().-]+$/.test(value) &&
      value.replace(/\D/g, "").length >= 7 &&
      value.replace(/\D/g, "").length <= 15,
    "Enter a valid phone number.",
  );
const publicUser = (user) => ({
  id: user.id,
  name: user.name,
  username: user.username,
  email: user.email,
  phone: user.phone,
});

export function authMiddleware(pool, config) {
  return async (req, res, next) => {
    const token = req.cookies[sessionCookieName(config, req)];
    if (!token || !/^[a-f0-9]{64}$/.test(token))
      fail(401, "UNAUTHENTICATED", "Please log in.");
    const [rows] = await pool.execute(
      `SELECT u.id,u.name,u.username,u.email,u.phone,u.active,s.csrf_token,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP() AND u.active=TRUE`,
      [digest(token)],
    );
    if (!rows.length)
      fail(
        401,
        "UNAUTHENTICATED",
        "Your session has expired. Please log in again.",
      );
    req.user = rows[0];
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !safeEqual(req.get("X-CSRF-Token"), req.user.csrf_token)
    ) {
      fail(403, "CSRF_INVALID", "A valid CSRF token is required.");
    }
    next();
  };
}
export function authRouter(pool, config, authenticate, mailer, { verifyGoogleToken } = {}) {
  const verification = createSignupVerification(pool,config,mailer);
  const router = Router();
  router.get('/config', (_req, res) => {
    ok(res, { googleClientId: config.GOOGLE_CLIENT_ID || null });
  });
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) =>
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many attempts. Please try again later.",
          requestId: req.id,
        },
      }),
  });
  const cookie = req => sessionCookieOptions(config, req);

  async function createSession(req, res, user, status = 200, createUser) {
    const token = newToken(),
      csrfToken = newToken();
    const expires = new Date(Date.now() + config.SESSION_DAYS * 86400000);
    const rejection = await transaction(pool, async (connection) => {
      // Signup and its first session must succeed or roll back together.
      if (createUser) { const error = await createUser(connection); if(error) return error; }
      // The same lock serializes admin deactivation and every authentication path.
      await lockActiveCustomer(connection, user.id);
      if (req.cookies[sessionCookieName(config, req)])
        await connection.execute("DELETE FROM sessions WHERE token_hash=?", [
          digest(req.cookies[sessionCookieName(config, req)]),
        ]);
      await connection.execute(
        "DELETE FROM sessions WHERE user_id=? AND expires_at<=UTC_TIMESTAMP()",
        [user.id],
      );
      const [existing] = await connection.execute(
        "SELECT token_hash FROM sessions WHERE user_id=? ORDER BY created_at DESC",
        [user.id],
      );
      for (const session of existing.slice(9))
        await connection.execute("DELETE FROM sessions WHERE token_hash=?", [
          session.token_hash,
        ]);
      await connection.execute(
        "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,?)",
        [digest(token), user.id, csrfToken, expires],
      );
    });
    if(rejection) fail(rejection.status,rejection.code,rejection.message);
    res.cookie(sessionCookieName(config, req), token, { ...cookie(req), expires });
    return ok(
      res,
      { user: publicUser(user), csrfToken, expiresAt: expires.toISOString() },
      status,
    );
  }

  router.post("/signup", limiter, async (req, res) => {
    const input = parse(
      z
        .object({
          name: text(100),
          phone,
          phoneCountry: z.string().max(100).optional(),
          email,
          password,
          confirmPassword: z.string().max(128),
          username: z
            .string()
            .trim()
            .toLowerCase()
            .regex(/^[a-z0-9_.-]{3,40}$/)
            .optional(),
        })
        .strict()
        .refine((value) => value.password === value.confirmPassword, {
          path: ["confirmPassword"],
          message: "Passwords do not match.",
        }),
      req.body,
    );
    return ok(res,await verification.start(input),202);
  });
  router.post("/signup/verify",limiter,async(req,res)=>{
    const input=parse(z.object({challengeId:z.string().uuid(),otp:z.string().regex(/^[0-9]{6}$/)}).strict(),req.body);
    const user={id:randomUUID()};
    return createSession(req,res,user,201,connection=>verification.consume(connection,input,user));
  });
  router.post("/signup/resend",limiter,async(req,res)=>{
    const {challengeId}=parse(z.object({challengeId:z.string().uuid()}).strict(),req.body);
    return ok(res,await verification.resend(challengeId),202);
  });

  router.post("/login", limiter, async (req, res) => {
    const input = parse(
      z
        .object({ username: text(254), password: z.string().min(1).max(128) })
        .strict(),
      req.body,
    );
    const [users] = await pool.execute(
      "SELECT * FROM users WHERE email=? OR username=? LIMIT 1",
      [input.username.toLowerCase(), input.username.toLowerCase()],
    );
    const user = users[0];
    const valid = await verifyPassword(input.password, user?.password_hash);
    if (!user?.active || !valid)
      fail(401, "INVALID_CREDENTIALS", "Username or password is incorrect.");
    return createSession(req, res, user);
  });

  router.post("/google", limiter, async (req, res) => {
    if (!config.GOOGLE_CLIENT_ID)
      fail(
        503,
        "GOOGLE_NOT_CONFIGURED",
        "Google sign-in is not available yet.",
      );
    const { credential } = parse(
      z.object({ credential: text(12000) }).strict(),
      req.body,
    );
    let payload;
    try {
      if (verifyGoogleToken) payload = await verifyGoogleToken(credential);
      else {
      const { OAuth2Client } = await import("google-auth-library");
      const ticket = await new OAuth2Client(
        config.GOOGLE_CLIENT_ID,
      ).verifyIdToken({
        idToken: credential,
        audience: config.GOOGLE_CLIENT_ID,
      });
      payload = ticket.getPayload();
      }
    } catch {
      fail(
        401,
        "INVALID_GOOGLE_CREDENTIAL",
        "Google sign-in could not be verified.",
      );
    }
    if (payload?.email_verified !== true || !payload.email || !payload.sub)
      fail(
        401,
        "INVALID_GOOGLE_CREDENTIAL",
        "A verified Google email is required.",
      );
    const user = await transaction(pool, async (connection) => {
      const [linked] = await connection.execute(
        "SELECT * FROM users WHERE google_sub=? FOR UPDATE",
        [payload.sub],
      );
      if (linked.length) return linked[0];
      const [existing] = await connection.execute(
        "SELECT * FROM users WHERE email=? FOR UPDATE",
        [payload.email.toLowerCase()],
      );
      if (existing.length) {
        const account = existing[0];
        if (!account.active)
          fail(401, "INVALID_CREDENTIALS", "Account access is unavailable.");
        // Only Google-authoritative Gmail ownership can link an already verified
        // local account. A third-party email claim alone is not sufficient.
        if (!account.email_verified_at || account.google_sub || !payload.email.toLowerCase().endsWith('@gmail.com'))
          fail(
          409,
          "ACCOUNT_LINK_REQUIRED",
          "Please use your existing username and password.",
        );
        await connection.execute("UPDATE users SET google_sub=? WHERE id=? AND google_sub IS NULL", [payload.sub, account.id]);
        return { ...account, google_sub: payload.sub };
      }
      const created = {
        id: randomUUID(),
        name: (payload.name || payload.email.split("@")[0]).slice(0, 100),
        username: `essra_${newToken().slice(0, 12)}`,
        email: payload.email.toLowerCase(),
        phone: null,

        active: true,
      };
      await connection.execute(
        "INSERT INTO users(id,name,username,email,google_sub,email_verified_at,registration_source) VALUES(?,?,?,?,?,UTC_TIMESTAMP(),?)",
        [
          created.id,
          created.name,
          created.username,
          created.email,
          payload.sub,
          customerRegistrationFor('website').registrationSource,
        ],
      );
      return created;
    });
    if (!user.active)
      fail(401, "INVALID_CREDENTIALS", "Account access is unavailable.");
    return createSession(req, res, user);
  });

  router.get("/me", authenticate, (req, res) =>
    ok(res, { user: publicUser(req.user), csrfToken: req.user.csrf_token }),
  );
  router.post("/logout", authenticate, async (req, res) => {
    await pool.execute("DELETE FROM sessions WHERE token_hash=?", [
      req.user.token_hash,
    ]);
    res.clearCookie(sessionCookieName(config, req), cookie(req));
    return res.status(204).end();
  });
  return router;
}
