import { randomUUID, randomInt } from "node:crypto";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { transaction } from "../db.js";
import { lockCheckoutSession } from "../customerSession.js";
import { normalizedOrFail } from "../customerValidation.js";
import { verifiedGoogleIdentity } from "../googleIdentity.js";
import { verifyPassword, safeEqual } from "../security.js";
import { otpDigest } from "../signupVerification.js";
import { parse, ok, fail } from "../http.js";

// No fallback SMS transport: production must explicitly supply a reviewed provider.
export const unavailableSms = Object.freeze({ configured: false });
export function mobileChangeRouter(
  pool,
  config,
  sms = unavailableSms,
  verifyGoogleToken,
) {
  const router = Router();
  router.get("/capabilities", (_req, res) =>
    ok(res, { available: Boolean(sms.configured && config.OTP_SECRET) }),
  );
  router.use(
    rateLimit({
      windowMs: 900000,
      limit: 20,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      handler: (req, res) =>
        res
          .status(429)
          .json({
            error: {
              code: "RATE_LIMITED",
              message:
                "Too many verification requests. Please try again later.",
              requestId: req.id,
            },
          }),
    }),
  );
  const ready = () => {
    if (!sms.configured || !config.OTP_SECRET)
      fail(
        503,
        "SMS_NOT_CONFIGURED",
        "Mobile verification is temporarily unavailable. Your current number has not changed.",
      );
  };
  const view = (row) => ({
    challengeId: row.id,
    expiresAt: new Date(row.expires_at).toISOString(),
    resendAfterSeconds: 60,
  });
  async function deliver(row, otp) {
    try {
      await sms.sendCode({
        to: row.new_phone,
        code: otp,
        expiresAt: new Date(row.expires_at).toISOString(),
        idempotencyKey: row.id + ":" + row.send_count,
      });
      await pool.execute(
        "UPDATE mobile_change_challenges SET delivered=TRUE WHERE id=? AND otp_hash=? AND consumed=FALSE",
        [row.id, row.otp_hash],
      );
    } catch {
      await pool.execute(
        "UPDATE mobile_change_challenges SET delivered=FALSE WHERE id=? AND otp_hash=?",
        [row.id, row.otp_hash],
      );
      fail(
        503,
        "SMS_DELIVERY_FAILED",
        "The code could not be sent. Your number has not changed.",
      );
    }
  }
  router.post("/start", async (req, res) => {
    ready();
    await pool.execute(
      "DELETE FROM mobile_change_challenges WHERE expires_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR) LIMIT 100",
    );
    const input = parse(
      z
        .object({
          phone: z.string().min(1).max(30),
          phoneCountry: z.string().max(100).optional(),
          password: z.string().max(128).optional(),
          credential: z.string().max(10000).optional(),
        })
        .strict(),
      req.body,
    );
    const phone = normalizedOrFail(input.phone, input.phoneCountry);
    const [users] = await pool.execute(
      "SELECT password_hash,google_sub FROM users WHERE id=?",
      [req.user.id],
    );
    const user = users[0];
    let identity = null;
    if (input.credential)
      identity = await verifiedGoogleIdentity(
        input.credential,
        config,
        verifyGoogleToken,
      );
    if (
      !(
        user?.password_hash &&
        input.password &&
        (await verifyPassword(input.password, user.password_hash))
      ) &&
      !(
        user?.google_sub &&
        identity?.sub === user.google_sub &&
        Date.now() / 1000 - identity.iat <= 300
      )
    )
      fail(
        401,
        "REAUTH_REQUIRED",
        "Confirm your current password or sign in with Google again.",
      );
    const otp = String(randomInt(0, 1000000)).padStart(6, "0"),
      now = new Date(),
      id = randomUUID();
    let row;
    await transaction(pool, async (c) => {
      await lockCheckoutSession(c, req.user, req.get("X-CSRF-Token"));
      const [[current]] = await c.execute(
        "SELECT phone,password_hash,google_sub FROM users WHERE id=?",
        [req.user.id],
      );
      if (
        current.password_hash !== user.password_hash ||
        current.google_sub !== user.google_sub
      )
        fail(
          409,
          "REAUTH_REQUIRED",
          "Your identity changed. Confirm it again.",
        );
      if (current.phone === phone.number)
        fail(422, "UNCHANGED_MOBILE", "Enter a different mobile number.");
      const [duplicate] = await c.execute(
        "SELECT id FROM users WHERE phone_e164=? AND id<>?",
        [phone.number, req.user.id],
      );
      if (duplicate.length)
        fail(409, "MOBILE_UNAVAILABLE", "This mobile number cannot be used.");
      const [oldRows] = await c.execute(
        "SELECT * FROM mobile_change_challenges WHERE user_id=? FOR UPDATE",
        [req.user.id],
      );
      const old = oldRows[0],
        same = old && now - new Date(old.send_window_start) < 3600000;
      if (old && now - new Date(old.last_sent_at) < 60000)
        fail(
          429,
          "OTP_COOLDOWN",
          "Wait 60 seconds before requesting another code.",
        );
      if (same && old.send_count >= 5)
        fail(429, "OTP_SEND_LIMIT", "Too many requests. Try again in an hour.");
      await c.execute("DELETE FROM mobile_change_challenges WHERE user_id=?", [
        req.user.id,
      ]);
      row = {
        id,
        user_id: req.user.id,
        new_phone: phone.number,
        expires_at: new Date(now.getTime() + 600000),
        otp_hash: otpDigest(config.OTP_SECRET, id, otp),
        send_count: same ? old.send_count + 1 : 1,
      };
      await c.execute(
        "INSERT INTO mobile_change_challenges(id,user_id,session_hash,old_phone,new_phone,phone_country,otp_hash,expires_at,last_sent_at,send_window_start,send_count) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        [
          id,
          req.user.id,
          req.user.token_hash,
          current.phone,
          phone.number,
          phone.country,
          row.otp_hash,
          row.expires_at,
          now,
          same ? old.send_window_start : now,
          row.send_count,
        ],
      );
    });
    await deliver(row, otp);
    return ok(res, view(row), 202);
  });
  router.post("/resend", async (req, res) => {
    ready();
    const { challengeId } = parse(
      z.object({ challengeId: z.string().uuid() }).strict(),
      req.body,
    );
    let row;
    let otp = String(randomInt(0, 1000000)).padStart(6, "0");
    await transaction(pool, async (c) => {
      await lockCheckoutSession(c, req.user, req.get("X-CSRF-Token"));
      const [rows] = await c.execute(
        "SELECT * FROM mobile_change_challenges WHERE id=? AND user_id=? FOR UPDATE",
        [challengeId, req.user.id],
      );
      row = rows[0];
      if (
        !row ||
        row.consumed ||
        row.session_hash !== req.user.token_hash ||
        new Date(row.expires_at) <= new Date()
      )
        fail(410, "OTP_EXPIRED", "Restart mobile verification.");
      if (row.attempts >= 5 || row.send_count >= 5)
        fail(429, "OTP_LIMIT", "Restart verification later.");
      if (Date.now() - new Date(row.last_sent_at) < 60000)
        fail(429, "OTP_COOLDOWN", "Wait 60 seconds before resending.");
      while (safeEqual(row.otp_hash, otpDigest(config.OTP_SECRET, row.id, otp)))
        otp = String(randomInt(0, 1000000)).padStart(6, "0");
      row.otp_hash = otpDigest(config.OTP_SECRET, row.id, otp);
      row.send_count++;
      await c.execute(
        "UPDATE mobile_change_challenges SET otp_hash=?,send_count=?,last_sent_at=UTC_TIMESTAMP(),delivered=FALSE WHERE id=?",
        [row.otp_hash, row.send_count, row.id],
      );
    });
    await deliver(row, otp);
    return ok(res, view(row), 202);
  });
  router.post("/verify", async (req, res) => {
    ready();
    const input = parse(
      z
        .object({
          challengeId: z.string().uuid(),
          otp: z.string().regex(/^\d{6}$/),
        })
        .strict(),
      req.body,
    );
    const rejection = await transaction(pool, async (c) => {
      await lockCheckoutSession(c, req.user, req.get("X-CSRF-Token"));
      const [rows] = await c.execute(
        "SELECT * FROM mobile_change_challenges WHERE id=? AND user_id=? FOR UPDATE",
        [input.challengeId, req.user.id],
      );
      const row = rows[0];
      if (
        !row ||
        row.consumed ||
        !row.delivered ||
        row.session_hash !== req.user.token_hash ||
        new Date(row.expires_at) <= new Date()
      )
        return [410, "OTP_EXPIRED", "Restart mobile verification."];
      if (row.attempts >= 5)
        return [429, "OTP_ATTEMPTS", "Too many incorrect codes."];
      if (
        !safeEqual(
          row.otp_hash,
          otpDigest(config.OTP_SECRET, row.id, input.otp),
        )
      ) {
        await c.execute(
          "UPDATE mobile_change_challenges SET attempts=attempts+1 WHERE id=?",
          [row.id],
        );
        return [400, "OTP_INVALID", "The verification code is incorrect."];
      }
      const [[user]] = await c.execute("SELECT phone FROM users WHERE id=?", [
        req.user.id,
      ]);
      if (user.phone !== row.old_phone)
        return [
          409,
          "PROFILE_CHANGED",
          "Your account changed. Restart verification.",
        ];
      await c.execute(
        "UPDATE users SET phone=?,phone_e164=?,phone_country=?,updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?",
        [row.new_phone, row.new_phone, row.phone_country, req.user.id],
      );
      await c.execute(
        "UPDATE mobile_change_challenges SET consumed=TRUE WHERE id=?",
        [row.id],
      );
      await c.execute(
        "DELETE FROM sessions WHERE user_id=? AND token_hash<>?",
        [req.user.id, req.user.token_hash],
      );
      return null;
    });
    if (rejection) fail(...rejection);
    return ok(res, { saved: true });
  });
  return router;
}
