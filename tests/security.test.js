import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hashPassword,
  verifyPassword,
  digest,
  newToken,
  safeEqual,
} from "../src/security.js";
import { loadConfig } from "../src/config.js";
import { transaction, assertMySql } from "../src/db.js";
import { createDatabase } from "../src/database.js";

test("passwords use salted derivation and invalid credentials fail", async () => {
  const password = "long test passphrase";
  const first = await hashPassword(password),
    second = await hashPassword(password);
  assert.notEqual(first, second);
  assert.ok(!first.includes(password));
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword("wrong password", first), false);
  assert.equal(await verifyPassword(password, null), false);
  assert.equal(await verifyPassword(password, "malformed"), false);
});
test("session tokens and constant-time equality", () => {
  assert.equal(newToken().length, 64);
  assert.notEqual(newToken(), newToken());
  assert.equal(digest("secret").length, 64);
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "ab"), false);
});

test("database version checks support Hostinger MariaDB and reject old engines", async () => {
  const connection = (version) => ({ query: async () => [[{ version }]] });
  await assertMySql(connection("8.4.7"));
  await assertMySql(connection("8.0.16"));
  await assert.rejects(assertMySql(connection("8.0.15")), /MySQL/);
  await assertMySql(connection("10.11.16-MariaDB"));
  await assertMySql(connection("5.5.5-10.11.16-MariaDB"));
  await assert.rejects(assertMySql(connection("10.5.0-MariaDB")), /MariaDB/);
});
test("configuration validates secrets without exposing their contents", () => {
  const base = {
    DB_NAME: "essra",
    DB_USER: "app",
    DB_PASSWORD: "test-password",
    CORS_ORIGINS: "http://localhost:5173",
  };
  assert.equal(loadConfig(base).PORT, 4000);
  assert.throws(
    () => loadConfig({ ...base, DB_NAME: "secret;DROP" }),
    (error) => !error.message.includes("secret;DROP"),
  );
  assert.throws(() => loadConfig({ ...base, CORS_ORIGINS: "*" }));
  assert.throws(() => loadConfig({ ...base, NODE_ENV: "production" }), /HTTPS/);
  assert.equal(
    loadConfig({
      ...base,
      NODE_ENV: "production",
      CORS_ORIGINS: "https://shop.example.com",
    }).cookieName,
    "__Host-essra_session",
  );
});

test("local API can report database unavailability without fabricating accounts", async () => {
  const env = {
    NODE_ENV: "development",
    CORS_ORIGINS: "http://localhost:5173",
  };
  assert.throws(() => loadConfig(env), /DB_NAME/);
  const config = loadConfig(env, { allowUnconfiguredDatabase: true });
  assert.equal(config.databaseConfigured, false);
  const database = createDatabase(config);
  await assert.rejects(
    database.execute("SELECT 1"),
    (error) => error.status === 503 && error.code === "DATABASE_NOT_CONFIGURED",
  );
  await database.end();
  assert.throws(
    () =>
      loadConfig(
        { NODE_ENV: "production", CORS_ORIGINS: "https://shop.example.com" },
        { allowUnconfiguredDatabase: true },
      ),
    /DB_NAME/,
  );
});
test("transaction commits or rolls back and always releases its connection", async () => {
  const events = [];
  const connection = Object.fromEntries(
    ["beginTransaction", "commit", "rollback", "release"].map((name) => [
      name,
      () => {
        events.push(name);
      },
    ]),
  );
  const pool = { getConnection: async () => connection };
  assert.equal(await transaction(pool, async () => 42), 42);
  assert.deepEqual(events, ["beginTransaction", "commit", "release"]);
  events.length = 0;
  await assert.rejects(
    transaction(pool, async () => {
      throw new Error("failure");
    }),
    /failure/,
  );
  assert.deepEqual(events, ["beginTransaction", "rollback", "release"]);
});

test("deadlocked transactions are rolled back and retried within a bounded limit", async () => {
  const events = [];
  const connection = Object.fromEntries(
    ["beginTransaction", "commit", "rollback", "release"].map((name) => [
      name,
      () => events.push(name),
    ]),
  );
  const pool = { getConnection: async () => connection };
  let attempts = 0;
  assert.equal(
    await transaction(pool, async () => {
      attempts += 1;
      if (attempts === 1)
        throw Object.assign(new Error("deadlock"), {
          code: "ER_LOCK_DEADLOCK",
        });
      return "committed";
    }),
    "committed",
  );
  assert.equal(attempts, 2);
  assert.deepEqual(events, [
    "beginTransaction",
    "rollback",
    "release",
    "beginTransaction",
    "commit",
    "release",
  ]);
});

test("MariaDB snapshot conflicts restart the whole transaction and retain the three-attempt bound", async () => {
  for (const failures of [2, 3]) {
    let attempts = 0, commits = 0, rollbacks = 0, releases = 0;
    const pool = { getConnection: async () => ({ beginTransaction: async () => {}, commit: async () => { commits++; }, rollback: async () => { rollbacks++; }, release: () => { releases++; } }) };
    const run = () => transaction(pool, async () => { attempts++; if (attempts <= failures) throw Object.assign(new Error("isolated snapshot conflict"), { code: "ER_CHECKREAD" }); return "current committed state"; });
    if (failures === 2) assert.equal(await run(), "current committed state");
    else await assert.rejects(run, error => error.code === "ER_CHECKREAD");
    assert.equal(attempts, 3);
    assert.equal(rollbacks, failures);
    assert.equal(commits, failures === 2 ? 1 : 0);
    assert.equal(releases, 3);
  }
});
