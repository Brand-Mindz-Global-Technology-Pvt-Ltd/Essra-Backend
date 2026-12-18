import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import mysql from "mysql2/promise";
import express from "express";
import cookieParser from "cookie-parser";
import { migrate } from "../../scripts/migrate.js";
import { migrationChecksum, ensureSchema } from "../../src/schema.js";
import { adminRouter } from "../../src/routes/admin.routes.js";
import { adminMiddleware } from "../../src/routes/adminAuth.routes.js";
import { authRouter } from "../../src/routes/auth.routes.js";
import {
  createSignupVerification,
  otpDigest,
} from "../../src/signupVerification.js";
import { customerRegistrationFor } from "../../src/customerRegistration.js";
import { digest } from "../../src/security.js";
import { errorHandler } from "../../src/http.js";

// Deliberately never loads .env or DB_*: this test cannot connect to production.
test(
  "Section 1.1 persists and exports real customer data in isolated loopback MariaDB",
  { skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1" },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
      multipleStatements: true,
      timezone: "Z",
    };
    const dbName = `essra_customer_list_test_${randomUUID().replaceAll("-", "")}`;
    const root = await mysql.createConnection(options);
    let pool, server;
    try {
      await root.query(
        `CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
      pool = mysql.createPool({
        ...options,
        database: dbName,
        multipleStatements: false,
        connectionLimit: 4,
      });
      const schema = await pool.getConnection();
      try {
        await schema.query(
          "CREATE TABLE schema_migrations(name VARCHAR(200) PRIMARY KEY,checksum CHAR(64) NOT NULL,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
        );
        const files = (
          await readdir(new URL("../../migrations/", import.meta.url))
        )
          .filter((name) => /^\d{3}_.*\.sql$/.test(name) && name < "013")
          .sort();
        for (const name of files) {
          const sql = await readFile(
            new URL(`../../migrations/${name}`, import.meta.url),
            "utf8",
          );
          // Migration files may contain multiple statements; only this isolated connection permits them.
          const setup = await mysql.createConnection({
            ...options,
            database: dbName,
          });
          try {
            await setup.query(sql);
          } finally {
            await setup.end();
          }
          await schema.execute(
            "INSERT INTO schema_migrations(name,checksum) VALUES(?,?)",
            [name, migrationChecksum(sql)],
          );
        }
      } finally {
        schema.release();
      }
      const legacyId = randomUUID(),
        buyerId = randomUUID(),
        adminCustomerId = randomUUID();
      await pool.execute(
        "INSERT INTO users(id,name,username,email,phone) VALUES(?,?,?,?,?)",
        [
          legacyId,
          "Legacy",
          "legacy",
          "legacy@example.invalid",
          "+91 999 000 1111",
        ],
      );
      const config = {
        DB_HOST: "127.0.0.1",
        DB_PORT: 33317,
        DB_USER: "root",
        DB_PASSWORD: options.password,
        DB_NAME: dbName,
        DB_SSL: "false",
        GOOGLE_CLIENT_ID: "local-test",
        SESSION_DAYS: 14,
        OTP_SECRET: "x".repeat(64),
        cookieName: "essra_session",
        adminCookieName: "essra_admin_session",
        production: false,
        localBrowserOrigins: [],
      };
      await migrate(config);
      const [[legacyReference]] = await pool.execute('SELECT id,customer_number FROM users WHERE id=?',[legacyId]);
      assert.ok(Number(legacyReference.customer_number)>0);
      assert.equal(legacyReference.id,legacyId);

      await ensureSchema(pool);
      const [[legacy]] = await pool.execute(
        "SELECT registration_source FROM users WHERE id=?",
        [legacyId],
      );
      assert.equal(
        legacy.registration_source,
        null,
        "migration must not infer legacy provenance",
      );
      assert.deepEqual(customerRegistrationFor("admin"), {
        registrationSource: "Admin",
        customerType: "Offline",
      });
      await pool.execute(
        "INSERT INTO users(id,name,username,email,phone,registration_source,phone_e164,phone_country) VALUES(?,?,?,?,?,?,?,?)",
        [
          buyerId,
          "Buyer",
          "buyer",
          "buyer@example.invalid",
          "+49 (151) 2345-6789",
          "Website",
          "+4915123456789",
          "DE",
        ],
      );
      await pool.execute(
        "INSERT INTO users(id,name,username,email,active,registration_source) VALUES(?,?,?,?,0,?)",
        [
          adminCustomerId,
          "Offline",
          "offline",
          "offline@example.invalid",
          customerRegistrationFor("admin").registrationSource,
        ],
      );
      const statuses = [
        ["paid", "delivered", "INR", "100.10"],
        ["unpaid", "pending", "INR", "700.00"],
        ["paid", "cancelled", "INR", "900.00"],
        ["paid", "delivered", "EUR", "20.20"],
        [null, "delivered", "INR", "500.00"],
        ["paid", "test", "INR", "800.00"],
        ["partially_refunded", "delivered", "USD", "50.00"],
      ];
      for (let index = 0; index < statuses.length; index++) {
        const [payment, status, currency, total] = statuses[index];
        await pool.execute(
          "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,payment_status,payment_method,created_at) VALUES(?,?,?,?,?,?,?, ?,?,?)",
          [
            randomUUID(),
            buyerId,
            `LOCAL-${index}`,
            status,
            currency,
            total,
            "[]",
            payment,
            "cash_on_delivery",
            `2026-01-0${index + 1} 10:00:00`,
          ],
        );
      }
      const adminId = randomUUID(),
        token = "a".repeat(64);
      await pool.execute("INSERT INTO admin(id,name,email) VALUES(?,?,?)", [
        adminId,
        "Local Administrator",
        "essrafoods@gmail.com",
      ]);
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(token), adminId, "csrf-local"],
      );
      const app = express();
      app.use(express.json());
      app.use(cookieParser());
      app.use(
        "/admin",
        adminRouter(pool, config, adminMiddleware(pool, config)),
      );
      app.use(
        "/auth",
        authRouter(
          pool,
          config,
          (_req, _res, next) => next(),
          { configured: false },
          {
            verifyGoogleToken: async () => ({
              sub: "local-google",
              email: "new-google@example.invalid",
              email_verified: true,
              iss: 'https://accounts.google.com', aud: config.GOOGLE_CLIENT_ID, iat: Math.floor(Date.now()/1000)-10, exp: Math.floor(Date.now()/1000)+3600,
              name: "Google Customer",
            }),
          },
        ),
      );
      app.use(errorHandler);
      server = app.listen(33319, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      const base = `http://127.0.0.1:${server.address().port}`,
        headers = { Cookie: `essra_admin_session=${token}` };
      await t.test('stable references backfill existing customers, survive edits and support search/export', async () => {
        const get=async query=>(await (await fetch(base+'/admin/customers?'+query,{headers})).json()).data;
        const parallel = [randomUUID(),randomUUID()];
        await Promise.all(parallel.map(id=>pool.execute('INSERT INTO users(id,name,username,email) VALUES(?,?,?,?)',[id,'Concurrent','ref-'+id,id+'@example.invalid'])));
        const [allocated] = await pool.execute('SELECT customer_number FROM users WHERE id IN (?,?)',parallel);
        assert.equal(new Set(allocated.map(row=>String(row.customer_number))).size,2);
        await pool.execute('DELETE FROM users WHERE id IN (?,?)',parallel);
        const listed=await get('');
        assert.ok(listed.items.every(row=>/^essra-[0-9]{2,}$/.test(row.customerCode)));
        assert.equal(new Set(listed.items.map(row=>row.customerCode)).size,listed.items.length);
        const customer=listed.items[0];
        const found=await get('search='+encodeURIComponent(customer.customerCode));
        assert.deepEqual(found.items.map(row=>row.id),[customer.id]);
        const response=await fetch(base+'/admin/customers/'+customer.id,{headers});
        const profile=(await response.json()).data;
        assert.equal(profile.id,customer.id);
        assert.equal(profile.customerCode,customer.customerCode);
        await pool.execute('UPDATE users SET name=? WHERE id=?',['Renamed Customer',customer.id]);
        const renamed=await get('search='+encodeURIComponent(customer.customerCode));
        assert.equal(renamed.items[0].customerCode,customer.customerCode);
        await pool.execute('UPDATE users SET name=? WHERE id=?',[customer.name,customer.id]);
        const csv=await (await fetch(base+'/admin/customers/export',{headers})).text();
        assert.ok(csv.includes(customer.customerCode));
        assert.ok(!csv.includes(customer.id));
      });
      await t.test(
        "authorization, filters, paging and currency-isolated purchases",
        async () => {
          assert.equal((await fetch(base + "/admin/customers")).status, 401);
          assert.equal(
            (await fetch(base + "/admin/customers/export")).status,
            401,
          );
          const get = async (query) =>
            (
              await (
                await fetch(base + "/admin/customers?" + query, { headers })
              ).json()
            ).data;
          const byId = await get(`search=${buyerId}`);
          assert.equal(byId.total, 1);
          const buyer = byId.items[0];
          assert.equal(buyer.totalOrders, 6);
          assert.equal(buyer.customerType, "Online");
          assert.equal(buyer.lastOrderAt, "2026-01-07T10:00:00.000Z");
          assert.deepEqual(buyer.purchaseTotals.map(row=>[row.currency,row.amount]), [['EUR',null],['INR',null],['USD',null]]);
          assert.ok(buyer.purchaseTotals.every(row=>row.limitation==='Financial history incomplete'));
          assert.equal(buyer.unknownPaymentOrders, 1);
          assert.equal("password_hash" in buyer, false);
          assert.equal((await get("search=4915123456789")).total, 1);
          assert.equal(
            (
              await get(
                "customerType=Offline&registrationSource=Admin&status=Inactive",
              )
            ).items[0].id,
            adminCustomerId,
          );
          assert.equal(
            (await get("customerType=Online&registrationSource=Admin")).total,
            0,
          );
          assert.equal(
            (await get("registrationSource=Unverified")).items[0].id,
            legacyId,
          );
          assert.equal((await get("page=2&pageSize=1")).items.length, 1);
          assert.equal(
            (
              await fetch(base + "/admin/customers?registrationSource=Hacked", {
                headers,
              })
            ).status,
            422,
          );
          assert.equal(
            (
              await fetch(base + "/admin/customers?search=%27%20OR%201%3D1", {
                headers,
              })
            ).status,
            200,
          );
        },
      );
      await t.test(
        "website creation persists source and leaves unrelated legacy source unchanged",
        async () => {
          const challenge = randomUUID(),
            newUser = { id: randomUUID() },
            secret = config.OTP_SECRET;
          await pool.execute(
            "INSERT INTO signup_verifications(id,email,name,phone,username,password_hash,otp_hash,expires_at,last_sent_at,send_window_start,mail_status) VALUES(?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 10 MINUTE),UTC_TIMESTAMP(),UTC_TIMESTAMP(),'accepted')",
            [
              challenge,
              "signup@example.invalid",
              "Signup",
              "+919876543219",
              "signup",
              "local-unused-hash",
              otpDigest(secret, challenge, "123456"),
            ],
          );
          const connection = await pool.getConnection();
          try {
            await connection.beginTransaction();
            assert.equal(
              await createSignupVerification(pool, config, {
                configured: false,
              }).consume(
                connection,
                { challengeId: challenge, otp: "123456" },
                newUser,
              ),
              null,
            );
            await connection.commit();
          } finally {
            connection.release();
          }
          const [[created]] = await pool.execute(
            "SELECT registration_source FROM users WHERE id=?",
            [newUser.id],
          );
          assert.equal(created.registration_source, "Website");
          const response = await fetch(base + "/auth/google", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ credential: "local-only",name:"Website Google Customer",phone:"+4915112345688",consentAccepted:true }),
          });
          assert.equal(response.status, 200);
          const [[google]] = await pool.execute(
            "SELECT registration_source FROM users WHERE google_sub=?",
            ["local-google"],
          );
          assert.equal(google.registration_source, "Website");
          await pool.execute("UPDATE users SET registration_source='Admin' WHERE google_sub=?", ['local-google']);
          const loginAgain = await fetch(base + '/auth/google', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({credential:'local-only'}) });
          assert.equal(loginAgain.status, 200);
          const [[originalOrigin]] = await pool.execute('SELECT registration_source FROM users WHERE google_sub=?', ['local-google']);
          assert.equal(originalOrigin.registration_source, 'Admin', 'an existing login must not reclassify an admin-origin customer');
          const [[unchanged]] = await pool.execute(
            "SELECT registration_source FROM users WHERE id=?",
            [legacyId],
          );
          assert.equal(unchanged.registration_source, null);
          assert.equal(
            (
              await fetch(base + "/auth/signup", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  name: "X",
                  email: "x@example.invalid",
                  phone: "+4915112345678",
                  password: "longpassword123",
                  confirmPassword: "longpassword123",
                  registrationSource: "Admin",
                }),
              })
            ).status,
            422,
          );
        },
      );
      await t.test(
        "export includes every filtered row across batches, quotes formula cells and excludes secrets",
        async () => {
          for (let index = 0; index < 503; index++)
            await pool.execute(
              "INSERT INTO users(id,name,username,email,registration_source) VALUES(?,?,?,?,?)",
              [
                randomUUID(),
                `Export ${index}`,
                `export-${index}`,
                `export-${index}@example.invalid`,
                "Website",
              ],
            );
          const response = await fetch(
            base +
              "/admin/customers/export?search=Export&customerType=Online&status=Active",
            { headers },
          );
          assert.equal(response.status, 200);
          assert.match(response.headers.get("content-type"), /text\/csv/);
          const csv = await response.text();
          assert.equal(csv.trim().split("\r\n").length, 504);
          assert.match(csv, /Customer Type/);
          assert.match(csv, /Registration Date/);
          assert.doesNotMatch(
            csv,
            /password_hash|google_sub|csrf_token|essra_session|Legacy|Offline/,
          );
          await pool.execute("UPDATE users SET name=? WHERE id=?", [
            "=2+2",
            legacyId,
          ]);
          const legacyCsv = await (
            await fetch(
              base + "/admin/customers/export?registrationSource=Unverified",
              { headers },
            )
          ).text();
          assert.match(legacyCsv, /"'=2\+2"/);
          assert.match(legacyCsv, /Unverified/);
          assert.equal(
            (await fetch(base + "/admin/customers/export?page=1", { headers }))
              .status,
            422,
          );
        },
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      if (pool) await pool.end();
      // Only the unique database just created by this test can be removed.
      if (!/^essra_customer_list_test_[a-f0-9]{32}$/.test(dbName))
        throw Error("Unsafe local test database name");
      await root.query(`DROP DATABASE \`${dbName}\``);
      await root.end();
    }
  },
);
