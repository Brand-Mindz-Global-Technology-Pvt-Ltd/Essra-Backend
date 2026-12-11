import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db.js";
import { createApp } from "../../src/app.js";
import { migrate } from "../../scripts/migrate.js";

const enabled = Boolean(process.env.TEST_DB_NAME);
test(
  "MySQL: signup, password login, session restoration and logout",
  {
    skip:
      !enabled &&
      "Set TEST_DB_NAME to a disposable MySQL database ending in _test.",
  },
  async (t) => {
    if (!/^[a-zA-Z0-9_]+_test$/.test(process.env.TEST_DB_NAME))
      throw new Error("TEST_DB_NAME must end in _test.");
    const config = loadConfig({
      ...process.env,
      NODE_ENV: "test",
      OTP_SECRET: "test-only-email-verification-secret-12345",
      DB_NAME: process.env.TEST_DB_NAME,
    });
    await migrate(config);
    const pool = createPool(config);
    let mailedCode;
    const mailer={configured:true,sendSignupCode:async(_email,code)=>{mailedCode=code;}};
    const server = createApp({ pool, config, logRequests: false, mailer }).listen(
      0,
      "127.0.0.1",
    );
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(async () => {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      await pool.end();
    });
    const url = `http://127.0.0.1:${server.address().port}/api/v1`;
    const suffix = randomUUID(),
      session = {};
    async function request(path, method = "GET", body, extra = {}) {
      return fetch(url + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(session.cookie
            ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf }
            : {}),
          ...extra,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    }
    const response = await request("/auth/signup", "POST", {
      consentAccepted:true,
      name: "Integration Customer",
      email: `${suffix}@example.com`,
      phone: "+49 151 12345678",
      password: "test long passphrase",
      confirmPassword: "test long passphrase",
    });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("set-cookie"),null);
    const challenge=(await response.json()).data;
    const verified=await request("/auth/signup/verify","POST",{challengeId:challenge.challengeId,otp:mailedCode});
    assert.equal(verified.status,201);
    session.cookie = verified.headers.get("set-cookie").split(";")[0];
    const account = (await verified.json()).data;
    session.csrf = account.csrfToken;
    assert.equal(account.user.phone, '+4915112345678');
    const [[stored]] = await pool.execute(
      "SELECT password_hash FROM users WHERE id=?",
      [account.user.id],
    );
    assert.ok(stored.password_hash.startsWith("scrypt$"));
    assert.equal((await request("/auth/me")).status, 200);
    assert.equal(
      (
        await request("/auth/login", "POST", {
          username: account.user.email,
          password: "wrong password",
        })
      ).status,
      401,
    );
    const login = await request("/auth/login", "POST", {
      username: account.user.email,
      password: "test long passphrase",
    });
    assert.equal(login.status, 200);
    session.cookie = login.headers.get("set-cookie").split(";")[0];
    const loggedIn = (await login.json()).data;
    session.csrf = loggedIn.csrfToken;
    assert.equal(loggedIn.user.id, account.user.id);
    assert.equal(JSON.stringify(loggedIn).includes("password_hash"), false);
    assert.equal((await request("/auth/logout", "POST", {})).status, 204);
    assert.equal((await request("/auth/me")).status, 401);
  },
);
