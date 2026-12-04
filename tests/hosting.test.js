import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const environment = {
  NODE_ENV: "production",
  DB_NAME: "essra_test",
  DB_USER: "test",
  DB_PASSWORD: "test-only",
  CORS_ORIGINS: "https://essrafoods.com,https://www.essrafoods.com",
};

test("production uses a reachable hosting listener and secure cookies", () => {
  const config = loadConfig(environment);
  assert.equal(config.HOST, "0.0.0.0");
  assert.equal(config.PORT, 3000);
  assert.equal(config.cookieName, "__Host-essra_session");
  assert.equal(config.production, true);
});

test("platform listener overrides are respected and unsafe origins still fail", () => {
  const config = loadConfig({ ...environment, HOST: "127.0.0.1", PORT: "8080" });
  assert.equal(config.PORT, 8080);
  assert.equal(config.HOST, "127.0.0.1");
  assert.throws(() => loadConfig({ ...environment, PORT: "invalid" }), /PORT/);
  assert.throws(() => loadConfig({ ...environment, CORS_ORIGINS: "http://essrafoods.com" }), /HTTPS/);
});

test("the declared hosting entry calls listen without waiting for database or SMTP", async () => {
  const root = new URL("../", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  assert.equal(manifest.main, "src/server.js");
  // Intercept only the network bind: execute all real startup imports/config.
  const source = `
    import { Server } from 'node:http';
    Server.prototype.listen = function () {
      process.stdout.write('LISTEN_CALLED');
      process.exit(0);
    };
    await import(${JSON.stringify(`./${manifest.main}`)});
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source], {
    cwd: fileURLToPath(root),
    env: {
      ...process.env,
      ...environment,
      DB_HOST: "unreachable.example.invalid",
      HOST: "0.0.0.0",
      PORT: "3000",
    },
    windowsHide: true,
  });
  let output = "", errors = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { errors += data; });
  const timer = setTimeout(() => child.kill(), 3000);
  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(exitCode, 0, `Entry failed or exceeded the 3-second startup limit: ${errors}`);
    assert.equal(output, "LISTEN_CALLED");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
});
