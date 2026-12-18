import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import express from "express";
import cookieParser from "cookie-parser";
import { migrate } from "../../scripts/migrate.js";
import { authMiddleware } from "../../src/routes/auth.routes.js";
import { accountRouter } from "../../src/routes/account.routes.js";
import { adminRouter } from "../../src/routes/admin.routes.js";
import { adminMiddleware } from "../../src/routes/adminAuth.routes.js";
import { digest } from "../../src/security.js";
import { errorHandler } from "../../src/http.js";
test(
  "coupons are admin-managed and atomically redeemed against server-priced eligible products",
  { skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1", timeout: 90000 },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
      timezone: "Z",
    };
    const name = "essra_coupons_" + randomUUID().replaceAll("-", "") + "_test";
    let root, pool, server;
    try {
      root = await mysql.createConnection(options);
      await root.query(
        "CREATE DATABASE `" +
          name +
          "` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
      );
      const config = {
        DB_HOST: options.host,
        DB_PORT: options.port,
        DB_USER: options.user,
        DB_PASSWORD: options.password,
        DB_NAME: name,
        DB_SSL: "false",
        NODE_ENV: "test",
        SESSION_DAYS: 30,
        cookieName: "essra_session",
        adminCookieName: "essra_admin_session",
      };
      await migrate(config);
      pool = mysql.createPool({
        ...options,
        database: name,
        connectionLimit: 8,
      });
      const admin = randomUUID(),
        users = [randomUUID(), randomUUID()],
        adminToken = "a".repeat(64),
        tokens = ["b".repeat(64), "c".repeat(64)],
        csrf = "coupon-test-csrf";
      await pool.execute("INSERT INTO admin(id,name,email) VALUES(?,?,?)", [
        admin,
        "Admin",
        "essrafoods@gmail.com",
      ]);
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(adminToken), admin, csrf],
      );
      for (let i = 0; i < users.length; i++) {
        await pool.execute(
          "INSERT INTO users(id,name,username,email,phone,phone_e164,phone_country) VALUES(?,?,?,?,?,?,'IN')",
          [
            users[i],
            "Customer",
            "customer" + i,
            "customer" + i + "@example.test",
            "+91987654321" + i,
            "+91987654321" + i,
          ],
        );
        await pool.execute(
          "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
          [digest(tokens[i]), users[i], csrf],
        );
      }
      for (const [id, price] of [
        ["a", 100],
        ["b", 200],
      ])
        await pool.execute(
          "INSERT INTO products(id,slug,name,description,image,price,weight) VALUES(?,?,?,?,?,?,?)",
          [
            id,
            id,
            "Product " + id,
            "Description",
            "https://example.com/pack.png",
            price,
            "500g",
          ],
        );
      let failItemWrites = false;
      const transactionalPool = {
        execute: (...args) => pool.execute(...args),
        query: (...args) => pool.query(...args),
        getConnection: async () => {
          const c = await pool.getConnection();
          return {
            beginTransaction: () => c.beginTransaction(),
            commit: () => c.commit(),
            rollback: () => c.rollback(),
            release: () => c.release(),
            execute: (sql, args) => {
              if (
                failItemWrites &&
                sql.startsWith("INSERT INTO account_order_items")
              )
                throw Error("Simulated isolated write failure");
              return c.execute(sql, args);
            },
          };
        },
      };
      const app = express();
      app.use(express.json(), cookieParser());
      app.use(
        "/admin",
        adminRouter(pool, config, adminMiddleware(pool, config)),
      );
      app.use(
        "/account",
        accountRouter(transactionalPool, authMiddleware(pool, config)),
      );
      app.use(errorHandler);
      server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      const base = "http://127.0.0.1:" + server.address().port;
      const headers = (kind) => ({
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        ...(kind === "guest"
          ? {}
          : {
              Cookie:
                kind === "admin"
                  ? "essra_admin_session=" + adminToken
                  : "essra_session=" + tokens[kind || 0],
            }),
      });
      const request = async (
        path,
        body,
        kind = 0,
        method = body ? "POST" : "GET",
      ) => {
        const response = await fetch(base + path, {
          method,
          headers: headers(kind),
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, ...(await response.json()) };
      };
      const rules = (change) => ({
        code: "SAVE10",
        name: "All products",
        discountType: "Percentage",
        discountValue: 10,
        scope: "All",
        ...change,
      });
      const create = async (change) => {
        const response = await request("/admin/offers", rules(change), "admin");
        assert.equal(response.status, 201, JSON.stringify(response.error));
        return response.data.id;
      };
      const items = [
        { productId: "a", quantity: 1 },
        { productId: "b", quantity: 1 },
      ];
      const quote = (code, kind = 0, cart = items) =>
        request(
          "/account/orders/quote",
          { couponCode: code, items: cart },
          kind,
        );
      const delivery = {
        name: "Customer",
        email: "customer@example.test",
        phone: "+919876543210",
        address: "Test street",
        city: "Chennai",
        region: "Tamil Nadu",
        postalCode: "600053",
        country: "IN",
      };
      const order = (code, kind = 0, requestId = randomUUID(), total = 270) =>
        request(
          "/account/orders",
          {
            requestId,
            couponCode: code,
            expectedTotal: total,
            items,
            delivery,
          },
          kind,
        );
      let globalId;
      await t.test(
        "admin-only creation, editable rules and product options",
        async () => {
          assert.equal(
            (await request("/admin/offers", rules({}), "guest")).status,
            401,
          );
          assert.equal((await request("/admin/offers", rules({}))).status, 401);
          globalId = await create({});
          const edited = await request(
            "/admin/offers/" + globalId,
            rules({ name: "Edited all-products offer", revision: 0 }),
            "admin",
            "PATCH",
          );
          assert.equal(edited.status, 200);
          const list = await request("/admin/offers", null, "admin");
          assert.equal(list.data.items[0].code, "SAVE10");
          assert.equal(
            list.data.fields.find((field) => field.name === "productIds")
              .options.length,
            2,
          );
          assert.equal(
            (await request("/admin/offers", rules({}), "admin")).status,
            409,
          );
          assert.equal(
            (
              await request(
                "/admin/offers/" + globalId,
                rules({ revision: 4 }),
                "admin",
                "PATCH",
              )
            ).status,
            409,
          );
        },
      );
      await t.test(
        "quotes use server prices and do not reserve or redeem coupons",
        async () => {
          const quoted = await quote(" save10 ");
          assert.equal(quoted.status, 200);
          assert.equal(quoted.data.subtotal, 300);
          assert.equal(quoted.data.discount, 30);
          assert.equal(quoted.data.total, 270);
          assert.equal(
            (
              await request("/account/orders/quote", {
                couponCode: "SAVE10",
                items: [{ productId: "a", quantity: 1, price: 1 }],
              })
            ).status,
            422,
          );
          const [[count]] = await pool.execute(
            "SELECT COUNT(*) n FROM coupon_redemptions",
          );
          assert.equal(count.n, 0);
          assert.equal((await quote("SAVE10", "guest")).status, 401);
        },
      );
      await t.test(
        "selected products, fixed discounts, caps and minimum spend",
        async () => {
          await create({
            code: "SELECTED",
            scope: "Selected",
            productIds: ["a"],
            discountValue: 50,
          });
          const selected = await quote("SELECTED");
          assert.equal(selected.data.discount, 50);
          assert.equal(selected.data.total, 250);
          assert.equal(
            (await quote("SELECTED", 0, [{ productId: "b", quantity: 1 }]))
              .error.code,
            "COUPON_NOT_APPLICABLE",
          );
          await create({
            code: "FIXED",
            discountType: "Fixed",
            discountValue: 500,
            scope: "Selected",
            productIds: ["a"],
          });
          assert.equal((await quote("FIXED")).data.discount, 100);
          await create({
            code: "CAPPED",
            discountValue: 50,
            maximumDiscount: 20,
          });
          assert.equal((await quote("CAPPED")).data.discount, 20);
          await create({ code: "MINIMUM", minimumSpend: 500 });
          assert.equal((await quote("MINIMUM")).error.code, "COUPON_MINIMUM");
        },
      );
      await t.test(
        "invalid, disabled, expired and future coupons fail closed",
        async () => {
          await create({ code: "INACTIVE", status: "Inactive" });
          await create({ code: "EXPIRED", expiresAt: "2020-01-01T00:00" });
          await create({ code: "FUTURE", startsAt: "2099-01-01T00:00" });
          for (const code of ["UNKNOWN", "INACTIVE", "EXPIRED", "FUTURE"])
            assert.equal((await quote(code)).error.code, "COUPON_UNAVAILABLE");
        },
      );
      await t.test(
        "checkout snapshots net amount, discount and code; retries consume only once",
        async () => {
          const key = randomUUID();
          const placed = await order("SAVE10", 0, key);
          assert.equal(placed.status, 201);
          assert.equal(placed.data.total, 270);
          assert.equal(placed.data.discount, 30);
          const retry = await order("SAVE10", 0, key);
          assert.equal(retry.data.id, placed.data.id);
          const [[saved]] = await pool.execute(
            "SELECT total,subtotal,discount_amount,coupon_code FROM account_orders WHERE id=?",
            [placed.data.id],
          );
          assert.equal(saved.total, "270.00");
          assert.equal(saved.subtotal, "300.00");
          assert.equal(saved.discount_amount, "30.00");
          assert.equal(saved.coupon_code, "SAVE10");
          const [[used]] = await pool.execute(
            "SELECT COUNT(*) n FROM coupon_redemptions WHERE order_id=?",
            [placed.data.id],
          );
          assert.equal(used.n, 1);
          const own = await request("/account/orders/" + placed.data.id);
          assert.equal(own.data.couponCode, "SAVE10");
          assert.equal(own.data.discount, "30.00");
          assert.equal(
            (await request("/account/orders/" + placed.data.id, null, 1))
              .status,
            404,
          );
          assert.equal(
            (await order("SAVE10", 0, randomUUID(), 1)).error.code,
            "PRICE_CHANGED",
          );
        },
      );
      await t.test(
        "coupon is rechecked after quoting and per-customer use caps are enforced",
        async () => {
          const id = await create({ code: "RECHECK", perCustomerLimit: 1 });
          assert.equal((await quote("RECHECK")).status, 200);
          await pool.execute("UPDATE coupons SET active=FALSE WHERE id=?", [
            id,
          ]);
          assert.equal(
            (await order("RECHECK")).error.code,
            "COUPON_UNAVAILABLE",
          );
          await pool.execute("UPDATE coupons SET active=TRUE WHERE id=?", [id]);
          assert.equal((await order("RECHECK")).status, 201);
          assert.equal((await order("RECHECK")).error.code, "COUPON_LIMIT");
          assert.equal((await quote("RECHECK", 1)).status, 200);
        },
      );
      await t.test(
        "concurrent customers cannot oversubscribe the final global use",
        async () => {
          await create({ code: "LASTUSE", usageLimit: 1 });
          const responses = await Promise.all([
            order("LASTUSE", 0),
            order("LASTUSE", 1),
          ]);
          assert.deepEqual(
            responses.map((response) => response.status).sort(),
            [201, 422],
          );
          const [[used]] = await pool.execute(
            "SELECT COUNT(*) n FROM coupon_redemptions r JOIN coupons c ON c.id=r.coupon_id WHERE c.code='LASTUSE'",
          );
          assert.equal(used.n, 1);
        },
      );
      await t.test(
        "failed order writes roll back coupon counter, redemption and order snapshot together",
        async () => {
          const id = await create({ code: "ROLLBACK", usageLimit: 1 });
          const key = randomUUID();
          failItemWrites = true;
          try {
            assert.equal((await order("ROLLBACK", 0, key)).status, 500);
          } finally {
            failItemWrites = false;
          }
          const [[counter]] = await pool.execute(
            "SELECT redeemed_count FROM coupons WHERE id=?",
            [id],
          );
          assert.equal(counter.redeemed_count, 0);
          const [[redemptions]] = await pool.execute(
            "SELECT COUNT(*) n FROM coupon_redemptions WHERE coupon_id=?",
            [id],
          );
          assert.equal(redemptions.n, 0);
          const [[orders]] = await pool.execute(
            "SELECT COUNT(*) n FROM account_orders WHERE order_number=?",
            ["ESSRA-" + key],
          );
          assert.equal(orders.n, 0);
          assert.equal((await order("ROLLBACK", 0, key)).status, 201);
        },
      );
      await t.test(
        "session failure or revoked access cannot consume coupon usage",
        async () => {
          await pool.execute("UPDATE users SET active=FALSE WHERE id=?", [
            users[1],
          ]);
          assert.equal((await quote("SAVE10", 1)).status, 401);
          assert.equal((await order("SAVE10", 1)).status, 401);
          const invalid = await fetch(base + "/account/orders/quote", {
            method: "POST",
            headers: { ...headers(0), "X-CSRF-Token": "wrong" },
            body: JSON.stringify({ couponCode: "SAVE10", items }),
          });
          assert.equal(invalid.status, 403);
        },
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      if (pool) await pool.end();
      if (root) {
        if (!/^essra_coupons_[a-f0-9]{32}_test$/.test(name))
          throw Error("Unsafe cleanup");
        await root.query("DROP DATABASE `" + name + "`");
        await root.end();
      }
    }
  },
);
