import { test } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../src/config.js";
import { migrate } from "../../scripts/migrate.js";
import { ensureSchema } from "../../src/schema.js";
import { digest } from "../../src/security.js";
import { createApp } from "../../src/app.js";

test(
  "review approval, isolation, verified purchases, concurrency and authentication on isolated DB",
  { skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1", timeout: 60000 },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
      timezone: "Z",
    };
    const root = await mysql.createConnection(options),
      name = "essra_reviews_" + randomUUID().replaceAll("-", "") + "_test";
    let pool, server;
    try {
      await root.query(
        "CREATE DATABASE `" +
          name +
          "` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
      );
      const config = loadConfig({
        NODE_ENV: "test",
        DB_HOST: options.host,
        DB_PORT: options.port,
        DB_USER: options.user,
        DB_PASSWORD: options.password,
        DB_NAME: name,
        CORS_ORIGINS: "http://localhost",
      });
      await migrate(config);
      pool = mysql.createPool({ ...options, database: name });
      await ensureSchema(pool);
      const user = randomUUID(),
        other = randomUUID(),
        admin = randomUUID(),
        order = randomUUID(),
        token = "a".repeat(64),
        otherToken = "b".repeat(64),
        adminToken = "c".repeat(64),
        csrf = "d".repeat(64),
        adminCsrf = "e".repeat(64);
      for (const [id, label] of [
        [user, "Buyer Person"],
        [other, "private@example.invalid"],
      ])
        await pool.execute("INSERT INTO users(id,name,email) VALUES(?,?,?)", [
          id,
          label,
          id + "@example.invalid",
        ]);
      for (const [id, value] of [
        [user, token],
        [other, otherToken],
      ])
        await pool.execute(
          "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
          [digest(value), id, csrf],
        );
      await pool.execute(
        "INSERT INTO admin(id,name,email) VALUES(?,'Review admin','essrafoods@gmail.com')",
        [admin],
      );
      await pool.execute(
        "INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [digest(adminToken), admin, adminCsrf],
      );
      for (const id of ["review-product", "other-product"])
        await pool.execute(
          "INSERT INTO products(id,slug,name,description,image,price,weight) VALUES(?,?,?,'Fixture','https://example.invalid/image.jpg',10,'500g')",
          [id, id, id],
        );
      await pool.execute(
        "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items) VALUES(?,?,'REVIEW-ORDER','delivered','INR',10,'[]')",
        [order, user],
      );
      await pool.execute(
        "INSERT INTO account_order_items(id,order_id,product_id,product_name,quantity,unit_price) VALUES(?,?,'review-product','Fixture',1,10)",
        [randomUUID(), order],
      );
      server = createApp({ pool, config, logRequests: false }).listen(
        0,
        "127.0.0.1",
      );
      await new Promise((r) => server.once("listening", r));
      const base = "http://127.0.0.1:" + server.address().port + "/api/v1";
      async function req(
        path,
        method = "GET",
        body,
        kind = "public",
        override = {},
      ) {
        const headers = {
          "Content-Type": "application/json",
          ...(kind === "admin"
            ? {
                Cookie: "essra_admin_session=" + adminToken,
                "X-CSRF-Token": adminCsrf,
              }
            : kind === "user" || kind === "other"
              ? {
                  Cookie:
                    "essra_session=" + (kind === "user" ? token : otherToken),
                  "X-CSRF-Token": csrf,
                }
              : {}),
          ...override,
        };
        const r = await fetch(base + path, {
          method,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: r.status, body: await r.json() };
      }
      const submit = "/account/products/review-product/reviews",
        moderate = "/admin/products/review-product/reviews",
        publicPath = "/catalog/products/review-product/reviews";
      await t.test(
        "submission rejects guests, invalid CSRF, spoofed verification and invalid rating",
        async () => {
          assert.equal(
            (
              await req(submit, "POST", {
                rating: 5,
                comment: "An honest review",
              })
            ).status,
            401,
          );
          assert.equal(
            (
              await req(
                submit,
                "POST",
                { rating: 5, comment: "An honest review" },
                "user",
                { "X-CSRF-Token": "bad" },
              )
            ).status,
            403,
          );
          assert.equal(
            (
              await req(
                submit,
                "POST",
                { rating: 5, comment: "An honest review", verifiedBuyer: true },
                "user",
              )
            ).status,
            422,
          );
          assert.equal(
            (
              await req(
                submit,
                "POST",
                { rating: 6, comment: "An honest review" },
                "user",
              )
            ).status,
            422,
          );
        },
      );
      let id, otherId;
      await t.test(
        "one pending review per customer and product; only server establishes verified buyer",
        async () => {
          const responses = await Promise.all([
            req(
              submit,
              "POST",
              { rating: 5, comment: "A genuine product review" },
              "user",
            ),
            req(
              submit,
              "POST",
              { rating: 5, comment: "Concurrent duplicate review" },
              "user",
            ),
          ]);
          assert.deepEqual(responses.map((x) => x.status).sort(), [201, 409]);
          id = responses.find((x) => x.status === 201).body.data.id;
          const r = await req(
            submit,
            "POST",
            { rating: 4, comment: "Another customer review" },
            "other",
          );
          assert.equal(r.status, 201);
          otherId = r.body.data.id;
          const [[otherReview]] = await pool.execute('SELECT author_name FROM product_reviews WHERE id=?',[otherId]);
          assert.equal(otherReview.author_name,'Customer');
          const [[saved]] = await pool.execute(
            "SELECT status,verified_buyer FROM product_reviews WHERE id=?",
            [id],
          );
          assert.equal(saved.status, "Pending");
          assert.equal(saved.verified_buyer, 1);
        },
      );
      await t.test(
        "pending reviews are private and approval is admin-only with CSRF",
        async () => {
          let r = await req(publicPath);
          assert.equal(r.body.data.summary.total, 0);
          assert.equal(r.body.data.items.length, 0);
          assert.equal((await req(moderate)).status, 401);
          assert.equal(
            (await req(moderate, "GET", undefined, "user")).status,
            401,
          );
          r = await req(moderate, "GET", undefined, "admin");
          assert.equal(r.body.data.total, 2);
          assert.equal(
            (
              await req(
                moderate + "/" + id,
                "PATCH",
                { status: "Approved", expectedRevision: 1 },
                "admin",
                { "X-CSRF-Token": "bad" },
              )
            ).status,
            403,
          );
          assert.equal(
            (
              await req(
                "/admin/products/other-product/reviews/" + id,
                "PATCH",
                { status: "Approved", expectedRevision: 1 },
                "admin",
              )
            ).status,
            404,
          );
        },
      );
      await t.test(
        "approval publishes exact product review and aggregate without private identifiers",
        async () => {
          assert.equal(
            (
              await req(
                moderate + "/" + id,
                "PATCH",
                { status: "Approved", expectedRevision: 1 },
                "admin",
              )
            ).status,
            200,
          );
          const r = await req(publicPath);
          const allReviews = await req(moderate,'GET',undefined,'admin');
          assert.equal(allReviews.body.data.total,2);
          assert.ok(allReviews.body.data.items.some(item=>item.id===id&&item.status==='Approved'));
          const pendingReviews = await req(moderate+'?status=Pending','GET',undefined,'admin');
          assert.ok(!pendingReviews.body.data.items.some(item=>item.id===id));
          assert.equal(r.body.data.summary.average, 5);
          assert.equal(r.body.data.summary.verifiedCount, 1);
          assert.equal(r.body.data.summary.distribution[5], 1);
          assert.equal(r.body.data.items[0].authorName, "Buyer");
          assert.equal(r.body.data.items[0].user_id, undefined);
          assert.equal(r.body.data.items[0].status, undefined);
          assert.equal(
            (await req("/catalog/products/other-product/reviews")).body.data
              .items.length,
            0,
          );
          const detail = await req("/catalog/products/review-product");
          assert.equal(detail.body.data.rating, 5);
          assert.equal(detail.body.data.reviewCount, 1);
        },
      );
      await t.test(
        "stale and concurrent moderation cannot overwrite a decision silently",
        async () => {
          assert.equal(
            (
              await req(
                moderate + "/" + id,
                "PATCH",
                { status: "Rejected", expectedRevision: 1 },
                "admin",
              )
            ).status,
            409,
          );
          const results = await Promise.all(
            ["Approved", "Rejected"].map((status) =>
              req(
                moderate + "/" + otherId,
                "PATCH",
                { status, expectedRevision: 1 },
                "admin",
              ),
            ),
          );
          assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
          assert.equal(
            (
              await req(
                moderate + "/" + id,
                "PATCH",
                { status: "Rejected", expectedRevision: 2 },
                "admin",
              )
            ).status,
            200,
          );
          assert.ok(
            !(await req(publicPath)).body.data.items.some((x) => x.id === id),
          );
          const [[events]] = await pool.execute(
            "SELECT COUNT(*) n FROM product_review_events WHERE review_id=?",
            [id],
          );
          assert.equal(events.n, 2);
        },
      );
      await t.test(
        "rate limit, deactivation, expired admin sessions and DB constraints remain enforced",
        async () => {
          for (let i = 0; i < 10; i++)
            await req(
              submit,
              "POST",
              { rating: 0, comment: "Invalid repeated submission" },
              "other",
            );
          assert.equal(
            (
              await req(
                submit,
                "POST",
                { rating: 3, comment: "Further product feedback" },
                "other",
              )
            ).status,
            429,
          );
          await pool.execute("UPDATE users SET active=FALSE WHERE id=?", [
            user,
          ]);
          assert.equal(
            (
              await req(
                "/account/products/other-product/reviews",
                "POST",
                { rating: 3, comment: "Inactive product feedback" },
                "user",
              )
            ).status,
            401,
          );
          await pool.execute("DELETE FROM admin_sessions WHERE admin_id=?", [
            admin,
          ]);
          assert.equal(
            (
              await req(
                moderate + "/" + id,
                "PATCH",
                { status: "Approved", expectedRevision: 3 },
                "admin",
              )
            ).status,
            401,
          );
          await assert.rejects(pool.execute("UPDATE product_reviews SET comment='short' WHERE id=?",[id]));
          await assert.rejects(
            pool.execute("UPDATE product_reviews SET rating=6 WHERE id=?", [
              id,
            ]),
          );
        },
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
      if (pool) await pool.end();
      await root.query("DROP DATABASE `" + name + "`");
      await root.end();
    }
  },
);
