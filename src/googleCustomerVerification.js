import { randomInt, randomUUID } from "node:crypto";
import { transaction } from "./db.js";
import { fail } from "./http.js";
import { safeEqual } from "./security.js";
import { otpDigest } from "./signupVerification.js";
import { normalizeMobile } from "./customerValidation.js";
import { pendingAdminCustomer } from "./googleIdentity.js";

const challenge = (row) => ({
  verificationRequired: true,
  purpose: "google-link",
  challengeId: row.id,
  email: row.email,
  expiresAt: new Date(row.expires_at).toISOString(),
  resendAfterSeconds: Math.max(
    0,
    Math.ceil(
      (new Date(row.last_sent_at).getTime() + 60000 - Date.now()) / 1000,
    ),
  ),
});
const rejection = (status, code, message) => ({ status, code, message });
const code = () => String(randomInt(0, 1000000)).padStart(6, "0");

export function createGoogleCustomerVerification(pool, config, mailer) {
  function ready() {
    if (!mailer.configured || !config.OTP_SECRET)
      fail(
        503,
        "EMAIL_NOT_CONFIGURED",
        "Account verification email is temporarily unavailable.",
      );
  }
  async function deliver(row, otp) {
    try {
      await mailer.sendSignupCode(row.email, otp, { purpose: "google-link", expiresAt: new Date(row.expires_at).toISOString() });
      await pool.execute(
        "UPDATE google_customer_verifications SET mail_status='accepted' WHERE id=? AND otp_hash=?",
        [row.id, row.otp_hash],
      );
    } catch (error) {
      await pool.execute(
        "UPDATE google_customer_verifications SET mail_status='failed' WHERE id=? AND otp_hash=?",
        [row.id, row.otp_hash],
      );
      throw error;
    }
  }
  async function lockedUser(connection, id) {
    const [rows] = await connection.execute(
      "SELECT * FROM users WHERE id=? FOR UPDATE",
      [id],
    );
    return rows[0];
  }
  function eligible(user, email) {
    if (!user?.active)
      fail(401, "INVALID_CREDENTIALS", "Account access is unavailable.");
    if (
      !pendingAdminCustomer(user) ||
      user.email?.trim().toLowerCase() !== email.trim().toLowerCase() ||
      !user.phone_e164
    )
      fail(
        409,
        "ACCOUNT_LINK_REQUIRED",
        "Please contact ESSRA to verify your existing customer record.",
      );
  }
  return {
    async start(payload, customerId) {
      ready();
      const otp = code(),
        id = randomUUID(),
        now = new Date();
      const row = await transaction(pool, async (connection) => {
        const user = await lockedUser(connection, customerId);
        eligible(user, payload.email);
        const [previous] = await connection.execute(
          "SELECT * FROM google_customer_verifications WHERE customer_id=? FOR UPDATE",
          [customerId],
        );
        const old = previous[0],
          sameWindow = old && now - new Date(old.send_window_start) < 3600000;
        if (old && now - new Date(old.last_sent_at) < 60000)
          fail(
            429,
            "OTP_COOLDOWN",
            "Please wait 60 seconds before requesting another code.",
          );
        if (sameWindow && old.send_count >= 5)
          fail(
            429,
            "OTP_SEND_LIMIT",
            "Too many verification emails. Please try again in an hour.",
          );
        if (old)
          await connection.execute(
            "DELETE FROM google_customer_verifications WHERE id=?",
            [old.id],
          );
        const row = {
          id,
          email: user.email,
          last_sent_at: now,
          expires_at: new Date(
            Math.floor(
              Math.min(now.getTime() + 600000, payload.exp * 1000) / 1000,
            ) * 1000,
          ),
          otp_hash: otpDigest(config.OTP_SECRET, id, otp),
        };
        await connection.execute(
          "INSERT INTO google_customer_verifications(id,customer_id,google_sub,email,phone_e164,customer_revision,otp_hash,expires_at,last_sent_at,send_window_start,send_count) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
          [
            id,
            user.id,
            payload.sub,
            user.email,
            user.phone_e164,
            user.customer_revision,
            row.otp_hash,
            row.expires_at,
            now,
            sameWindow ? old.send_window_start : now,
            sameWindow ? old.send_count + 1 : 1,
          ],
        );
        return row;
      });
      await deliver(row, otp);
      return challenge(row);
    },
    async resend(id) {
      ready();
      const [lookup] = await pool.execute(
        "SELECT customer_id FROM google_customer_verifications WHERE id=?",
        [id],
      );
      if (!lookup.length)
        fail(410, "OTP_EXPIRED", "Please choose Google sign-in again.");
      let otp = code();
      const row = await transaction(pool, async (connection) => {
        const user = await lockedUser(connection, lookup[0].customer_id);
        const [rows] = await connection.execute(
          "SELECT * FROM google_customer_verifications WHERE id=? FOR UPDATE",
          [id],
        );
        const old = rows[0],
          now = new Date();
        if (!old || new Date(old.expires_at) <= now)
          fail(410, "OTP_EXPIRED", "Please choose Google sign-in again.");
        eligible(user, old.email);
        if (
          Number(user.customer_revision) !== Number(old.customer_revision) ||
          user.phone_e164 !== old.phone_e164
        )
          fail(
            409,
            "LINK_CHANGED",
            "Your customer record changed. Please choose Google sign-in again.",
          );
        if (old.attempts >= 5)
          fail(
            429,
            "OTP_ATTEMPTS",
            "Too many incorrect attempts. Please try again later.",
          );
        if (now - new Date(old.last_sent_at) < 60000)
          fail(
            429,
            "OTP_COOLDOWN",
            "Please wait 60 seconds before requesting another code.",
          );
        if (old.send_count >= 5)
          fail(
            429,
            "OTP_SEND_LIMIT",
            "Too many verification emails. Please try again in an hour.",
          );
        while (safeEqual(old.otp_hash, otpDigest(config.OTP_SECRET, id, otp)))
          otp = code();
        const row = {
          ...old,
          last_sent_at: now,
          otp_hash: otpDigest(config.OTP_SECRET, id, otp),
        };
        // Do not extend the Google credential/challenge lifetime or reset attempts.
        await connection.execute(
          "UPDATE google_customer_verifications SET otp_hash=?,last_sent_at=?,send_count=send_count+1,mail_status='pending' WHERE id=?",
          [row.otp_hash, now, id],
        );
        return row;
      });
      await deliver(row, otp);
      return challenge(row);
    },
    async consume(connection, input, user) {
      ready();
      const [lookup] = await connection.execute(
        "SELECT customer_id FROM google_customer_verifications WHERE id=?",
        [input.challengeId],
      );
      if (!lookup.length)
        return rejection(
          410,
          "OTP_EXPIRED",
          "Please choose Google sign-in again.",
        );
      const account = await lockedUser(connection, lookup[0].customer_id);
      const [rows] = await connection.execute(
        "SELECT * FROM google_customer_verifications WHERE id=? FOR UPDATE",
        [input.challengeId],
      );
      const row = rows[0];
      if (
        !row ||
        new Date(row.expires_at) <= new Date() ||
        row.mail_status !== "accepted"
      )
        return rejection(
          410,
          "OTP_EXPIRED",
          "Please choose Google sign-in again.",
        );
      if (!account?.active)
        return rejection(
          401,
          "INVALID_CREDENTIALS",
          "Account access is unavailable.",
        );
      if (
        !pendingAdminCustomer(account) ||
        account.email !== row.email ||
        account.phone_e164 !== row.phone_e164 ||
        Number(account.customer_revision) !== Number(row.customer_revision)
      )
        return rejection(
          409,
          "LINK_CHANGED",
          "Your customer record changed. Please choose Google sign-in again.",
        );
      if (row.attempts >= 5)
        return rejection(
          429,
          "OTP_ATTEMPTS",
          "Too many incorrect attempts. Please try again later.",
        );
      let mobile;
      try {
        mobile = normalizeMobile(input.phone, input.phoneCountry).number;
      } catch {
        /* Counts as a failed ownership attempt. */
      }
      if (
        !safeEqual(
          row.otp_hash,
          otpDigest(config.OTP_SECRET, row.id, input.otp),
        ) ||
        mobile !== row.phone_e164
      ) {
        await connection.execute(
          "UPDATE google_customer_verifications SET attempts=attempts+1 WHERE id=?",
          [row.id],
        );
        return rejection(
          400,
          "LINK_VERIFICATION_INVALID",
          "The code or recorded mobile number did not match.",
        );
      }
      const [assigned] = await connection.execute(
        "SELECT id FROM users WHERE google_sub=? FOR UPDATE",
        [row.google_sub],
      );
      if (assigned.length)
        return rejection(
          409,
          "GOOGLE_IDENTITY_CONFLICT",
          "This Google identity is already linked. Please contact ESSRA.",
        );
      await connection.execute(
        "UPDATE users SET google_sub=?,email_verified_at=COALESCE(email_verified_at,UTC_TIMESTAMP()),updated_by=NULL,customer_revision=customer_revision+1 WHERE id=? AND google_sub IS NULL",
        [row.google_sub, account.id],
      );
      await connection.execute(
        "DELETE FROM google_customer_verifications WHERE id=?",
        [row.id],
      );
      Object.assign(user, {
        id: account.id,
        name: account.name,
        username: account.username,
        email: account.email,
        phone: account.phone,
      });
      return null;
    },
  };
}
