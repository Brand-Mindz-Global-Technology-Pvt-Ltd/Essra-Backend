import { test } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import express from "express";
import cookieParser from "cookie-parser";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { migrate } from "../../scripts/migrate.js";
import { migrationChecksum, ensureSchema } from "../../src/schema.js";
import { adminRouter } from "../../src/routes/admin.routes.js";
import { adminMiddleware } from "../../src/routes/adminAuth.routes.js";
import { authMiddleware } from "../../src/routes/auth.routes.js";
import { accountRouter } from "../../src/routes/account.routes.js";
import { digest } from "../../src/security.js";
import { errorHandler } from "../../src/http.js";

test(
  "verified financial ledger, reconciliation and shared Section 1 totals",
  { skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1", timeout: 60000 },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
      timezone: "Z",
      multipleStatements: true,
    };
    const root = await mysql.createConnection(options),
      name = "essra_finance_test_" + randomUUID().replaceAll("-", "");
    let pool, server;
    try {
      await root.query(
        `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
      await root.query(`USE \`${name}\``);
      await root.query(
        "CREATE TABLE schema_migrations(name VARCHAR(200) PRIMARY KEY,checksum CHAR(64) NOT NULL,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
      );
      for (const file of (
        await readdir(new URL("../../migrations/", import.meta.url))
      )
        .filter((x) => /^0(0[1-9]|1[0-7])_/.test(x))
        .sort()) {
        const sql = await readFile(
          new URL("../../migrations/" + file, import.meta.url),
          "utf8",
        );
        await root.query(sql);
        await root.execute(
          "INSERT INTO schema_migrations(name,checksum) VALUES(?,?)",
          [file, migrationChecksum(sql)],
        );
      }
      const historicalCustomer = randomUUID(),
        historical = randomUUID();
      await root.execute(
        "INSERT INTO users(id,name,email,registration_source) VALUES(?,'Historical finance','historical@example.invalid','Admin')",
        [historicalCustomer],
      );
      await root.execute(
        "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,payment_status,order_channel) VALUES(?,?,'HISTORICAL-PAID','delivered','INR',100,'[]','paid','Unverified')",
        [historical, historicalCustomer],
      );
      const [[before]] = await root.query(
        "SELECT * FROM account_orders WHERE id=?",
        [historical],
      );
      const config = {
        DB_HOST: options.host,
        DB_PORT: options.port,
        DB_USER: options.user,
        DB_PASSWORD: options.password,
        DB_NAME: name,
        adminCookieName: "essra_admin_session",
        cookieName: "essra_session",
        production: false,
      };
      await migrate(config);
      await migrate(config);
      pool = mysql.createPool({
        ...options,
        database: name,
        multipleStatements: false,
        connectionLimit: 8,
      });
      const admin = randomUUID(),
        token = "a".repeat(64),
        csrf = "finance-csrf";
      await pool.execute(
        "INSERT INTO admin(id,name,email) VALUES(?,'Finance Reviewer','essrafoods@gmail.com')",
        [admin],
      );
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(token), admin, csrf],
      );
      await pool.execute(
        "INSERT INTO products(id,slug,name,description,image,price,weight) VALUES('finance-rice','finance-rice','Finance Rice','Local fixture','https://example.invalid/rice.jpg',100,'500g')",
      );
      const app = express();
      app.use(express.json());
      app.use(cookieParser());
      app.use(
        "/admin",
        adminRouter(pool, config, adminMiddleware(pool, config)),
      );
      app.use("/account", accountRouter(pool, authMiddleware(pool, config)));
      app.use(errorHandler);
      server = app.listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      const base = "http://127.0.0.1:" + server.address().port,
        headers = {
          Cookie: "essra_admin_session=" + token,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrf,
        };
      const request = async (path, method = "GET", body, h = headers) => {
        const response = await fetch(base + path, {
          method,
          headers: h,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, ...(await response.json()) };
      };
      const get = async (path) => {
        const r = await request(path);
        assert.equal(r.status, 200, path);
        return r.data;
      };
      const createCustomer = async () => {
        const id = randomUUID();
        await pool.execute(
          "INSERT INTO users(id,name,email,registration_source) VALUES(?,'Admin Buyer',?,'Admin')",
          [id, id + "@example.invalid"],
        );
        return id;
      };
      const order = async ({
        currency = "INR",
        known = true,
        customer,
      } = {}) => {
        customer = customer || (await createCustomer());
        const id = randomUUID();
        await pool.execute(
          "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,payment_status,payment_method,order_channel) VALUES(?,?,?,'pending',?,100,'[]','unpaid','cash_on_delivery','Online')",
          [id, customer, "FIN-" + id, currency],
        );
        if (known) {
          const r = await request(
            "/admin/orders/" + id + "/financial-reconciliation",
            "PUT",
            {
              complete: true,
              evidenceReference: "Verified empty initial history",
            },
          );
          assert.equal(r.status, 200);
        }
        return { id, customer, currency };
      };
      const entry = (
        o,
        kind = "Payment",
        amount = "100.00",
        status = "Completed",
        extra = {},
      ) => ({
        reference: "REF-" + randomUUID(),
        kind,
        amount,
        status,
        currency: o.currency,
        transactionAt: "2026-01-01T12:00:00.123Z",
        evidenceReference: "Verified local receipt",
        ...extra,
      });
      const record = async (o, body) => {
        const r = await request(
          "/admin/orders/" + o.id + "/financial-records",
          "POST",
          body,
        );
        assert.equal(r.status, 201, JSON.stringify(r));
        return r.data;
      };
      const summary = (o) => get("/admin/customers/" + o.customer + "/summary");
      const totals = async (o) =>
        (await summary(o)).purchaseTotals.find(
          (x) => x.currency === o.currency,
        );
      await t.test(
        "018 preserves schema-017 history and never backfills cash from status labels",
        async () => {
          const [[after]] = await pool.query(
            "SELECT * FROM account_orders WHERE id=?",
            [historical],
          );
          assert.deepEqual(after, before);
          const x = await totals({
            id: historical,
            customer: historicalCustomer,
            currency: "INR",
          });
          assert.equal(x.amount, null);
          assert.equal(x.grossPaidAmount, null);
          assert.equal(x.refundedAmount, null);
          assert.equal(x.financialDataComplete, false);
          assert.equal(x.verifiedGrossPaidAmount, "0.00");
          const [[n]] = await pool.query(
            "SELECT COUNT(*) n FROM order_financial_records",
          );
          assert.equal(n.n, 0);
          await ensureSchema(pool);
        },
      );
      await t.test(
        "no-order customers have no currency totals; unpaid website/COD checkout is known zero without a fake payment",
        async () => {
          const customer = await createCustomer(),
            empty = await summary({ customer });
          assert.equal(empty.totalOrders, 0);
          assert.deepEqual(empty.purchaseTotals, []);
          assert.deepEqual(empty.refundedAmounts, []);
          const userToken = "b".repeat(64);
          await pool.execute(
            "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
            [digest(userToken), customer, csrf],
          );
          const r = await request(
            "/account/orders",
            "POST",
            {
              requestId: randomUUID(),
              items: [{ productId: "finance-rice", quantity: 1 }],
              delivery: {
                name: "Local Buyer",
                email: "buyer@example.invalid",
                phone: "+919876543210",
                address: "Local street",
                city: "City",
                region: "Region",
                postalCode: "627011",
                country: "India",
              },
            },
            { ...headers, Cookie: "essra_session=" + userToken },
          );
          assert.equal(r.status, 201);
          const o = { id: r.data.id, customer, currency: "INR" };
          const x = await totals(o);
          assert.equal(x.grossPaidAmount, "0.00");
          assert.equal(x.amount, "0.00");
          assert.equal(x.financialDataComplete, true);
          assert.equal(r.data.channel, "Online");
          const [[n]] = await pool.query(
            "SELECT COUNT(*) n FROM order_financial_records WHERE order_id=?",
            [o.id],
          );
          assert.equal(n.n, 0);
          await record(o, entry(o));
          assert.equal((await totals(o)).amount, "100.00"); // actual verified collected COD / website payment
        },
      );
      await t.test(
        "verified paid website order is counted even if a legacy payment label remains unpaid",
        async () => {
          const o = await order();
          await record(o, entry(o));
          const x = await totals(o);
          assert.equal(x.grossPaidAmount, "100.00");
          assert.equal(x.refundedAmount, "0.00");
          assert.equal(x.netSpend, "100.00");
          const [[label]] = await pool.query(
            "SELECT payment_status FROM account_orders WHERE id=?",
            [o.id],
          );
          assert.equal(label.payment_status, "unpaid");
        },
      );
      await t.test(
        "cancelled order without refund retains gross/net and cancelled completed refunds are included",
        async () => {
          const o = await order();
          await record(o, entry(o));
          await pool.execute(
            "UPDATE account_orders SET status='cancelled' WHERE id=?",
            [o.id],
          );
          assert.equal((await totals(o)).netSpend, "100.00");
          await record(o, entry(o, "Refund", "40.00"));
          const x = await totals(o);
          assert.equal(x.grossPaidAmount, "100.00");
          assert.equal(x.refundedAmount, "40.00");
          assert.equal(x.netSpend, "60.00");
          assert.equal((await summary(o)).cancelledOrders, 1);
        },
      );
      await t.test(
        "partial, full and multiple refunds use exact amounts without duplicate deductions",
        async () => {
          const o = await order();
          await record(o, entry(o, "Payment", "60.10"));
          await record(o, entry(o, "Payment", "39.90"));
          const body = entry(o, "Refund", "20.10");
          const first = await record(o, body);
          const retry = await request(
            "/admin/orders/" + o.id + "/financial-records",
            "POST",
            body,
          );
          assert.equal(retry.status, 200);
          assert.equal(retry.data.id, first.id);
          await record(o, entry(o, "Refund", "30.20"));
          assert.equal((await totals(o)).netSpend, "49.70");
          await record(o, entry(o, "Refund", "49.70"));
          assert.equal((await totals(o)).refundedAmount, "100.00");
          assert.equal((await totals(o)).netSpend, "0.00");
        },
      );
      await t.test(
        "pending/failed payments and refunds do not enter completed totals; pending completion is audited once",
        async () => {
          const o = await order();
          const payment = await record(
            o,
            entry(o, "Payment", "100.00", "Pending"),
          );
          await record(o, entry(o, "Payment", "100.00", "Failed"));
          assert.equal((await totals(o)).netSpend, "0.00");
          const finish = {
            status: "Completed",
            transactionAt: "2026-01-02T12:00:00.500Z",
            evidenceReference: "Completed bank receipt",
          };
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records/" + payment.id,
                "PATCH",
                finish,
              )
            ).status,
            200,
          );
          const pending = await record(
            o,
            entry(o, "Refund", "25.00", "Pending"),
          );
          await record(o, entry(o, "Refund", "100.00", "Failed"));
          assert.equal((await totals(o)).netSpend, "100.00");
          for (let i = 0; i < 2; i++)
            assert.equal(
              (
                await request(
                  "/admin/orders/" + o.id + "/financial-records/" + pending.id,
                  "PATCH",
                  finish,
                )
              ).status,
              200,
            );
          assert.equal((await totals(o)).netSpend, "75.00");
          const [audits] = await pool.query(
            "SELECT * FROM order_financial_audit WHERE record_id=?",
            [pending.id],
          );
          assert.equal(audits.length, 2);
          assert.ok(audits.every((x) => x.actor_id === admin));
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records/" + pending.id,
                "PATCH",
                { ...finish, status: "Failed" },
              )
            ).status,
            409,
          );
        },
      );
      await t.test(
        "over-refunds and concurrent refunds cannot exceed collected money",
        async () => {
          const o = await order();
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                entry(o, "Refund", "0.01"),
              )
            ).status,
            409,
          );
          await record(o, entry(o));
          const results = await Promise.all(
            [60, 60].map(() =>
              request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                entry(o, "Refund", "60.00"),
              ),
            ),
          );
          assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
          assert.equal((await totals(o)).netSpend, "40.00");
        },
      );
      await t.test(
        "references are idempotent and conflicting duplicates cannot cross order boundaries",
        async () => {
          const o = await order(),
            body = entry(o);
          const results = await Promise.all([
            request(
              "/admin/orders/" + o.id + "/financial-records",
              "POST",
              body,
            ),
            request(
              "/admin/orders/" + o.id + "/financial-records",
              "POST",
              body,
            ),
          ]);
          assert.deepEqual(results.map((x) => x.status).sort(), [200, 201]);
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                { ...body, amount: "99.00" },
              )
            ).status,
            409,
          );
          const other = await order();
          assert.equal(
            (
              await request(
                "/admin/orders/" + other.id + "/financial-records",
                "POST",
                body,
              )
            ).status,
            409,
          );
          assert.equal((await totals(o)).netSpend, "100.00");
        },
      );
      await t.test(
        "different currencies stay separate and incomplete historical coverage stays unknown",
        async () => {
          const customer = await createCustomer(),
            inr = await order({ customer }),
            eur = await order({ customer, currency: "EUR" }),
            old = await order({ customer, currency: "USD", known: false });
          await record(inr, entry(inr, "Payment", "0.10"));
          await record(inr, entry(inr, "Payment", "0.20"));
          await record(eur, entry(eur, "Payment", "20.00"));
          await record(old, entry(old, "Payment", "50.00"));
          let s = await summary(inr);
          let values = Object.fromEntries(
            s.purchaseTotals.map((x) => [x.currency, x.amount]),
          );
          assert.deepEqual(values, { EUR: "20.00", INR: "0.30", USD: null });
          assert.equal(s.financialInformationAvailable, false);
          assert.equal(
            (
              await request(
                "/admin/orders/" + old.id + "/financial-reconciliation",
                "PUT",
                {
                  complete: true,
                  evidenceReference: "Complete historical bank reconciliation",
                },
              )
            ).status,
            200,
          );
          s = await summary(inr);
          assert.equal(s.financialInformationAvailable, true);
          assert.equal(
            s.purchaseTotals.find((x) => x.currency === "USD").amount,
            "50.00",
          );
          assert.equal(
            (
              await request(
                "/admin/orders/" + old.id + "/financial-reconciliation",
                "PUT",
                {
                  complete: false,
                  evidenceReference: "Reconciliation needs review",
                },
              )
            ).status,
            200,
          );
          assert.equal((await totals(old)).amount, null);
        },
      );
      await t.test(
        "list/profile/export net and refund values agree; channels, invoices and original amounts stay intact",
        async () => {
          const o = await order();
          await record(o, entry(o));
          await record(o, entry(o, "Refund", "12.34"));
          const s = await summary(o),
            list = await get("/admin/customers?search=" + o.customer);
          assert.deepEqual(s.purchaseTotals, list.items[0].purchaseTotals);
          assert.equal(s.purchaseTotals[0].amount, "87.66");
          assert.equal(s.refundedAmounts[0].amount, "12.34");
          assert.equal(
            s.onlineOrders + s.offlineOrders + s.unverifiedOrders,
            s.totalOrders,
          );
          const r = await fetch(
            base + "/admin/customers/export?search=" + o.customer,
            { headers },
          );
          const csv = await r.text();
          assert.equal(r.status, 200);
          assert.match(csv, /INR 87.66/);
          assert.match(csv, /Verified Net Spend/);
          const detail = await get("/admin/orders/" + o.id);
          assert.equal(detail.total, 100);
          assert.equal(detail.channel, "Online");
          assert.equal(detail.invoiceNumber, "INV-FIN-" + o.id);
        },
      );
      await t.test(
        "auth, CSRF, currency, exact decimal and source/actor validation protect financial writes",
        async () => {
          const o = await order(),
            body = entry(o);
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                body,
                { "Content-Type": "application/json" },
              )
            ).status,
            401,
          );
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                body,
                { ...headers, "X-CSRF-Token": "wrong" },
              )
            ).status,
            403,
          );
          for (const amount of [
            "0",
            "-1",
            "1.001",
            "1e2",
            "NaN",
            "9999999999999.00",
          ])
            assert.equal(
              (
                await request(
                  "/admin/orders/" + o.id + "/financial-records",
                  "POST",
                  { ...body, amount },
                )
              ).status,
              422,
              amount,
            );
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                { ...body, currency: "EUR" },
              )
            ).status,
            422,
          );
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                { ...body, source: "Fake", createdBy: admin },
              )
            ).status,
            422,
          );
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-reconciliation",
                "PUT",
                { complete: true, evidenceReference: "" },
              )
            ).status,
            422,
          );
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                { ...body, transactionAt: "2999-01-01T00:00:00Z" },
              )
            ).status,
            422,
          );
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                { ...body, amount: 100 },
              )
            ).status,
            422,
          );
        },
      );
      await t.test(
        "audit failure rolls back the financial record and 018 attempt markers block recovery retries",
        async () => {
          const o = await order();
          await pool.query(
            "CREATE TRIGGER local_financial_audit_failure BEFORE INSERT ON order_financial_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Local audit fault'",
          );
          assert.equal(
            (
              await request(
                "/admin/orders/" + o.id + "/financial-records",
                "POST",
                entry(o),
              )
            ).status,
            500,
          );
          await pool.query("DROP TRIGGER local_financial_audit_failure");
          const [[n]] = await pool.query(
            "SELECT COUNT(*) n FROM order_financial_records WHERE order_id=?",
            [o.id],
          );
          assert.equal(n.n, 0);
          const file = "018_order_financial_records.sql",
            checksum = migrationChecksum(
              await readFile(
                new URL("../../migrations/" + file, import.meta.url),
                "utf8",
              ),
            );
          await pool.execute(
            "INSERT INTO schema_migration_attempts(name,checksum) VALUES(?,?)",
            [file, checksum],
          );
          await assert.rejects(
            migrate(config),
            (error) => error.code === "MIGRATION_RECOVERY_REQUIRED",
          );
          await pool.execute(
            "DELETE FROM schema_migration_attempts WHERE name=?",
            [file],
          );
        },
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
      if (pool) await pool.end();
      if (!/^essra_finance_test_[a-f0-9]{32}$/.test(name))
        throw Error("Unsafe cleanup");
      await root.query(`DROP DATABASE \`${name}\``);
      await root.end();
    }
  },
);
