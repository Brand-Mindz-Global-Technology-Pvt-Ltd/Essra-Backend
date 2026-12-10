// Intentionally does not load .env. Every integration test runs on loopback only.
import mysql from "mysql2/promise";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../", import.meta.url));
const name = `essra_suite_${randomUUID().replaceAll("-", "")}_test`;
const options = {
  host: "127.0.0.1",
  port: 33317,
  user: "root",
  password: "essra_local_test_only",
};
const root = await mysql.createConnection(options);
try {
  await root.query(
    `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  const files = (
    await readdir(new URL("../tests/integration/", import.meta.url))
  )
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => `tests/integration/${name}`);
  const env = {
    ...process.env,
    NODE_ENV: "test",
    ESSRA_LOCAL_CUSTOMER_TEST: "1",
    TEST_DB_NAME: name,
    DB_NAME: name,
    DB_HOST: options.host,
    DB_PORT: String(options.port),
    DB_USER: options.user,
    DB_PASSWORD: options.password,
    DB_SSL: "false",
    CORS_ORIGINS: "http://127.0.0.1:5173",
    SMTP_HOST: "",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
    SMTP_FROM: "",
    CONTACT_TO: "",
    GOOGLE_CLIENT_ID: "",
    ADMIN_GOOGLE_CLIENT_ID: "",
  };
  const code = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--test", "--test-concurrency=1", ...files],
      { cwd: directory, env, stdio: "inherit", windowsHide: true },
    );
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
  process.exitCode = code;
} finally {
  if (!/^essra_suite_[a-f0-9]{32}_test$/.test(name))
    throw Error("Unsafe test cleanup");
  await root.query(`DROP DATABASE \`${name}\``);
  await root.end();
}
