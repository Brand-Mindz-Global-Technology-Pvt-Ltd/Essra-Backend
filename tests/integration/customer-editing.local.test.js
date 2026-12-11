import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import mysql from "mysql2/promise";
import express from "express";
import cookieParser from "cookie-parser";
import { migrate } from "../../scripts/migrate.js";
import { migrationChecksum } from "../../src/schema.js";
import { adminRouter } from "../../src/routes/admin.routes.js";
import { adminMiddleware } from "../../src/routes/adminAuth.routes.js";
import { accountRouter } from "../../src/routes/account.routes.js";
import { authRouter, authMiddleware } from "../../src/routes/auth.routes.js";
import { digest } from "../../src/security.js";
import { errorHandler } from "../../src/http.js";

// Never load .env or DB_*: only our dedicated loopback test instance is reachable.
test(
  "Section 1.2 customer editing, security and persistence in disposable MariaDB",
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
    const dbName = `essra_customer_edit_test_${randomUUID().replaceAll("-", "")}`,
      root = await mysql.createConnection(options);
    let pool, server;
    try {
      await root.query(
        `CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
      pool = mysql.createPool({
        ...options,
        database: dbName,
        multipleStatements: false,
        connectionLimit: 8,
      });
      const setup = await mysql.createConnection({
        ...options,
        database: dbName,
      });
      try {
        await setup.query(
          "CREATE TABLE schema_migrations(name VARCHAR(200) PRIMARY KEY,checksum CHAR(64) NOT NULL,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
        );
        for (const name of (
          await readdir(new URL("../../migrations/", import.meta.url))
        )
          .filter((name) => /^\d{3}_.*\.sql$/.test(name) && name < "014")
          .sort()) {
          const sql = await readFile(
            new URL(`../../migrations/${name}`, import.meta.url),
            "utf8",
          );
          await setup.query(sql);
          await setup.execute(
            "INSERT INTO schema_migrations(name,checksum) VALUES(?,?)",
            [name, migrationChecksum(sql)],
          );
        }
      } finally {
        await setup.end();
      }
      const legacyId = randomUUID(),
        duplicateId = randomUUID(),
        legacyAddress = randomUUID();
      await pool.execute(
        "INSERT INTO users(id,name,username,email,phone) VALUES(?,?,?,?,?)",
        [
          legacyId,
          "Legacy",
          "legacy",
          "legacy@example.invalid",
          "+49 (151) 2345-6789",
        ],
      );
      await pool.execute(
        "INSERT INTO users(id,name,username,email,phone) VALUES(?,?,?,?,?)",
        [
          duplicateId,
          "Duplicate",
          "duplicate",
          "duplicate@example.invalid",
          "0049 151 23456789",
        ],
      );
      await pool.execute(
        "INSERT INTO user_addresses(id,user_id,label,recipient,phone,line1,city,region,postal_code,country,is_default) VALUES(?,?,'Home','Legacy','+4915123456789','Old street','Berlin','Berlin','10115','Germany',TRUE)",
        [legacyAddress, legacyId],
      );
      const config = {
        DB_HOST: "127.0.0.1",
        DB_PORT: 33317,
        DB_USER: "root",
        DB_PASSWORD: options.password,
        DB_NAME: dbName,
        DB_SSL: "false",
        GOOGLE_CLIENT_ID: "local-test",
        SESSION_DAYS: 7,
        OTP_SECRET: "z".repeat(64),
        cookieName: "essra_session",
        adminCookieName: "essra_admin_session",
        production: false,
        localBrowserOrigins: [],
      };
      await t.test(
        "migration blocks conflicts, requires country evidence, preserves legacy IDs and addresses",
        async () => {
          await assert.rejects(migrate(config), /duplicate/);
          const [cols] = await pool.execute(
            "SHOW COLUMNS FROM users LIKE 'internal_notes'",
          );
          assert.equal(cols.length, 0);
          await pool.execute("DELETE FROM users WHERE id=?", [duplicateId]); // Only a fixture created above.
          await pool.execute(
            "INSERT INTO users(id,name,username,email,phone) VALUES(?,?,?,?,?)",
            [
              duplicateId,
              "Unverified",
              "unverified",
              "unverified@example.invalid",
              "015123456780",
            ],
          );
          await assert.rejects(migrate(config), /country_unverified/);
          await pool.execute("UPDATE users SET phone=? WHERE id=?", [
            "+4915123456780",
            duplicateId,
          ]); // Simulate explicit country verification of this fixture.
          await migrate(config);
          const [[legacy]] = await pool.execute(
            "SELECT phone,phone_e164,registration_source FROM users WHERE id=?",
            [legacyId],
          );
          assert.equal(legacy.phone, "+49 (151) 2345-6789");
          assert.equal(legacy.phone_e164, "+4915123456789");
          assert.equal(legacy.registration_source, null);
          const [[address]] = await pool.execute(
            "SELECT * FROM user_addresses WHERE id=?",
            [legacyAddress],
          );
          assert.equal(address.line1, "Old street");
          assert.equal(address.address_type, null);
          assert.equal(address.is_default, 1);
        },
      );
      const adminId = randomUUID(),
        token = "a".repeat(64),
        csrf = "admin-test-csrf";
      await pool.execute("INSERT INTO admin(id,name,email) VALUES(?,?,?)", [
        adminId,
        "Local Admin",
        "essrafoods@gmail.com",
      ]);
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(token), adminId, csrf],
      );
      let googleEmail = "offline@example.invalid";
      const codes = new Map(),
        mailer = {
          configured: true,
          sendSignupCode: async (email, code) => {
            codes.set(email, code);
            return { messageId: "local-only" };
          },
        };
      const app = express();
      app.use(express.json());
      app.use(cookieParser());
      app.use(
        "/admin",
        adminRouter(pool, config, adminMiddleware(pool, config)),
      );
      app.use("/account", accountRouter(pool, authMiddleware(pool, config)));
      app.use(
        "/auth",
        authRouter(pool, config, authMiddleware(pool, config), mailer, {
          verifyGoogleToken: async () => ({
            sub: "google-local",
            email: googleEmail,
            email_verified: true,
              iss: 'https://accounts.google.com', aud: config.GOOGLE_CLIENT_ID, iat: Math.floor(Date.now()/1000)-10, exp: Math.floor(Date.now()/1000)+3600,
            name: "Google User",
          }),
        }),
      );
      app.use(errorHandler);
      server = app.listen(33320, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      const base = "http://127.0.0.1:33320",
        headers = {
          Cookie: `essra_admin_session=${token}`,
          "X-CSRF-Token": csrf,
          "Content-Type": "application/json",
        };
      const send = (path, body, method = "POST", custom = headers) =>
        fetch(base + path, {
          method,
          headers: custom,
          body: JSON.stringify(path==="/auth/signup"?{...body,consentAccepted:true}:path==="/auth/google"?{name:"Website Google Customer",phone:"+4915112345688",consentAccepted:true,...body}:body),
        });
      const detail = async (id) =>
        (
          await (
            await fetch(base + "/admin/customers/" + id, { headers })
          ).json()
        ).data;
      const seed = {
        name: "Offline Customer",
        phone: "9876543210",
        phoneCountry: "IN",
        email: null,
        alternatePhone: "",
        status: "Active",
        notes: "PRIVATE ADMIN NOTE",
      };
      const addr = (type, recipient) => ({
        addressType: type,
        recipient,
        phone: "+919876543210",
        line1: "Local street",
        line2: "",
        landmark: "Near park",
        city: "Tirunelveli",
        region: "Tamil Nadu",
        postalCode: "627011",
        country: "IN",
        isDefault: true,
      });
      let customerId, emailId;
      await t.test(
        "create without email/credentials, create with email, required fields, atomic failure and trusted audit data",
        async () => {
          assert.equal(
            (
              await send("/admin/customers", seed, "POST", {
                "Content-Type": "application/json",
              })
            ).status,
            401,
          );
          assert.equal(
            (
              await send("/admin/customers", seed, "POST", {
                ...headers,
                "X-CSRF-Token": "wrong",
              })
            ).status,
            403,
          );
          assert.equal(
            (await send("/admin/customers", { ...seed, name: "" })).status,
            422,
          );
          assert.equal(
            (await send("/admin/customers", { ...seed, phone: "123" })).status,
            422,
          );
          assert.equal(
            (
              await send("/admin/customers", {
                ...seed,
                createdBy: adminId,
                registrationSource: "Website",
              })
            ).status,
            422,
          );
          const bad = await send("/admin/customers", {
            ...seed,
            addresses: [{ ...addr("Shipping", "Bad"), postalCode: "BAD" }],
          });
          assert.equal(bad.status, 422);
          const [[count]] = await pool.execute(
            "SELECT COUNT(*) total FROM users WHERE phone_e164=?",
            ["+919876543210"],
          );
          assert.equal(Number(count.total), 0);
          const response = await send("/admin/customers", {
            ...seed,
            addresses: [
              addr("Billing", "Billing One"),
              addr("Billing", "Billing Two"),
              addr("Shipping", "Shipping One"),
              addr("Shipping", "Shipping Two"),
            ],
          });
          assert.equal(response.status, 201);
          customerId = (await response.json()).data.id;
          const [[row]] = await pool.execute("SELECT * FROM users WHERE id=?", [
            customerId,
          ]);
          assert.equal(row.email, null);
          assert.equal(row.username, null);
          assert.equal(row.password_hash, null);
          assert.equal(row.google_sub, null);
          assert.equal(row.created_by, adminId);
          assert.equal(row.active, 1);
          assert.equal(row.phone_e164, "+919876543210");
          assert.equal(row.registration_source, "Admin");
          const email = await send("/admin/customers", {
            ...seed,
            phone: "+919876543211",
            email: "offline@example.invalid",
            notes: "",
          });
          assert.equal(email.status, 201);
          emailId = (await email.json()).data.id;
          const data = await detail(customerId);
          assert.equal(data.notes, "PRIVATE ADMIN NOTE");
          assert.equal(data.createdBy, "Local Admin");
          assert.equal(data.customerType, "Offline");
          assert.equal(data.addresses.length, 4);
          for (const type of ["Billing", "Shipping"])
            assert.equal(
              data.addresses.filter(
                (address) => address.addressType === type && address.isDefault,
              ).length,
              1,
            );
        },
      );
      await t.test(
        "normalized lookup, duplicate formatting, concurrent create and edit exclusion",
        async () => {
          const lookup = (
            await (
              await fetch(
                base + "/admin/customers/lookup?phone=98765%2043210&country=IN",
                { headers },
              )
            ).json()
          ).data;
          assert.equal(lookup.customer.id, customerId);
          assert.equal(
            (
              await send("/admin/customers", {
                ...seed,
                phone: "+91 (98765) 43210",
              })
            ).status,
            409,
          );
          const responses = await Promise.all([
            send("/admin/customers", { ...seed, phone: "+919876543212" }),
            send("/admin/customers", { ...seed, phone: "9876543212" }),
          ]);
          assert.deepEqual(
            responses.map((response) => response.status).sort(),
            [201, 409],
          );
          const [[count]] = await pool.execute(
            "SELECT COUNT(*) total FROM users WHERE phone_e164=?",
            ["+919876543212"],
          );
          assert.equal(Number(count.total), 1);
          const excluded = (
            await (
              await fetch(
                base +
                  `/admin/customers/lookup?phone=9876543210&country=IN&excludeId=${customerId}`,
                { headers },
              )
            ).json()
          ).data;
          assert.equal(excluded.customer, null);
          const data = await detail(customerId);
          assert.equal(
            (
              await send(
                "/admin/customers/" + customerId,
                {
                  ...seed,
                  name: "Updated Customer",
                  alternatePhone: "+919876543213",
                  expectedRevision: data.revision,
                },
                "PATCH",
              )
            ).status,
            200,
          );
          assert.equal((await detail(customerId)).name, "Updated Customer");
          assert.equal(
            (
              await send(
                "/admin/customers/" + customerId,
                { ...seed, expectedRevision: data.revision },
                "PATCH",
              )
            ).status,
            409,
          );
          const latest = await detail(customerId);
          assert.equal(
            (
              await send(
                "/admin/customers/" + customerId,
                {
                  ...seed,
                  phone: "+919876543211",
                  expectedRevision: latest.revision,
                },
                "PATCH",
              )
            ).status,
            409,
          );
        },
      );
      await t.test(
        "address updates retain separate defaults and reject another customer address",
        async () => {
          let data = await detail(customerId);
          const billing = data.addresses.find(
            (row) => row.addressType === "Billing" && !row.isDefault,
          );
          const { id, label, ...body } = billing;
          void label;
          assert.equal(
            (
              await send(
                `/admin/customers/${customerId}/addresses/${id}`,
                {
                  address: { ...body, isDefault: true },
                  expectedRevision: data.revision,
                },
                "PATCH",
              )
            ).status,
            200,
          );
          data = await detail(customerId);
          assert.equal(
            data.addresses.find((row) => row.id === id).isDefault,
            true,
          );
          assert.equal(
            data.addresses.filter(
              (row) => row.addressType === "Shipping" && row.isDefault,
            ).length,
            1,
          );
          assert.equal(
            (
              await send(
                `/admin/customers/${emailId}/addresses/${id}`,
                {
                  address: body,
                  expectedRevision: (await detail(emailId)).revision,
                },
                "PATCH",
              )
            ).status,
            404,
          );
        },
      );
      let customerCookie, customerCsrf;
      await t.test(
        "offline access requires verified signup; linking retains ID, notes, source and orders",
        async () => {
          const blockedGoogle = await send(
            "/auth/google",
            { credential: "local-only" },
            "POST",
            { "Content-Type": "application/json" },
          );
          assert.equal(blockedGoogle.status, 202);
          assert.equal((await blockedGoogle.json()).data.purpose, 'google-link');
          assert.equal(blockedGoogle.headers.get('set-cookie'), null);
          await pool.execute(
            "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items) VALUES(?,?,?,'pending','INR',100,'[]')",
            [randomUUID(), emailId, "OFFLINE-PRESERVED"],
          );
          assert.equal(
            (
              await send(
                "/auth/login",
                {
                  username: "offline@example.invalid",
                  password: "long-password-123",
                },
                "POST",
                { "Content-Type": "application/json" },
              )
            ).status,
            401,
          );
          const signup = {
            name: "Website Name",
            phone: "+919876543211",
            email: "offline@example.invalid",
            password: "a-long-valid-password",
            confirmPassword: "a-long-valid-password",
          };
          const start = await send("/auth/signup", signup, "POST", {
            "Content-Type": "application/json",
          });
          assert.equal(start.status, 202);
          const challenge = (await start.json()).data.challengeId;
          const invalid = await send(
            "/auth/signup/verify",
            { challengeId: challenge, otp: "000000" },
            "POST",
            { "Content-Type": "application/json" },
          );
          assert.equal(invalid.status, 400);
          const verified = await send(
            "/auth/signup/verify",
            { challengeId: challenge, otp: codes.get(signup.email) },
            "POST",
            { "Content-Type": "application/json" },
          );
          assert.equal(verified.status, 201);
          const data = (await verified.json()).data;
          assert.equal(data.user.id, emailId);
          customerCookie = verified.headers.get("set-cookie").split(";")[0];
          customerCsrf = data.csrfToken;
          const linked = await detail(emailId);
          assert.equal(linked.registrationSource, "Admin");
          assert.equal(linked.customerType, "Offline");
          assert.equal(linked.hasWebsiteAccess, true);
          const [[orderCount]] = await pool.execute(
            "SELECT COUNT(*) total FROM account_orders WHERE user_id=?",
            [emailId],
          );
          assert.equal(Number(orderCount.total), 1);
          const profile = (
            await (
              await fetch(base + "/account", {
                headers: { Cookie: customerCookie },
              })
            ).json()
          ).data;
          assert.equal(profile.user.id, emailId);
          assert.equal("notes" in profile.user, false);
          assert.equal("internal_notes" in profile.user, false);
          assert.equal("created_by" in profile.user, false);
          assert.equal(
            (
              await send(
                "/admin/customers/" + emailId,
                {
                  ...seed,
                  phone: "+919876543211",
                  email: "changed@example.invalid",
                  expectedRevision: linked.revision,
                },
                "PATCH",
              )
            ).status,
            422,
          );
          const noEmail = await send(
            "/auth/signup",
            { ...signup, phone: "+919876543210", email: "new@example.invalid" },
            "POST",
            { "Content-Type": "application/json" },
          );
          assert.equal(noEmail.status, 202);
          const pending=(await noEmail.json()).data;
          const cannotMerge=await send('/auth/signup/verify',{challengeId:pending.challengeId,otp:codes.get('new@example.invalid')},'POST',{'Content-Type':'application/json'});
          assert.equal(cannotMerge.status,409);
        },
      );
      await t.test(
        "notes remain private and deactivation revokes sessions",
        async () => {
          let data = await detail(emailId);
          assert.equal(
            (
              await send(
                `/admin/customers/${emailId}/notes`,
                { notes: "TOP SECRET NOTE", expectedRevision: data.revision },
                "PATCH",
              )
            ).status,
            200,
          );
          const publicProfile = await (
            await fetch(base + "/account", {
              headers: { Cookie: customerCookie },
            })
          ).text();
          assert.doesNotMatch(
            publicProfile,
            /TOP SECRET|internal_notes|notesUpdatedBy/,
          );
          data = await detail(emailId);
          assert.equal(data.notesUpdatedBy, "Local Admin");
          assert.ok(data.notesUpdatedAt);
          assert.equal(
            (
              await send(
                `/admin/customers/${emailId}/status`,
                { status: "Inactive", expectedRevision: data.revision },
                "PATCH",
              )
            ).status,
            200,
          );
          assert.equal(
            (
              await fetch(base + "/account", {
                headers: { Cookie: customerCookie },
              })
            ).status,
            401,
          );
          const csrfFail = await send(
            `/admin/customers/${emailId}/status`,
            {
              status: "Active",
              expectedRevision: (await detail(emailId)).revision,
            },
            "PATCH",
            { ...headers, "X-CSRF-Token": customerCsrf },
          );
          assert.equal(csrfFail.status, 403);
        },
      );
      await t.test(
        "website shipping defaults do not clear billing defaults and Google authentication still works",
        async () => {
          const webToken = "b".repeat(64);
          await pool.execute(
            "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
            [digest(webToken), customerId, "customer-csrf"],
          );
          const response = await send(
            "/account/addresses",
            {
              label: "Delivery",
              recipient: "Website",
              phone: "+919876543210",
              line1: "New street",
              line2: "",
              city: "City",
              region: "State",
              postalCode: "627011",
              country: "India",
              isDefault: true,
            },
            "POST",
            {
              "Content-Type": "application/json",
              Cookie: `essra_session=${webToken}`,
              "X-CSRF-Token": "customer-csrf",
            },
          );
          assert.equal(response.status, 201);
          const data = await detail(customerId);
          assert.equal(
            data.addresses.filter(
              (row) => row.addressType === "Billing" && row.isDefault,
            ).length,
            1,
          );
          assert.equal(
            data.addresses.filter(
              (row) => row.addressType === "Shipping" && row.isDefault,
            ).length,
            1,
          );
          googleEmail = "google@example.invalid";
          const google = await send(
            "/auth/google",
            { credential: "local-only" },
            "POST",
            { "Content-Type": "application/json" },
          );
          assert.equal(google.status, 200);
        },
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      if (pool) await pool.end();
      if (!/^essra_customer_edit_test_[a-f0-9]{32}$/.test(dbName))
        throw Error("Unsafe test database name");
      await root.query(`DROP DATABASE \`${dbName}\``);
      await root.end();
    }
  },
);
