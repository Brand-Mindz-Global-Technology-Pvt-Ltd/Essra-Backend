import { test } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import express from "express";
import cookieParser from "cookie-parser";
import { randomUUID } from "node:crypto";
import { migrate } from "../../scripts/migrate.js";
import { authRouter, authMiddleware } from "../../src/routes/auth.routes.js";
import { adminRouter } from "../../src/routes/admin.routes.js";
import { adminMiddleware } from "../../src/routes/adminAuth.routes.js";
import { accountRouter } from "../../src/routes/account.routes.js";
import { digest } from "../../src/security.js";
import { ApiError, errorHandler } from "../../src/http.js";

test(
  "Google activates the existing admin customer only after ownership verification",
  { skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1", timeout: 60000 },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
      timezone: "Z",
    };
    const name = "essra_google_link_test_" + randomUUID().replaceAll("-", "");
    const root = await mysql.createConnection(options);
    let pool, server, pause;
    try {
      await root.query(
        `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
      const config = {
        DB_HOST: options.host,
        DB_PORT: options.port,
        DB_USER: options.user,
        DB_PASSWORD: options.password,
        DB_NAME: name,
        GOOGLE_CLIENT_ID: "local-client",
        OTP_SECRET: "local-link-only-secret-123456789012345",
        cookieName: "essra_session",
        adminCookieName: "essra_admin_session",
        SESSION_DAYS: 7,
        production: false,
      };
      await migrate(config);
      pool = mysql.createPool({
        ...options,
        database: name,
        connectionLimit: 8,
      });
      const admin = randomUUID(),
        token = "b".repeat(64),
        csrf = "local-admin-csrf";
      await pool.execute("INSERT INTO admin(id,name,email) VALUES(?,?,?)", [
        admin,
        "Local Admin",
        "essrafoods@gmail.com",
      ]);
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(token), admin, csrf],
      );
      const headers = {
        "Content-Type": "application/json",
        Cookie: `essra_admin_session=${token}`,
        "X-CSRF-Token": csrf,
      };
      let payload,
        mailFailed = false,
        failSession = false,
        number = 10;
      const mailed = new Map(),
        sent = [];
      const mailer = {
        configured: true,
        sendSignupCode: async (email, code, info) => {
          if (mailFailed)
            throw new ApiError(
              503,
              "EMAIL_UNAVAILABLE",
              "Local simulated mail failure",
            );
          mailed.set(email, code);
          sent.push({ email, code, expiresAt: info?.expiresAt, purpose: info?.purpose });
          return { messageId: "local-only" };
        },
      };
      const wrapped = {
        execute: (...args) => pool.execute(...args),
        getConnection: async () => {
          const connection = await pool.getConnection();
          return {
            beginTransaction: () => connection.beginTransaction(),
            commit: () => connection.commit(),
            rollback: () => connection.rollback(),
            release: () => connection.release(),
            execute: async (sql, args) => {
              const result = await connection.execute(sql, args);
              if (
                pause &&
                sql.startsWith(
                  "SELECT customer_id FROM google_customer_verifications",
                )
              ) {
                const current = pause;
                pause = null;
                current.arrive();
                await current.wait;
              }
              if (failSession && sql.startsWith("INSERT INTO sessions"))
                throw new ApiError(
                  503,
                  "LOCAL_SESSION_FAILURE",
                  "Local session failure",
                );
              return result;
            },
          };
        },
      };
      let base;
      const freshApi = async () => {
        if (server) {
          server.closeAllConnections();
          await new Promise((done) => server.close(done));
        }
        const app = express();
        app.use(express.json(), cookieParser());
        app.use(
          "/auth",
          authRouter(wrapped, config, authMiddleware(pool, config), mailer, {
            verifyGoogleToken: async () => payload,
          }),
        );
        app.use(
          "/admin",
          adminRouter(pool, config, adminMiddleware(pool, config)),
        );
        app.use("/account", accountRouter(pool, authMiddleware(pool, config)));
        app.use(errorHandler);
        server = app.listen(0, "127.0.0.1");
        await new Promise((done) => server.once("listening", done));
        base = `http://127.0.0.1:${server.address().port}`;
      };
      let websitePhone=1000;
      const request = async (path, body, extra = {}) => {
        if(path==="/auth/google")body={name:"Website Google Customer",phone:"+91987654"+(websitePhone++),consentAccepted:true,...body};
        const response = await fetch(base + path, {
          method: body ? "POST" : "GET",
          headers: { "Content-Type": "application/json", ...extra },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(10000),
        });
        return {
          status: response.status,
          cookie: response.headers.get("set-cookie"),
          ...(await response.json()),
        };
      };
      const identity = (email) => ({
        iss: "https://accounts.google.com",
        aud: config.GOOGLE_CLIENT_ID,
        iat: Math.floor(Date.now() / 1000) - 10,
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: "sub-" + randomUUID(),
        email,
        email_verified: true,
        name: "Do not overwrite customer name",
      });
      const create = async (email = `customer-${randomUUID()}@example.test`) => {
        const phone = "+9198765432" + number++;
        const result = await request(
          "/admin/customers",
          {
            name: "Recorded Customer",
            phone,
            email,
            alternatePhone: "+919876543299",
            notes: "PRIVATE ADMIN NOTE",
          },
          headers,
        );
        assert.equal(result.status, 201);
        payload = identity(email || "unrelated@gmail.com");
        return { id: result.data.id, phone, email };
      };
      const begin = () =>
        request("/auth/google", { credential: "signed-local-test-token" });
      const verify = (challenge, phone, otp = mailed.get(challenge.email)) =>
        request("/auth/google/link/verify", {
          challengeId: challenge.challengeId,
          phone,
          otp,
        });
      const status = async (customer, active) => {
        const [[user]] = await pool.execute(
          "SELECT customer_revision FROM users WHERE id=?",
          [customer.id],
        );
        const response = await fetch(
          `${base}/admin/customers/${customer.id}/status`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({
              status: active ? "Active" : "Inactive",
              expectedRevision: Number(user.customer_revision),
            }),
          },
        );
        assert.equal(response.status, 200);
      };
      await t.test('authoritative Google identity directly links admin customer atomically without sending OTP', async () => {
        await freshApi();
        const customer = await create(`direct-${randomUUID()}@gmail.com`);
        const sentBefore = sent.length;
        failSession = true;
        const failed = await begin();
        assert.equal(failed.status,503);
        const [[unlinked]] = await pool.execute('SELECT google_sub FROM users WHERE id=?',[customer.id]);
        assert.equal(unlinked.google_sub,null);
        failSession = false;
        const login = await begin();
        assert.equal(login.status,200);
        assert.equal(login.data.user.id,customer.id);
        assert.equal(sent.length,sentBefore);
        const [[saved]] = await pool.execute('SELECT google_sub,email_verified_at,registration_source,name,phone FROM users WHERE id=?',[customer.id]);
        assert.equal(saved.google_sub,payload.sub);
        assert.ok(saved.email_verified_at);
        assert.equal(saved.registration_source,'Admin');
        assert.equal(saved.name,'Recorded Customer');
        assert.equal(saved.phone,customer.phone);
        const repeat = await begin();
        assert.equal(repeat.status,200);
        assert.equal(repeat.data.user.id,customer.id);
        await status(customer,false);
        assert.equal((await begin()).status,401);
      });
      await t.test('Workspace and concurrent first Google links retain a single existing customer', async () => {
        await freshApi();
        const customer=await create(`workspace-${randomUUID()}@business.example`);
        payload.hd='business.example';
        const sentBefore=sent.length;
        const logins=await Promise.all([begin(),begin()]);
        assert.deepEqual(logins.map(login=>login.status),[200,200]);
        assert.ok(logins.every(login=>login.data.user.id===customer.id));
        assert.equal(sent.length,sentBefore);
        const [[count]]=await pool.execute('SELECT COUNT(*) total FROM users WHERE email=?',[customer.email]);
        assert.equal(Number(count.total),1);
        const profile=await request('/admin/customers/'+customer.id,null,headers);
        assert.equal(profile.data.customerType,'Offline');
        assert.equal(profile.data.registrationSource,'Admin');
      });
      await t.test(
        "first link preserves identity, contact data, addresses, orders, source/type and notes privacy; repeat uses Google subject",
        async () => {
          await freshApi();
          const customer = await create();
          for (const type of ["Billing", "Shipping"])
            await pool.execute(
              "INSERT INTO user_addresses(id,user_id,label,address_type,recipient,phone,line1,city,region,postal_code,country,is_default) VALUES(?,?,?,?,'Recorded Contact',?,'Recorded street','City','State','627001','IN',TRUE)",
              [randomUUID(), customer.id, type, type, customer.phone],
            );
          await pool.execute(
            "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items) VALUES(?,?,?,'pending','INR',100,'[]')",
            [randomUUID(), customer.id, "ORDER-" + randomUUID()],
          );
          const fields =
            "id,name,phone,alternate_phone,email,active,created_at,registration_source,username,password_hash,internal_notes";
          const [[before]] = await pool.execute(
            `SELECT ${fields} FROM users WHERE id=?`,
            [customer.id],
          );
          const start = await begin();
          assert.equal(start.status, 202);
          assert.equal(start.cookie, null);
          assert.equal(start.data.purpose, "google-link");
          assert.ok(!JSON.stringify(start.data).includes(customer.phone));
          const [[pending]] = await pool.execute(
            "SELECT * FROM google_customer_verifications WHERE id=?",
            [start.data.challengeId],
          );
          assert.notEqual(pending.otp_hash, mailed.get(customer.email));
          const login = await verify(start.data, customer.phone);
          assert.equal(login.status, 200);
          assert.equal(login.data.user.id, customer.id);
          assert.equal(login.data.user.username, null);
          assert.match(login.cookie, /HttpOnly/);
          const [[after]] = await pool.execute(
            `SELECT ${fields} FROM users WHERE id=?`,
            [customer.id],
          );
          assert.deepEqual(after, before);
          const customerHeaders = { Cookie: login.cookie.split(";")[0] };
          const own = await request("/account", null, customerHeaders);
          assert.equal(own.data.addresses.length, 2);
          assert.ok(!JSON.stringify(own).includes("PRIVATE ADMIN NOTE"));
          const history = await request(
            "/account/orders",
            null,
            customerHeaders,
          );
          assert.equal(history.data.items.length, 1);
          const adminProfile = await request(
            "/admin/customers/" + customer.id,
            null,
            headers,
          );
          assert.equal(adminProfile.data.customerType, "Offline");
          assert.equal(adminProfile.data.registrationSource, "Admin");
          assert.equal((await verify(start.data, customer.phone)).status, 410);
          const repeated = await begin();
          assert.equal(repeated.status, 200);
          assert.equal(repeated.data.user.id, customer.id);
          const [[count]] = await pool.execute(
            "SELECT COUNT(*) total FROM users WHERE email=?",
            [customer.email],
          );
          assert.equal(Number(count.total), 1);
        },
      );
      await t.test(
        "email-less admin record is never inferred or merged; unknown email keeps website registration",
        async () => {
          await freshApi();
          const customer = await create(null);
          const unaccepted=await request('/auth/google',{credential:'signed-local-test-token',consentAccepted:false,phone:undefined});
          assert.equal(unaccepted.status,422);
          assert.equal(unaccepted.error.code,'GOOGLE_REGISTRATION_REQUIRED');
          const result = await begin();
          assert.equal(result.status, 200);
          assert.notEqual(result.data.user.id, customer.id);
          const [[old]] = await pool.execute(
            "SELECT email,google_sub,registration_source FROM users WHERE id=?",
            [customer.id],
          );
          assert.deepEqual(old, {
            email: null,
            google_sub: null,
            registration_source: "Admin",
          });
          const [[newUser]] = await pool.execute(
            "SELECT registration_source FROM users WHERE id=?",
            [result.data.user.id],
          );
          assert.equal(newUser.registration_source, "Website");
          const [[consent]]=await pool.execute('SELECT COUNT(*) n FROM customer_consents WHERE user_id=?',[result.data.user.id]);
          assert.equal(consent.n,1);
        },
      );
      await t.test(
        "unverified claims and frontend-supplied identities cannot start linking",
        async () => {
          await freshApi();
          await create();
          payload.email_verified = false;
          const count = sent.length;
          assert.equal((await begin()).status, 401);
          assert.equal(sent.length, count);
          assert.equal(
            (
              await request("/auth/google", {
                credential: "token",
                email: payload.email,
                sub: payload.sub,
              })
            ).status,
            422,
          );
        },
      );
      await t.test(
        "inactive customers and a deactivated/reactivated pending activation are rejected",
        async () => {
          await freshApi();
          const customer = await create();
          await status(customer, false);
          assert.equal((await begin()).status, 401);
          await status(customer, true);
          const start = await begin();
          assert.equal(start.status, 202);
          await status(customer, false);
          assert.equal((await verify(start.data, customer.phone)).status, 401);
          await status(customer, true);
          assert.equal((await verify(start.data, customer.phone)).status, 409);
        },
      );
      await t.test(
        "deactivation while verification is in flight prevents linking/session creation",
        async () => {
          await freshApi();
          const customer = await create(),
            start = await begin();
          let arrive, release;
          const arrived = new Promise((done) => {
            arrive = done;
          });
          const wait = new Promise((done) => {
            release = done;
          });
          pause = { arrive, wait };
          const pending = verify(start.data, customer.phone);
          await arrived;
          await status(customer, false);
          release();
          const response = await pending;
          assert.equal(response.status, 401);
          assert.equal(response.cookie, null);
          const [[row]] = await pool.execute(
            "SELECT google_sub FROM users WHERE id=?",
            [customer.id],
          );
          assert.equal(row.google_sub, null);
        },
      );
      await t.test(
        "conflicting stable subject/email pairs and identities assigned during verification do not merge",
        async () => {
          await freshApi();
          const customer = await create(),
            original = { ...payload },
            otherId = randomUUID();
          await pool.execute(
            "INSERT INTO users(id,name,email,google_sub,registration_source) VALUES(?,'Other',?,?,'Website')",
            [otherId, "other-" + randomUUID() + "@gmail.com", payload.sub],
          );
          assert.equal((await begin()).status, 409);
          payload = { ...original, sub: "new-" + randomUUID() };
          const start = await begin();
          assert.equal(start.status, 202);
          await pool.execute("UPDATE users SET google_sub=? WHERE id=?", [
            payload.sub,
            otherId,
          ]);
          assert.equal((await verify(start.data, customer.phone)).status, 409);
          const [[row]] = await pool.execute(
            "SELECT google_sub FROM users WHERE id=?",
            [customer.id],
          );
          assert.equal(row.google_sub, null);
        },
      );
      await t.test(
        "wrong recorded mobile/code, attempt limits, expiry and stale record changes fail closed",
        async () => {
          await freshApi();
          const customer = await create(),
            start = await begin();
          for (let attempt = 0; attempt < 5; attempt++)
            assert.equal(
              (await verify(start.data, "+919876543299")).status,
              400,
            );
          assert.equal((await verify(start.data, customer.phone)).status, 429);
          await pool.execute(
            "UPDATE google_customer_verifications SET attempts=0,expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND) WHERE id=?",
            [start.data.challengeId],
          );
          assert.equal((await verify(start.data, customer.phone)).status, 410);
          const next = await create();
          const current = await begin();
          await pool.execute(
            "UPDATE users SET customer_revision=customer_revision+1 WHERE id=?",
            [next.id],
          );
          assert.equal((await verify(current.data, next.phone)).status, 409);
        },
      );
      await t.test('initial email receives the actual short Google challenge expiry', async () => {
        await freshApi();
        await create();
        payload.exp = Math.floor(Date.now()/1000)+120;
        const start=await begin();
        assert.equal(start.status,202);
        assert.equal(start.data.expiresAt,new Date(payload.exp*1000).toISOString());
        assert.equal(sent.at(-1).expiresAt,start.data.expiresAt);
        await pool.execute('UPDATE google_customer_verifications SET last_sent_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 61 SECOND) WHERE id=?',[start.data.challengeId]);
        const resent=await request('/auth/google/link/resend',{challengeId:start.data.challengeId});
        assert.equal(resent.status,202);
        assert.equal(resent.data.expiresAt,start.data.expiresAt);
        assert.equal(sent.at(-1).expiresAt,start.data.expiresAt);
      });
      await t.test(
        "resend is throttled, invalidates old code and does not reset attempts or extend expiry",
        async () => {
          await freshApi();
          const customer = await create(),
            start = await begin(),
            oldCode = mailed.get(customer.email);
          assert.equal(
            (
              await request("/auth/google/link/resend", {
                challengeId: start.data.challengeId,
              })
            ).status,
            429,
          );
          await pool.execute(
            "UPDATE google_customer_verifications SET last_sent_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 61 SECOND),attempts=2 WHERE id=?",
            [start.data.challengeId],
          );
          const resent = await request("/auth/google/link/resend", {
            challengeId: start.data.challengeId,
          });
          assert.equal(resent.status, 202);
          assert.equal(resent.data.expiresAt, start.data.expiresAt);
          assert.equal(sent.at(-1).expiresAt, start.data.expiresAt);
          assert.equal(
            (await verify(start.data, customer.phone, oldCode)).status,
            400,
          );
          const [[row]] = await pool.execute(
            "SELECT attempts FROM google_customer_verifications WHERE id=?",
            [start.data.challengeId],
          );
          assert.equal(row.attempts, 3);
          assert.equal((await verify(start.data, customer.phone)).status, 200);
        },
      );
      await t.test(
        "mail and session failures do not activate or leave partial sessions; retry remains possible",
        async () => {
          await freshApi();
          const customer = await create();
          mailFailed = true;
          assert.equal((await begin()).status, 503);
          mailFailed = false;
          await pool.execute(
            "UPDATE google_customer_verifications SET last_sent_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 61 SECOND) WHERE customer_id=?",
            [customer.id],
          );
          const start = await begin();
          assert.equal(start.status, 202);
          failSession = true;
          assert.equal((await verify(start.data, customer.phone)).status, 503);
          failSession = false;
          const [[row]] = await pool.execute(
            "SELECT google_sub FROM users WHERE id=?",
            [customer.id],
          );
          assert.equal(row.google_sub, null);
          assert.equal((await verify(start.data, customer.phone)).status, 200);
        },
      );
      await t.test(
        "concurrent verification consumes one challenge, binds one existing record and creates one session",
        async () => {
          await freshApi();
          const customer = await create(),
            start = await begin();
          const results = await Promise.all([
            verify(start.data, customer.phone),
            verify(start.data, customer.phone),
          ]);
          assert.deepEqual(results.map((row) => row.status).sort(), [200, 410]);
          const [[count]] = await pool.execute(
            "SELECT COUNT(*) total FROM sessions WHERE user_id=?",
            [customer.id],
          );
          assert.equal(Number(count.total), 1);
          const [[users]] = await pool.execute(
            "SELECT COUNT(*) total FROM users WHERE email=?",
            [customer.email],
          );
          assert.equal(Number(users.total), 1);
        },
      );
      await t.test(
        "concurrent new website Google sign-ins reuse one customer",
        async () => {
          await freshApi();
          payload = identity("new-" + randomUUID() + "@gmail.com");
          const results = await Promise.all([begin(), begin()]);
          assert.deepEqual(
            results.map((row) => row.status),
            [200, 200],
          );
          assert.equal(results[0].data.user.id, results[1].data.user.id);
          const [[count]] = await pool.execute(
            "SELECT COUNT(*) total FROM users WHERE email=?",
            [payload.email],
          );
          assert.equal(Number(count.total), 1);
        },
      );
      await t.test(
        "concurrent Google starts cannot create duplicate customers or multiple active challenges",
        async () => {
          await freshApi();
          const customer = await create();
          const count = sent.length;
          const results = await Promise.all([begin(), begin()]);
          assert.deepEqual(results.map((row) => row.status).sort(), [202, 429]);
          assert.equal(sent.length - count, 1);
          const [[rows]] = await pool.execute(
            "SELECT COUNT(*) total FROM google_customer_verifications WHERE customer_id=?",
            [customer.id],
          );
          assert.equal(Number(rows.total), 1);
        },
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
      if (pool) await pool.end();
      if (!/^essra_google_link_test_[a-f0-9]{32}$/.test(name))
        throw Error("Unsafe cleanup");
      await root.query(`DROP DATABASE \`${name}\``);
      await root.end();
    }
  },
);
