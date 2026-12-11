import { test } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import express from "express";
import cookieParser from "cookie-parser";
import { randomUUID } from "node:crypto";
import { migrate } from "../../scripts/migrate.js";
import { authMiddleware, authRouter } from "../../src/routes/auth.routes.js";
import { adminMiddleware } from "../../src/routes/adminAuth.routes.js";
import { customerRouter } from "../../src/routes/customer.routes.js";
import { accountRouter } from "../../src/routes/account.routes.js";
import { digest, hashPassword } from "../../src/security.js";
import { errorHandler } from "../../src/http.js";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

// No .env or ambient DB settings: this suite can only reach disposable loopback DBs.
test(
  "deactivation serializes login, Google sessions and checkout",
  {
    skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1",
    timeout: 30000,
  },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
      timezone: "Z",
    };
    const name = "essra_security_test_" + randomUUID().replaceAll("-", "");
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
        SESSION_DAYS: 7,
        cookieName: "essra_session",
        adminCookieName: "essra_admin_session",
        GOOGLE_CLIENT_ID: "test-google-client",
        OTP_SECRET: "test-only-otp-secret-1234567890123456",
        production: false,
      };
      await migrate(config);
      pool = mysql.createPool({
        ...options,
        database: name,
        connectionLimit: 8,
      });
      const id = randomUUID(),
        adminId = randomUUID(),
        token = "a".repeat(64),
        adminToken = "b".repeat(64),
        csrf = "customer-csrf",
        adminCsrf = "admin-csrf";
      const password = "local-only-password-12345";
      await pool.execute(
        "INSERT INTO users(id,name,username,email,phone,phone_e164,phone_country,password_hash,google_sub,email_verified_at,registration_source) VALUES(?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(),'Website')",
        [
          id,
          "Customer",
          "customer",
          "customer@gmail.com",
          "+919876543210",
          "+919876543210",
          "IN",
          await hashPassword(password),
          "test-google-sub",
        ],
      );
      await pool.execute("INSERT INTO admin(id,name,email) VALUES(?,?,?)", [
        adminId,
        "Admin",
        "essrafoods@gmail.com",
      ]);
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(adminToken), adminId, adminCsrf],
      );
      await pool.execute(
        "INSERT INTO products(id,slug,name,description,image,price,weight) VALUES('local-product','local-product','Product','','',100.10,'500g')",
      );
      const waitIf = async (mode) => {
        if (pause?.mode !== mode || pause.used) return;
        pause.used = true;
        pause.arrived.resolve();
        await pause.release.promise;
      };
      const wrapped = {
        execute: async (sql, args) => {
          const result = await pool.execute(sql, args);
          if (sql === "SELECT * FROM users WHERE email=? OR username=? LIMIT 1")
            await waitIf("password");
          if (sql.includes("FROM sessions s JOIN users"))
            await waitIf("checkout");
          return result;
        },
        getConnection: async () => {
          const connection = await pool.getConnection();
          let google = false;
          return {
            beginTransaction: () => connection.beginTransaction(),
            rollback: () => connection.rollback(),
            release: () => connection.release(),
            execute: async (sql, args) => {
              if (sql.includes("FROM users WHERE google_sub")) google = true;
              const result = await connection.execute(sql, args);
              if (sql.startsWith("SELECT token_hash,csrf_token FROM sessions"))
                await waitIf("order-lock");
              return result;
            },
            commit: async () => {
              await connection.commit();
              if (google) await waitIf("google");
            },
          };
        },
      };
      const app = express();
      app.use(express.json(), cookieParser());
      const authenticate = authMiddleware(wrapped, config);
      app.use(
        "/auth",
        authRouter(
          wrapped,
          config,
          authenticate,
          {},
          {
            verifyGoogleToken: async () => ({
              sub: "test-google-sub",
              email: "customer@gmail.com",
              email_verified: true,
              iss: 'https://accounts.google.com', aud: config.GOOGLE_CLIENT_ID, iat: Math.floor(Date.now()/1000)-10, exp: Math.floor(Date.now()/1000)+3600,
            }),
          },
        ),
      );
      app.use(
        "/customers",
        adminMiddleware(pool, config),
        customerRouter(pool),
      );
      app.use("/account", accountRouter(wrapped, authenticate));
      app.use(errorHandler);
      server = app.listen(0, "127.0.0.1");
      await new Promise((done) => server.once("listening", done));
      const base = `http://127.0.0.1:${server.address().port}`;
      const headers = {
        "Content-Type": "application/json",
        Cookie: `essra_admin_session=${adminToken}`,
        "X-CSRF-Token": adminCsrf,
      };
      const customerHeaders = {
        "Content-Type": "application/json",
        Cookie: `essra_session=${token}`,
        "X-CSRF-Token": csrf,
      };
      const send = (
        path,
        method,
        body,
        extra = { "Content-Type": "application/json" },
      ) =>
        fetch(base + path, {
          method,
          headers: extra,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
      const status = async (active) => {
        const [[row]] = await pool.execute(
          "SELECT customer_revision revision FROM users WHERE id=?",
          [id],
        );
        const response = await send(
          `/customers/${id}/status`,
          "PATCH",
          {
            status: active ? "Active" : "Inactive",
            expectedRevision: Number(row.revision),
          },
          headers,
        );
        assert.equal(response.status, 200);
      };
      const seedSession = async () => {
        await pool.execute("DELETE FROM sessions WHERE user_id=?", [id]);
        await pool.execute(
          "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
          [digest(token), id, csrf],
        );
      };
      const arm = (mode) => {
        pause = { mode, arrived: deferred(), release: deferred() };
      };
      const checkout = () =>
        send(
          "/account/orders",
          "POST",
          {
            requestId: randomUUID(),
            expectedTotal: 200.2,
            items: [{ productId: "local-product", quantity: 2 }],
            delivery: {
              name: "Customer",
              email: "customer@gmail.com",
              phone: "+919876543210",
              address: "Local street",
              city: "City",
              region: "State",
              postalCode: "627001",
              country: "India",
            },
          },
          customerHeaders,
        );
      for (const mode of ["password", "google"])
        await t.test(
          `${mode} login cannot issue a session after deactivation`,
          async () => {
            await status(true);
            await seedSession();
            arm(mode);
            const pending =
              mode === "password"
                ? send("/auth/login", "POST", {
                    username: "customer",
                    password,
                  })
                : send("/auth/google", "POST", { credential: "local-token" });
            await pause.arrived.promise;
            await status(false);
            pause.release.resolve();
            const response = await pending;
            assert.equal(response.status, 401);
            assert.equal(response.headers.get("set-cookie"), null);
            await status(true);
            assert.equal(
              (await fetch(base + "/auth/me", { headers: customerHeaders }))
                .status,
              401,
            );
            const [[rows]] = await pool.execute(
              "SELECT COUNT(*) total FROM sessions WHERE user_id=?",
              [id],
            );
            assert.equal(Number(rows.total), 0);
          },
        );
      for (const revocation of [
        "deactivation",
        "logout",
        "expiry",
        "csrf-change",
        "deactivate-reactivate",
      ])
        await t.test(
          `checkout rejects ${revocation} after middleware authentication`,
          async () => {
            await status(true);
            await seedSession();
            arm("checkout");
            const pending = checkout();
            await pause.arrived.promise;
            if (revocation.startsWith("deactivat")) {
              await status(false);
              if (revocation === "deactivate-reactivate") await status(true);
            } else if (revocation === "logout")
              await pool.execute("DELETE FROM sessions WHERE user_id=?", [id]);
            else if (revocation === "expiry")
              await pool.execute(
                "UPDATE sessions SET expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND) WHERE user_id=?",
                [id],
              );
            else
              await pool.execute(
                "UPDATE sessions SET csrf_token='changed' WHERE user_id=?",
                [id],
              );
            pause.release.resolve();
            assert.equal(
              (await pending).status,
              revocation === "csrf-change" ? 403 : 401,
            );
            const [[orders]] = await pool.execute(
              "SELECT COUNT(*) total FROM account_orders WHERE user_id=?",
              [id],
            );
            const [[items]] = await pool.execute(
              "SELECT COUNT(*) total FROM account_order_items",
            );
            assert.equal(Number(orders.total), 0);
            assert.equal(Number(items.total), 0);
            const [[product]] = await pool.execute(
              "SELECT active,in_stock,price FROM products WHERE id='local-product'",
            );
            assert.equal(product.active, 1);
            assert.equal(product.in_stock, 1);
            assert.equal(product.price, "100.10");
          },
        );
      await t.test(
        "checkout holding the lock commits before deactivation; later checkouts fail",
        async () => {
          await status(true);
          await seedSession();
          arm("order-lock");
          const pending = checkout();
          await pause.arrived.promise;
          const deactivation = status(false);
          pause.release.resolve();
          assert.equal((await pending).status, 201);
          await deactivation;
          assert.equal((await checkout()).status, 401);
          const [[orders]] = await pool.execute(
            "SELECT COUNT(*) total FROM account_orders WHERE user_id=?",
            [id],
          );
          assert.equal(Number(orders.total), 1);
        },
      );
    } finally {
      pause?.release.resolve();
      if (server) {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
      if (pool) await pool.end();
      if (!/^essra_security_test_[a-f0-9]{32}$/.test(name))
        throw Error("Unsafe database cleanup");
      await root.query(`DROP DATABASE \`${name}\``);
      await root.end();
    }
  },
);
