import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

async function check(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = new URL(
      entry.name + (entry.isDirectory() ? "/" : ""),
      directory,
    );
    if (entry.isDirectory()) await check(file);
    else if (entry.name.endsWith(".js")) {
      const result = spawnSync(
        process.execPath,
        ["--check", fileURLToPath(file)],
        { encoding: "utf8" },
      );
      if (result.status !== 0) {
        process.stderr.write(result.stderr);
        process.exitCode = 1;
      }
    }
  }
}
for (const name of ["src", "scripts", "tests"])
  await check(new URL(`../${name}/`, import.meta.url));
if (!process.exitCode) console.log("JavaScript syntax checks passed.");
