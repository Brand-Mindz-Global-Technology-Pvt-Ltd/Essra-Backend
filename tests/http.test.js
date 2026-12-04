import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { digest } from "../src/security.js";

test("HTTP boundaries reject bad origins, input, unauthenticated account access and CSRF", async (t) => {
  const config = loadConfig({
    NODE_ENV: "test",
    DB_NAME: "essra_test",
    DB_USER: "app",
    DB_PASSWORD: "test",
    CORS_ORIGINS: "http://localhost:5173",
  });
  const calls = [],
    token = "a".repeat(64),
    csrf = "b".repeat(64);
  const pool = {
    execute: async (sql, values) => {
      calls.push({ sql, values });
      if (sql.includes("FROM sessions"))
        return [
          [
            {
              id: "user-id",
              name: "Customer",
              csrf_token: csrf,
              token_hash: digest(token),
            },
          ],
        ];
      if (sql.includes("FROM users WHERE email")) return [[]];

      return [[]];
    },
  };
  const server = createApp({ pool, config, logRequests: false }).listen(
    0,
    "127.0.0.1",
  );
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const url = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options = {}) => fetch(url + path, options);
  assert.equal((await request("/health/live")).status, 200);
  assert.equal((await request("/health/ready")).status, 200);
  const originDenied = await request("/health/live", {
    headers: { Origin: "https://untrusted.example" },
  });
  assert.equal(originDenied.status, 403);
  assert.equal((await originDenied.json()).error.code, "ORIGIN_DENIED");
  const publicResponse = await request("/health/live", {
    headers: { Origin: "http://localhost:5173" },
  });
  assert.equal(
    publicResponse.headers.get("access-control-allow-origin"),
    "http://localhost:5173",
  );
  assert.equal(publicResponse.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await request("/api/v1/auth/me")).status, 401);
  assert.equal(
    (
      await request("/api/v1/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
    ).status,
    422,
  );
  assert.equal(
    (await request("/api/v1/auth/login", { method: "POST", body: "{}" }))
      .status,
    415,
  );
  assert.equal(
    (
      await request("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{broken",
      })
    ).status,
    400,
  );
  for (const path of [
    "/products",
    "/categories",
    "/cart",
    "/wishlist",
    "/orders",
    "/content/offer",
  ]) {
    assert.equal((await request("/api/v1" + path)).status, 404);
  }
  assert.equal((await request("/api/v1/unknown")).status, 404);
  assert.equal((await request("/api/v1/admin/customers")).status, 401);
  assert.equal((await request("/api/v1/admin/dashboard")).status, 401);
  const cookie = `${config.cookieName}=${token}`;
  assert.equal(
    (
      await request("/api/v1/auth/logout", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request("/api/v1/auth/logout", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "X-CSRF-Token": csrf,
          "Content-Type": "application/json",
        },
      })
    ).status,
    204,
  );
  const google = await request("/api/v1/auth/google", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ credential: "not-real" }),
  });
  assert.equal(google.status, 503);
  assert.equal((await google.json()).error.code, "GOOGLE_NOT_CONFIGURED");
  const session = await (
    await request("/api/v1/auth/me", { headers: { Cookie: cookie } })
  ).json();
  assert.equal(session.data.csrfToken, csrf);
  assert.equal(JSON.stringify(session).includes("token_hash"), false);
  assert.ok(!calls.some((call) => call.sql.includes("INSERT INTO users")));
});
