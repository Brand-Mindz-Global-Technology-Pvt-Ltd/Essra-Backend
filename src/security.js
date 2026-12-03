import {
  randomBytes,
  scrypt as callbackScrypt,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { promisify } from "node:util";
const scrypt = promisify(callbackScrypt);
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
export const newToken = () => randomBytes(32).toString("hex");
export const digest = (value) =>
  createHash("sha256").update(value).digest("hex");
export const safeEqual = (a, b) => {
  const first = Buffer.from(a || ""),
    second = Buffer.from(b || "");
  return first.length === second.length && timingSafeEqual(first, second);
};

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scrypt(password, salt, 64, options);
  return `scrypt$32768$8$3$${salt}$${derived.toString("hex")}`;
}
export async function verifyPassword(password, hash) {
  const parts = (hash || "").split("$");
  const valid =
    parts.length === 6 &&
    parts[0] === "scrypt" &&
    parts[1] === "32768" &&
    parts[2] === "8" &&
    parts[3] === "3";
  // An unknown account still performs the same costly password derivation.
  const derived = await scrypt(
    password,
    valid ? parts[4] : "00000000000000000000000000000000",
    64,
    options,
  );
  return valid && safeEqual(derived.toString("hex"), parts[5]);
}
