import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { digest, newToken, safeEqual } from "../security.js";
import { transaction } from "../db.js";
import { parse, ok, fail } from "../http.js";
import { createAdminEmailLogin } from "../adminEmailLogin.js";
import { createSignupMailer } from "../mail.js";
import { isAllowedAdminEmail } from "../adminAccess.js";
import { sessionCookieName, sessionCookieOptions } from '../sessionCookies.js';

const publicAdmin = (row) => ({ id: row.id, name: row.name, email: row.email });

export function adminMiddleware(pool, config) {
  return async (req, res, next) => {
    const token = req.cookies[sessionCookieName(config, req, true)];
    if (!token || !/^[a-f0-9]{64}$/.test(token))
      fail(401, "ADMIN_UNAUTHENTICATED", "Please sign in to the admin panel.");
    const [rows] = await pool.execute(
      `SELECT a.id,a.name,a.email,s.csrf_token FROM admin_sessions s JOIN admin a ON a.id=s.admin_id
       WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP() AND a.active=TRUE`,
      [digest(token)],
    );
    if (!rows.length || !isAllowedAdminEmail(rows[0].email))
      fail(
        401,
        "ADMIN_UNAUTHENTICATED",
        "Your admin session has expired. Please sign in again.",
      );
    req.admin = rows[0];
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !safeEqual(req.get("X-CSRF-Token"), req.admin.csrf_token)
    )
      fail(403, "CSRF_INVALID", "A valid admin CSRF token is required.");
    next();
  };
}

export function adminAuthRouter(
  pool,
  config,
  authenticate,
  { verifyGoogle, mailer = createSignupMailer(config) } = {},
) {
  const router = Router();
  const cookie = req => sessionCookieOptions(config, req);
  const emailLogin = createAdminEmailLogin(pool, config, mailer);
  const emailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  router.post("/email/request", emailLimiter, async (req, res) => {
    const { email } = parse(
      z
        .object({
          email: z
            .string()
            .trim()
            .email()
            .max(254)
            .transform((value) => value.toLowerCase()),
        })
        .strict(),
      req.body,
    );
    return ok(res, await emailLogin.request(email), 202);
  });
  router.post("/email/verify", emailLimiter, async (req, res) => {
    const { challengeId, otp } = parse(
      z
        .object({
          challengeId: z.string().uuid(),
          otp: z.string().regex(/^\d{6}$/),
        })
        .strict(),
      req.body,
    );
    const result = await emailLogin.verify(
      challengeId,
      otp,
      req.cookies[sessionCookieName(config, req, true)],
    );
    res.cookie(sessionCookieName(config, req, true), result.token, {
      ...cookie(req),
      expires: result.expires,
    });
    return ok(res, { admin: result.admin, csrfToken: result.csrfToken });
  });
  const verify =
    verifyGoogle ||
    (async (credential) => {
      const { OAuth2Client } = await import("google-auth-library");
      const ticket = await new OAuth2Client(
        config.ADMIN_GOOGLE_CLIENT_ID,
      ).verifyIdToken({
        idToken: credential,
        audience: config.ADMIN_GOOGLE_CLIENT_ID,
      });
      return ticket.getPayload();
    });
  router.get("/config", (req, res) =>
    ok(res, { googleClientId: config.ADMIN_GOOGLE_CLIENT_ID || null }),
  );
  router.get("/me", authenticate, (req, res) =>
    ok(res, { admin: publicAdmin(req.admin), csrfToken: req.admin.csrf_token }),
  );
  router.post(
    "/google",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 20,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
    async (req, res) => {
      if (!config.ADMIN_GOOGLE_CLIENT_ID)
        fail(
          503,
          "GOOGLE_NOT_CONFIGURED",
          "Admin Google sign-in is awaiting configuration.",
        );
      const { credential } = parse(
        z.object({ credential: z.string().min(1).max(12000) }).strict(),
        req.body,
      );
      let payload;
      try {
        payload = await verify(credential);
      } catch {
        fail(
          401,
          "INVALID_GOOGLE_CREDENTIAL",
          "Google sign-in could not be verified.",
        );
      }
      if (
        payload?.email_verified !== true ||
        !payload.email ||
        !payload.sub ||
        (!payload.email.toLowerCase().endsWith("@gmail.com") && !payload.hd)
      )
        fail(
          401,
          "INVALID_GOOGLE_CREDENTIAL",
          "Use a verified Gmail or Google Workspace account.",
        );
      if (!isAllowedAdminEmail(payload.email))
        fail(403, "ADMIN_NOT_AUTHORIZED", "This Google account is not authorized for admin access.");
      const token = newToken(),
        csrfToken = newToken(),
        expires = new Date(Date.now() + config.SESSION_DAYS * 86400000);
      const admin = await transaction(pool, async (connection) => {
        const [rows] = await connection.execute(
          "SELECT id,name,email,google_sub,active FROM admin WHERE email=? FOR UPDATE",
          [payload.email.toLowerCase()],
        );
        const account = rows[0];
        if (
          !account?.active ||
          (account.google_sub && account.google_sub !== payload.sub)
        )
          fail(
            403,
            "ADMIN_NOT_PROVISIONED",
            "This Google account is not authorized for admin access.",
          );
        await connection.execute(
          "UPDATE admin SET google_sub=?,last_login_at=UTC_TIMESTAMP() WHERE id=?",
          [payload.sub, account.id],
        );
        if (req.cookies[sessionCookieName(config, req, true)])
          await connection.execute(
            "DELETE FROM admin_sessions WHERE token_hash=?",
            [digest(req.cookies[sessionCookieName(config, req, true)])],
          );
        await connection.execute(
          "DELETE FROM admin_sessions WHERE admin_id=? AND expires_at<=UTC_TIMESTAMP()",
          [account.id],
        );
        const [sessions] = await connection.execute(
          "SELECT token_hash FROM admin_sessions WHERE admin_id=? ORDER BY created_at DESC,token_hash",
          [account.id],
        );
        for (const session of sessions.slice(9))
          await connection.execute(
            "DELETE FROM admin_sessions WHERE token_hash=?",
            [session.token_hash],
          );
        await connection.execute(
          "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,?)",
          [digest(token), account.id, csrfToken, expires],
        );
        return publicAdmin(account);
      });
      res.cookie(sessionCookieName(config, req, true), token, { ...cookie(req), expires });
      return ok(res, { admin, csrfToken });
    },
  );
  router.post("/logout", authenticate, async (req, res) => {
    await pool.execute("DELETE FROM admin_sessions WHERE token_hash=?", [
      digest(req.cookies[sessionCookieName(config, req, true)]),
    ]);
    res.clearCookie(sessionCookieName(config, req, true), cookie(req));
    res.status(204).end();
  });
  return router;
}
