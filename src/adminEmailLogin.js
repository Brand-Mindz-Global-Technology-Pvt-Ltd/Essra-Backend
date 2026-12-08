import { createHmac, randomInt, randomUUID } from "node:crypto";
import { transaction } from "./db.js";
import { digest, newToken, safeEqual } from "./security.js";
import { ApiError, fail } from "./http.js";
import { isAllowedAdminEmail } from "./adminAccess.js";

export function createAdminEmailLogin(pool, config, mailer) {
  const hash = (id, otp) =>
    createHmac("sha256", config.OTP_SECRET)
      .update(`admin-login:${id}:${otp}`)
      .digest("hex");
  return {
    async request(email) {
      if (!mailer?.configured || !config.OTP_SECRET)
        fail(
          503,
          "EMAIL_NOT_CONFIGURED",
          "Admin email sign-in is temporarily unavailable.",
        );
      const challengeId = randomUUID(),
        otp = String(randomInt(0, 1000000)).padStart(6, "0"),
        now = new Date(),
        expires = new Date(now.getTime() + 600000);
      const otpHash = hash(challengeId, otp);
      const account = await transaction(pool, async (connection) => {
        const [rows] = await connection.execute(
          "SELECT * FROM admin WHERE email=? AND active=TRUE FOR UPDATE",
          [email],
        );
        const row = rows[0];
        if (!row || !isAllowedAdminEmail(row.email)) return null;
        if (
          row.login_last_sent_at &&
          now - new Date(row.login_last_sent_at) < 60000
        )
          fail(
            429,
            "OTP_COOLDOWN",
            "Please wait 60 seconds before requesting another code.",
          );
        const sameWindow =
          row.login_window_start &&
          now - new Date(row.login_window_start) < 3600000;
        if (sameWindow && row.login_send_count >= 5)
          fail(
            429,
            "OTP_LIMIT",
            "Too many code requests. Please try again later.",
          );
        await connection.execute(
          "UPDATE admin SET login_challenge_id=?,login_otp_hash=?,login_expires_at=?,login_attempts=0,login_last_sent_at=?,login_window_start=?,login_send_count=?,login_mail_accepted=FALSE WHERE id=?",
          [
            challengeId,
            otpHash,
            expires,
            now,
            sameWindow ? row.login_window_start : now,
            sameWindow ? row.login_send_count + 1 : 1,
            row.id,
          ],
        );
        return row;
      });
      if (account) {
        try {
          await mailer.sendSignupCode(email, otp, { purpose: "admin-login" });
          await pool.execute(
            "UPDATE admin SET login_mail_accepted=TRUE WHERE id=? AND login_challenge_id=? AND login_otp_hash=?",
            [account.id, challengeId, otpHash],
          );
        } catch (error) {
          await pool.execute(
            "UPDATE admin SET login_otp_hash=NULL,login_mail_accepted=FALSE WHERE id=? AND login_challenge_id=?",
            [account.id, challengeId],
          );
          throw error;
        }
      }
      // Do not reveal whether a submitted email belongs to an administrator.
      return {
        challengeId,
        email,
        expiresAt: expires.toISOString(),
        resendAfterSeconds: 60,
      };
    },
    async verify(challengeId, otp, previousToken) {
      const result = await transaction(pool, async (connection) => {
        const [rows] = await connection.execute(
          "SELECT * FROM admin WHERE login_challenge_id=? AND active=TRUE FOR UPDATE",
          [challengeId],
        );
        const row = rows[0];
        if (
          !row ||
          !isAllowedAdminEmail(row.email) ||
          !row.login_otp_hash ||
          !row.login_mail_accepted ||
          new Date(row.login_expires_at) <= new Date()
        )
          return {
            error: new ApiError(
              410,
              "OTP_EXPIRED",
              "This sign-in code has expired. Request another code.",
            ),
          };
        if (row.login_attempts >= 5)
          return {
            error: new ApiError(
              429,
              "OTP_LOCKED",
              "Too many incorrect codes. Request another code.",
            ),
          };
        if (!safeEqual(row.login_otp_hash, hash(challengeId, otp))) {
          await connection.execute(
            "UPDATE admin SET login_attempts=login_attempts+1 WHERE id=?",
            [row.id],
          );
          return {
            error: new ApiError(
              422,
              "OTP_INVALID",
              "The verification code is incorrect.",
            ),
          };
        }
        const token = newToken(),
          csrfToken = newToken(),
          expires = new Date(Date.now() + 8 * 3600000);
        await connection.execute(
          "UPDATE admin SET login_challenge_id=NULL,login_otp_hash=NULL,login_expires_at=NULL,login_mail_accepted=FALSE,last_login_at=UTC_TIMESTAMP() WHERE id=?",
          [row.id],
        );
        if (
          typeof previousToken === "string" &&
          /^[a-f0-9]{64}$/.test(previousToken)
        )
          await connection.execute(
            "DELETE FROM admin_sessions WHERE token_hash=?",
            [digest(previousToken)],
          );
        await connection.execute(
          "DELETE FROM admin_sessions WHERE admin_id=? AND expires_at<=UTC_TIMESTAMP()",
          [row.id],
        );
        const [sessions] = await connection.execute(
          "SELECT token_hash FROM admin_sessions WHERE admin_id=? ORDER BY created_at DESC,token_hash",
          [row.id],
        );
        for (const session of sessions.slice(9))
          await connection.execute(
            "DELETE FROM admin_sessions WHERE token_hash=?",
            [session.token_hash],
          );
        await connection.execute(
          "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,?)",
          [digest(token), row.id, csrfToken, expires],
        );
        return {
          admin: { id: row.id, name: row.name, email: row.email },
          token,
          csrfToken,
          expires,
        };
      });
      if (result.error) throw result.error;
      return result;
    },
  };
}
