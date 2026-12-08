import { test } from "node:test";
import assert from "node:assert/strict";
import { createAdminEmailLogin } from "../src/adminEmailLogin.js";

test("admin email codes are delivered, hashed, limited, consumed once, and never create customer accounts", async () => {
  const account = {
    id: "approved-admin",
    name: "Admin",
    email: "essrafoods@gmail.com",
    active: 1,
    login_attempts: 0,
  };
  let delivered,
    sessionCount = 0,
    mailFails = false;
  const execute = async (sql, params = []) => {
    assert.doesNotMatch(sql, /\busers\b|\bFROM sessions\b|\bINTO sessions\b/);
    if (sql.startsWith("SELECT * FROM admin WHERE email"))
      return [params[0] === account.email ? [{ ...account }] : []];
    if (sql.startsWith("SELECT * FROM admin WHERE login_challenge_id"))
      return [params[0] === account.login_challenge_id ? [{ ...account }] : []];
    if (sql.startsWith("UPDATE admin SET login_challenge_id=?"))
      Object.assign(account, {
        login_challenge_id: params[0],
        login_otp_hash: params[1],
        login_expires_at: params[2],
        login_attempts: 0,
        login_last_sent_at: params[3],
        login_window_start: params[4],
        login_send_count: params[5],
        login_mail_accepted: false,
      });
    if (sql.startsWith("UPDATE admin SET login_mail_accepted=TRUE"))
      account.login_mail_accepted = true;
    if (sql.startsWith("UPDATE admin SET login_otp_hash=NULL"))
      account.login_otp_hash = null;
    if (sql.startsWith("UPDATE admin SET login_attempts="))
      account.login_attempts++;
    if (sql.startsWith("UPDATE admin SET login_challenge_id=NULL"))
      Object.assign(account, {
        login_challenge_id: null,
        login_otp_hash: null,
        login_mail_accepted: false,
      });
    if (sql.startsWith("INSERT INTO admin_sessions")) sessionCount++;
    return [[]];
  };
  const connection = {
    execute,
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release() {},
  };
  const pool = { execute, getConnection: async () => connection };
  const mailer = {
    configured: true,
    sendSignupCode: async (email, code, options) => {
      assert.equal(options.purpose, "admin-login");
      if (mailFails) throw new Error("SMTP unavailable");
      delivered = code;
    },
  };
  const service = createAdminEmailLogin(
    pool,
    { OTP_SECRET: "a-stable-private-secret" },
    mailer,
  );
  const challenge = await service.request(account.email);
  assert.match(delivered, /^\d{6}$/);
  assert.equal(account.login_otp_hash.length, 64);
  assert.ok(!JSON.stringify(challenge).includes(delivered));
  account.email = "other-provisioned@gmail.com";
  await assert.rejects(
    service.verify(challenge.challengeId, delivered),
    (error) => error.code === "OTP_EXPIRED",
  );
  assert.equal(sessionCount, 0);
  account.email = "essrafoods@gmail.com";
  await assert.rejects(
    service.request(account.email),
    (error) => error.code === "OTP_COOLDOWN",
  );
  const wrong = delivered === "000000" ? "111111" : "000000";
  await assert.rejects(
    service.verify(challenge.challengeId, wrong),
    (error) => error.code === "OTP_INVALID",
  );
  assert.equal(account.login_attempts, 1);
  const result = await service.verify(challenge.challengeId, delivered);
  assert.equal(result.admin.id, account.id);
  assert.equal(sessionCount, 1);
  await assert.rejects(
    service.verify(challenge.challengeId, delivered),
    (error) => error.code === "OTP_EXPIRED",
  );
  account.login_last_sent_at = new Date(Date.now() - 61000);
  const second = await service.request(account.email);
  for (let i = 0; i < 5; i++)
    await assert.rejects(
      service.verify(second.challengeId, wrong),
      (error) => error.code === "OTP_INVALID",
    );
  await assert.rejects(
    service.verify(second.challengeId, delivered),
    (error) => error.code === "OTP_LOCKED",
  );
  account.login_last_sent_at = new Date(Date.now() - 61000);
  mailFails = true;
  await assert.rejects(service.request(account.email), /SMTP unavailable/);
  assert.equal(account.login_otp_hash, null);
  const unknown = await service.request("not-admin@example.com");
  await assert.rejects(
    service.verify(unknown.challengeId, "123456"),
    (error) => error.code === "OTP_EXPIRED",
  );
  assert.equal(sessionCount, 1);
});
