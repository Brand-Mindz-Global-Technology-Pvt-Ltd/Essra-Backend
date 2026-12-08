import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import cookieParser from "cookie-parser";
import {
  adminAuthRouter,
  adminMiddleware,
} from "../src/routes/adminAuth.routes.js";
import { errorHandler } from "../src/http.js";

test("admin Google login requires manual provisioning and never uses customer sessions", async (t) => {
  const admin = {
    id: "admin-id",
    name: "Administrator",
    email: "essrafoods@gmail.com",
    google_sub: null,
    active: 1,
  };
  let session,
    payload = { email: admin.email, email_verified: true, sub: "google-123" };
  const config = {
    ADMIN_GOOGLE_CLIENT_ID: "test.apps.googleusercontent.com",
    adminCookieName: "__Host-essra_admin_session",
    production: true,
    SESSION_DAYS: 7,
  };
  const execute = async (sql, params = []) => {
    assert.doesNotMatch(sql, /\busers\b|\bFROM sessions\b|\bINTO sessions\b/);
    if (sql.includes("FROM admin WHERE email"))
      return [params[0] === admin.email ? [admin] : []];
    if (sql.startsWith("UPDATE admin SET")) admin.google_sub = params[0];
    if (sql.startsWith("INSERT INTO admin_sessions"))
      session = { hash: params[0], admin_id: params[1], csrf_token: params[2] };
    if (sql.includes("SELECT a.id"))
      return [
        session && params[0] === session.hash
          ? [{ ...admin, csrf_token: session.csrf_token }]
          : [],
      ];
    if (sql.startsWith("DELETE FROM admin_sessions WHERE token_hash"))
      session = null;
    return [[]];
  };
  const connection = {
    execute,
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release() {},
  };
  const pool = { execute, getConnection: async () => connection };
  const app = express();
  app.use(express.json(), cookieParser());
  app.use(
    "/auth",
    adminAuthRouter(pool, config, adminMiddleware(pool, config), {
      verifyGoogle: async () => payload,
    }),
  );
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/auth`;
  const google = () =>
    fetch(base + "/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: "test-token" }),
    });
  assert.equal(
    (
      await fetch(base + "/me", {
        headers: { Cookie: `essra_session=${"a".repeat(64)}` },
      })
    ).status,
    401,
  );
  payload = { ...payload, email: "not-provisioned@gmail.com" };
  assert.equal((await google()).status, 403);
  assert.equal(session, undefined);
  payload = { ...payload, email: admin.email, email_verified: false };
  assert.equal((await google()).status, 401);
  payload.email_verified = true;
  const result = await google();
  assert.equal(result.status, 200);
  const cookie = result.headers.get("set-cookie");
  assert.match(cookie, /__Host-essra_admin_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  const body = await result.json();
  assert.equal(body.data.admin.email, admin.email);
  assert.equal("google_sub" in body.data.admin, false);
  assert.equal(admin.google_sub, "google-123");
  const headers = { Cookie: cookie.split(";")[0] };
  assert.equal((await fetch(base + "/me", { headers })).status, 200);
  admin.email = "other-provisioned@gmail.com";
  payload.email = admin.email;
  assert.equal((await google()).status, 403);
  assert.equal((await fetch(base + "/me", { headers })).status, 401);
  admin.email = "essrafoods@gmail.com";
  payload.email = admin.email;
  payload.sub = "different-identity";
  assert.equal((await google()).status, 403);
  assert.equal(
    (await fetch(base + "/logout", { method: "POST", headers })).status,
    403,
  );
  assert.equal(
    (
      await fetch(base + "/logout", {
        method: "POST",
        headers: { ...headers, "X-CSRF-Token": body.data.csrfToken },
      })
    ).status,
    204,
  );
  assert.equal((await fetch(base + "/me", { headers })).status, 401);
  config.ADMIN_GOOGLE_CLIENT_ID = "";
  assert.equal((await google()).status, 503);
});
