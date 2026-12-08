import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { adminRouter } from "../src/routes/admin.routes.js";
import { errorHandler } from "../src/http.js";
import cookieParser from "cookie-parser";
import { adminMiddleware } from "../src/routes/adminAuth.routes.js";

test("admin reads require an allowed account, validate pagination, and expose no credentials", async (t) => {
  const calls = [];
  const pool = {
    execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("FROM admin_sessions"))
        return [
          [{ id: "admin", email: "essrafoods@gmail.com", csrf_token: "csrf" }],
        ];
      if (sql.includes("COUNT(*)")) return [[{ total: 1 }]];
      return [
        [
          {
            id: "customer",
            name: "Customer",
            email: "customer@example.com",
            phone: "123",
            active: 1,
          },
        ],
      ];
    },
  };
  const app = express();
  const config = { adminCookieName: "essra_admin_session" };
  app.use(cookieParser());
  app.use("/admin", adminRouter(pool, config, adminMiddleware(pool, config)));
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/admin/customers`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal(calls.length, 0);
  const headers = { Cookie: `essra_admin_session=${"a".repeat(64)}` };
  assert.equal((await fetch(url + "?page=-1", { headers })).status, 422);
  const response = await fetch(
    url + "?search=alice&page=2&pageSize=20&status=Active",
    { headers },
  );
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.items[0].status, "Active");
  assert.equal(data.total, 1);
  assert.equal(data.capabilities.delete, false);
  assert.equal("password_hash" in data.items[0], false);
  const listing = calls.find((call) => call.sql.includes("LIMIT 20 OFFSET 20"));
  assert.deepEqual(listing.params, ["alice", "alice", "alice", 1]);
});
