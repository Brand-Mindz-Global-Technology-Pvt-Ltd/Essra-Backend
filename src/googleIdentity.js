import { z } from "zod";
import { fail } from "./http.js";

export async function verifiedGoogleIdentity(credential, config, verifier) {
  if (!config.GOOGLE_CLIENT_ID)
    fail(503, "GOOGLE_NOT_CONFIGURED", "Google sign-in is not available yet.");
  try {
    let payload;
    if (verifier) payload = await verifier(credential);
    else {
      const { OAuth2Client } = await import("google-auth-library");
      const ticket = await new OAuth2Client(
        config.GOOGLE_CLIENT_ID,
      ).verifyIdToken({
        idToken: credential,
        audience: config.GOOGLE_CLIENT_ID,
      });
      payload = ticket.getPayload();
    }
    const now = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      !["accounts.google.com", "https://accounts.google.com"].includes(
        payload.iss,
      ) ||
      payload.aud !== config.GOOGLE_CLIENT_ID ||
      (payload.azp && payload.azp !== config.GOOGLE_CLIENT_ID) ||
      !Number.isInteger(payload.exp) ||
      payload.exp <= now ||
      !Number.isInteger(payload.iat) ||
      payload.iat > now + 60 ||
      payload.exp <= payload.iat ||
      payload.email_verified !== true ||
      typeof payload.sub !== "string" ||
      !/^[\x21-\x7e]{1,255}$/.test(payload.sub || "")
    )
      throw Error("Invalid claims");
    const email = z
      .string()
      .trim()
      .email()
      .max(254)
      .parse(payload.email)
      .toLowerCase();
    return { ...payload, email };
  } catch {
    fail(
      401,
      "INVALID_GOOGLE_CREDENTIAL",
      "Google sign-in could not be verified.",
    );
  }
}

export const pendingAdminCustomer = (user) =>
  user?.registration_source === "Admin" &&
  !user.username &&
  !user.password_hash &&
  !user.google_sub;

// Call only after verifiedGoogleIdentity validates signature and token claims.
export const googleOwnsEmail = (identity) => identity?.email_verified === true && (
  identity.email?.endsWith('@gmail.com') ||
  (typeof identity.hd === 'string' && identity.hd.length > 0 &&
   identity.hd.toLowerCase() === identity.email?.split('@')[1])
);
