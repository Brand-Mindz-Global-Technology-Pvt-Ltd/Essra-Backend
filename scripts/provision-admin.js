import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/database.js";
import { isAllowedAdminEmail } from "../src/adminAccess.js";

const { values } = parseArgs({
  options: { email: { type: "string" }, name: { type: "string" } },
});
const input = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .max(254)
      .transform((value) => value.toLowerCase()),
    name: z.string().trim().min(1).max(100),
  })
  .parse(values);
if (!isAllowedAdminEmail(input.email))
  throw new Error("Only essrafoods@gmail.com may be provisioned for admin access.");
const db = createDatabase(loadConfig());
try {
  const [rows] = await db.execute("SELECT id FROM admin WHERE email=?", [
    input.email,
  ]);
  if (rows.length)
    console.log(
      "Admin record already exists; existing permissions were preserved.",
    );
  else {
    await db.execute("INSERT INTO admin(id,name,email) VALUES(?,?,?)", [
      randomUUID(),
      input.name,
      input.email,
    ]);
    console.log(
      "Admin record provisioned. Google sign-in requires its configured Web Client ID.",
    );
  }
} finally {
  await db.end();
}
