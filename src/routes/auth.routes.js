import { verifiedGoogleIdentity, pendingAdminCustomer, googleOwnsEmail } from '../googleIdentity.js';
import { createGoogleCustomerVerification } from '../googleCustomerVerification.js';
import { normalizedOrFail } from '../customerValidation.js';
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

export function authMiddleware(pool, config, { optional = false } = {}) {
  return async (req, res, next) => {
    const token = req.cookies[sessionCookieName(config, req)];
    if (!token || !/^[a-f0-9]{64}$/.test(token)) {
      if (optional) return next();
      fail(401, "UNAUTHENTICATED", "Please log in.");
    }
    const [rows] = await pool.execute(
      `SELECT u.id,u.name,u.username,u.email,u.phone,u.active,s.csrf_token,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP() AND u.active=TRUE`,
      [digest(token)],
    );
    if (!rows.length && optional) return next();
    if (!rows.length)
      fail(
        401,
        "UNAUTHENTICATED",
        "Your session has expired. Please log in again.",
      );
    req.user = rows[0];
    if (!optional && (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !safeEqual(req.get("X-CSRF-Token"), req.user.csrf_token)
    )) {
      fail(403, "CSRF_INVALID", "A valid CSRF token is required.");
    }
    next();
  };
}
export function authRouter(pool, config, authenticate, mailer, { verifyGoogleToken } = {}) {
  const verification = createSignupVerification(pool,config,mailer);
  const googleVerification = createGoogleCustomerVerification(pool,config,mailer);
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
          consentAccepted:z.literal(true),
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
    const { credential, phone:registrationPhone, name:registrationName, consentAccepted } = parse(z.object({ credential: text(12000), phone:z.string().max(30).optional(),name:text(100).optional(),consentAccepted:z.boolean().optional() }).strict(),req.body);
    const payload = await verifiedGoogleIdentity(credential,config,verifyGoogleToken);
    const resolveUser = () => transaction(pool, async (connection) => {
      const [linked] = await connection.execute(
        "SELECT * FROM users WHERE google_sub=? FOR UPDATE",
        [payload.sub],
      );
      if (linked.length) {
        // A subject is stable, but never merge a conflicting email/customer pair.
        if (linked[0].email?.toLowerCase() !== payload.email) {
          const [conflicts] = await connection.execute('SELECT id FROM users WHERE email=? AND id<>? FOR UPDATE',[payload.email,linked[0].id]);
          if (conflicts.length) fail(409,'GOOGLE_IDENTITY_CONFLICT','This Google identity conflicts with an existing customer. Please contact ESSRA.');
        }
        return linked[0];
      }
      const [existing] = await connection.execute(
        "SELECT * FROM users WHERE email=? FOR UPDATE",
        [payload.email.toLowerCase()],
      );
      if (existing.length) {
        const account = existing[0];
        if (!account.active)
          fail(401, "INVALID_CREDENTIALS", "Account access is unavailable.");
        if (pendingAdminCustomer(account)) {
          if (googleOwnsEmail(payload)) return { directLinkCustomerId: account.id };
          return { verificationCustomerId: account.id };
        }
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
      if(consentAccepted!==true||!registrationPhone)fail(422,'GOOGLE_REGISTRATION_REQUIRED','Enter your mobile number and accept the Terms and Privacy Policy to create your account.');
      const mobile=normalizedOrFail(registrationPhone);
      const fullName=parse(text(100),registrationName||payload.name);
      const created = {
        id: randomUUID(),
        name: fullName,
        username: `essra_${newToken().slice(0, 12)}`,
        email: payload.email.toLowerCase(),
        phone: mobile.number,

        active: true,
      };
      await connection.execute(
        "INSERT INTO users(id,name,username,email,google_sub,email_verified_at,registration_source,customer_type,phone,phone_e164,phone_country) VALUES(?,?,?,?,?,UTC_TIMESTAMP(),?,?,?,?,?)",
        [
          created.id,
          created.name,
          created.username,
          created.email,
          payload.sub,
          customerRegistrationFor('website').registrationSource, customerRegistrationFor('website').customerType, mobile.number,mobile.number,mobile.country,
        ],
      );
      await connection.execute("INSERT INTO customer_consents(id,user_id,policy_version,accepted_at,method) VALUES(?,?,?,UTC_TIMESTAMP(),'Google')",[randomUUID(),created.id,'terms-privacy-2026-12']);
      return created;
    });
    let user;
    try { user = await resolveUser(); }
    catch(error) {
      // Concurrent registration may have committed this same subject/email.
      // Reread through the normal conflict policy; never merge on the error.
      if(error.code !== 'ER_DUP_ENTRY')throw error;
      user = await resolveUser();
    }
    if (user.directLinkCustomerId) {
      const customerId = user.directLinkCustomerId;
      try {
        return await createSession(req, res, user, 200, async connection => {
          const [rows] = await connection.execute('SELECT * FROM users WHERE id=? FOR UPDATE', [customerId]);
          const account = rows[0];
          if (!account?.active) fail(401, 'INVALID_CREDENTIALS', 'Account access is unavailable.');
          if (account.email?.toLowerCase() !== payload.email ||
              (account.google_sub && account.google_sub !== payload.sub) ||
              (!account.google_sub && !pendingAdminCustomer(account)))
            fail(409, 'GOOGLE_IDENTITY_CONFLICT', 'This Google identity conflicts with an existing customer. Please contact ESSRA.');
          // Link and session commit together; a session failure rolls back the identity update.
          await connection.execute('UPDATE users SET google_sub=?,email_verified_at=COALESCE(email_verified_at,UTC_TIMESTAMP()) WHERE id=?', [payload.sub, customerId]);
          await connection.execute('DELETE FROM google_customer_verifications WHERE customer_id=?', [customerId]);
          Object.assign(user, account, { google_sub: payload.sub });
        });
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') fail(409, 'GOOGLE_IDENTITY_CONFLICT', 'This Google identity is already linked. Please contact ESSRA.');
        throw error;
      }
    }
    if (user.verificationCustomerId)
      return ok(res,await googleVerification.start(payload,user.verificationCustomerId),202);
    if (!user.active)
      fail(401, "INVALID_CREDENTIALS", "Account access is unavailable.");
    return createSession(req, res, user);
  });

  router.post('/google/link/verify',limiter,async(req,res)=>{
    const input=parse(z.object({challengeId:z.string().uuid(),otp:z.string().regex(/^[0-9]{6}$/),phone:z.string().trim().min(1).max(30),phoneCountry:z.string().max(100).optional()}).strict(),req.body);
    const user={};
    try { return await createSession(req,res,user,200,connection=>googleVerification.consume(connection,input,user)); }
    catch(error) {
      if(error.code==='ER_DUP_ENTRY')fail(409,'GOOGLE_IDENTITY_CONFLICT','This Google identity is already linked. Please contact ESSRA.');
      throw error;
    }
  });
  router.post('/google/link/resend',limiter,async(req,res)=>{
    const {challengeId}=parse(z.object({challengeId:z.string().uuid()}).strict(),req.body);
    return ok(res,await googleVerification.resend(challengeId),202);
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
