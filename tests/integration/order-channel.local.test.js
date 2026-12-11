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
import { accountRouter } from "../../src/routes/account.routes.js";
import { authMiddleware } from "../../src/routes/auth.routes.js";
import { digest } from "../../src/security.js";
import { errorHandler } from "../../src/http.js";
import { orderChannelFor } from "../../src/orderChannel.js";

test(
  "persisted order channels follow creation workflow and preserve historical and financial data",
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
      name = "essra_channel_test_" + randomUUID().replaceAll("-", "");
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
        .filter((x) => /^0(0[1-9]|1[0-6])_/.test(x))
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
      const buyer = randomUUID(),
        other = randomUUID(),
        legacy = randomUUID();
      await root.execute(
        "INSERT INTO users(id,name,email,phone,phone_e164,registration_source,internal_notes) VALUES(?,'Admin Buyer','buyer@example.invalid','+919876543210','+919876543210','Admin','PRIVATE CHANNEL NOTE')",
        [buyer],
      );
      await root.execute(
        "INSERT INTO users(id,name,email,registration_source) VALUES(?,'Other','other@example.invalid','Website')",
        [other],
      );
      await root.execute(
        "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,subtotal,items,payment_status,payment_method) VALUES(?,?,'ESSRA-historical-prefix','delivered','INR',25,25,'[]','paid','cash_on_delivery')",
        [legacy, buyer],
      );
      await root.execute(
        "INSERT INTO account_order_items(id,order_id,product_name,quantity,unit_price) VALUES(?,?,'Saved snapshot',1,25)",
        [randomUUID(), legacy],
      );
      const [[before]] = await root.query(
        "SELECT * FROM account_orders WHERE id=?",
        [legacy],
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
        production: false,
      };
      await migrate(config);
      await migrate(config);
      pool = mysql.createPool({
        ...options,
        multipleStatements: false,
        database: name,
        connectionLimit: 6,
      });
      const admin = randomUUID(),
        adminToken = "a".repeat(64),
        customerToken = "b".repeat(64),
        csrf = "channel-csrf";
      await pool.execute(
        "INSERT INTO admin(id,name,email) VALUES(?,'Channel Admin','essrafoods@gmail.com')",
        [admin],
      );
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(adminToken), admin, csrf],
      );
      await pool.execute(
        "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(customerToken), buyer, csrf],
      );
      await pool.execute(
        "INSERT INTO products(id,slug,name,description,image,price,weight) VALUES('channel-product','channel-product','Channel Rice','Local test','https://example.invalid/rice.jpg',100,'500g')",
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
      const base = "http://127.0.0.1:" + server.address().port;
      const headers = {
        Cookie: "essra_admin_session=" + adminToken,
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
      };
      const webHeaders = {
        ...headers,
        Cookie: "essra_session=" + customerToken,
      };
      async function get(path, h = headers) {
        const r = await fetch(base + path, { headers: h });
        assert.equal(r.status, 200, path);
        return (await r.json()).data;
      }
      let websiteOrder, offlineOrder;
      const body = {
        requestId: randomUUID(),
        items: [{ productId: "channel-product", quantity: 1 }],
        delivery: {
          name: "Delivery name",
          email: "delivery@example.invalid",
          phone: "+919876543210",
          address: "Local street",
          city: "City",
          region: "Tamil Nadu",
          postalCode: "627011",
          country: "India",
        },
      };
      const post = (input, h = webHeaders) =>
        fetch(base + "/account/orders", {
          method: "POST",
          headers: h,
          body: JSON.stringify(input),
        });
      await t.test(
        "017 upgrades existing orders without inferring origin or changing their snapshots",
        async () => {
          const [[after]] = await pool.query(
            "SELECT * FROM account_orders WHERE id=?",
            [legacy],
          );
          assert.equal(after.order_channel, "Unverified");
          delete after.order_channel;
          assert.deepEqual(after, before);
          const detail = await get("/admin/orders/" + legacy);
          assert.equal(detail.channel, "Unverified");
          assert.equal(detail.items[0].name, "Saved snapshot");
          assert.equal(detail.invoiceNumber, "INV-ESSRA-historical-prefix");
          const [indexes] = await pool.query("SHOW INDEX FROM account_orders");
          assert(
            indexes.some((x) => x.Key_name === "account_orders_channel_date"),
          );
          assert(
            indexes.some(
              (x) => x.Key_name === "account_orders_customer_channel",
            ),
          );
        },
      );
      await t.test(
        "website COD for an Admin customer is Online and idempotent; clients cannot override it",
        async () => {
          assert.equal(
            (await post(body, { "Content-Type": "application/json" })).status,
            401,
          );
          for (const field of ["channel", "order_channel", "orderSource"])
            assert.equal(
              (await post({ ...body, [field]: "Offline" })).status,
              422,
            );
          const r = await post(body);
          assert.equal(r.status, 201);
          websiteOrder = (await r.json()).data;
          assert.equal(websiteOrder.channel, "Online");
          assert.equal(websiteOrder.orderSource, "Website");
          assert.equal(
            (await (await post(body)).json()).data.id,
            websiteOrder.id,
          );
          const [[row]] = await pool.query(
            "SELECT order_channel,payment_method,user_id FROM account_orders WHERE id=?",
            [websiteOrder.id],
          );
          assert.deepEqual(row, {
            order_channel: "Online",
            payment_method: "cash_on_delivery",
            user_id: buyer,
          });
          const customer = await get("/admin/customers/" + buyer);
          assert.equal(customer.customerType, "Offline");
          assert.equal(customer.registrationSource, "Admin");
          const history = await get("/account/orders", webHeaders);
          assert.equal(
            history.items.find((x) => x.id === websiteOrder.id).channel,
            "Online",
          );
          assert.equal(
            (await get("/account/orders/" + websiteOrder.id, webHeaders))
              .channel,
            "Online",
          );
          assert.doesNotMatch(JSON.stringify(history), /PRIVATE CHANNEL NOTE/);
        },
      );
      await t.test(
        "reserved future Admin workflow, constraints and immutable lifecycle classification",
        async () => {
          offlineOrder = randomUUID();
          await pool.execute(
            "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,payment_status,order_channel) VALUES(?,?,'ADMIN-FIXTURE','pending','INR',50,'[]','unpaid',?)",
            [offlineOrder, buyer, orderChannelFor("admin-order")],
          );
          await pool.execute(
            "UPDATE account_orders SET status='shipped',payment_status='paid' WHERE id=?",
            [websiteOrder.id],
          );
          await assert.rejects(
            pool.execute(
              "UPDATE account_orders SET order_channel='Offline' WHERE id=?",
              [websiteOrder.id],
            ),
            (e) => e.sqlState === "45000",
          );
          await assert.rejects(
            pool.execute(
              "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,order_channel) VALUES(?,?,'BAD','pending','INR',1,'[]','Bogus')",
              [randomUUID(), buyer],
            ),
          );
          await pool.execute(
            "UPDATE account_orders SET payment_status='unpaid' WHERE id=?",
            [websiteOrder.id],
          );
          assert.equal(
            (await get("/admin/orders/" + offlineOrder)).channelLabel,
            "Offline / Admin",
          );
          assert.equal(
            (
              await fetch(base + "/admin/orders", {
                method: "POST",
                headers,
                body: "{}",
              })
            ).status,
            404,
          );
        },
      );
      await t.test(
        "admin channel filters combine with status/search, pagination and reject invalid filters",
        async () => {
          for (const channel of ["Online", "Offline", "Unverified"]) {
            const list = await get(
              "/admin/orders?channel=" + channel + "&pageSize=1",
            );
            assert.equal(list.total, 1);
            assert.equal(list.items[0].channel, channel);
            assert.equal(list.items.length, 1);
          }
          const list = await get(
            "/admin/orders?channel=Online&search=ESSRA&status=shipped&pageSize=1",
          );
          assert.equal(list.total, 1);
          assert.equal(list.items[0].id, websiteOrder.id);
          assert.equal(
            (await get("/admin/orders?channel=Online&page=2&pageSize=1")).items
              .length,
            0,
          );
          assert.equal(
            (await get("/admin/orders?channel=Offline&status=shipped")).total,
            0,
          );
          assert.equal(
            (await fetch(base + "/admin/orders?channel=Invalid", { headers }))
              .status,
            422,
          );
          assert.equal(
            (await fetch(base + "/admin/orders?channel=Online")).status,
            401,
          );
        },
      );
      await t.test(
        "customer channel counts partition total orders and preserve purchase and refund policy",
        async () => {
          await pool.execute(
            "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,order_channel) VALUES(?,?,'EXCLUDED-TEST','test','INR',500,'[]','Offline')",
            [randomUUID(), buyer],
          );
          const summary = await get("/admin/customers/" + buyer + "/summary");
          assert.equal(summary.totalOrders, 3);
          assert.equal(summary.onlineOrders, 1);
          assert.equal(summary.offlineOrders, 1);
          assert.equal(summary.unverifiedOrders, 1);
          assert.equal(
            summary.totalOrders,
            summary.onlineOrders +
              summary.offlineOrders +
              summary.unverifiedOrders,
          );
          assert.equal(summary.purchaseTotals[0].currency, 'INR');
          assert.equal(summary.purchaseTotals[0].amount, null);
          assert.equal(summary.purchaseTotals[0].financialDataComplete, false);
          assert.equal(summary.refundedAmounts[0].amount, null);
          const empty = await get("/admin/customers/" + other + "/summary");
          assert.equal(empty.totalOrders, 0);
          assert.equal(empty.unverifiedOrders, 0);
          assert.equal(empty.onlineOrders + empty.offlineOrders, 0);
          const history = await get("/admin/customers/" + buyer + "/orders");
          assert.equal(history.total, 3);
          assert.deepEqual(
            new Set(history.items.map((x) => x.channel)),
            new Set(["Online", "Offline", "Unverified"]),
          );
          assert.equal(
            (
              await fetch(
                base +
                  "/admin/customers/" +
                  other +
                  "/orders/" +
                  websiteOrder.id,
                { headers },
              )
            ).status,
            404,
          );
          assert.equal(
            (
              await get(
                "/admin/customers/" + buyer + "/orders/" + websiteOrder.id,
              )
            ).channel,
            "Online",
          );
        },
      );
      await t.test('017 schema validation and attempt markers prevent unsafe migration retries', async () => {
        await ensureSchema(pool);
        const file = '017_order_channel.sql';
        const checksum = migrationChecksum(await readFile(new URL('../../migrations/' + file, import.meta.url), 'utf8'));
        await pool.execute('INSERT INTO schema_migration_attempts(name,checksum) VALUES(?,?)', [file, checksum]);
        await assert.rejects(migrate(config), error => error.code === 'MIGRATION_RECOVERY_REQUIRED');
        const [attempts] = await pool.execute('SELECT name FROM schema_migration_attempts');
        assert.equal(attempts.length, 1);
        // Isolated fixture cleanup, never production migration recovery.
        await pool.execute('DELETE FROM schema_migration_attempts WHERE name=?', [file]);
      });
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
      if (pool) await pool.end();
      if (!/^essra_channel_test_[a-f0-9]{32}$/.test(name))
        throw Error("Unsafe cleanup");
      await root.query(`DROP DATABASE \`${name}\``);
      await root.end();
    }
  },
);
