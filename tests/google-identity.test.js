import { test } from "node:test";
import assert from "node:assert/strict";
import { verifiedGoogleIdentity, googleOwnsEmail } from "../src/googleIdentity.js";

test("Google identity validates trusted claims and normalizes email after verification", async () => {
  const config = { GOOGLE_CLIENT_ID: "test-client" },
    now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: "https://accounts.google.com",
    aud: "test-client",
    iat: now - 10,
    exp: now + 3600,
    sub: "google-123",
    email: " Customer@Gmail.com ",
    email_verified: true,
  };
  const verified = await verifiedGoogleIdentity(
    "signed-credential",
    config,
    async (token) => {
      assert.equal(token, "signed-credential");
      return payload;
    },
  );
  assert.equal(verified.email, "customer@gmail.com");
  assert.equal(verified.sub, payload.sub);
  for (const change of [
    { iss: "evil.example" },
    { aud: "another-client" },
    { azp: "another-client" },
    { exp: now - 1 },
    { iat: now + 1000 },
    { email_verified: false },
    { email_verified: "true" },
    { email: "invalid" },
    { sub: "" },
    { sub: "invalid\nsubject" },
    { exp: undefined },
  ])
    await assert.rejects(
      verifiedGoogleIdentity("token", config, async () => ({
        ...payload,
        ...change,
      })),
      (error) => error.status === 401,
      JSON.stringify(change),
    );
  await assert.rejects(
    verifiedGoogleIdentity("token", config, async () => {
      throw Error("Invalid signature");
    }),
    (error) => error.status === 401,
  );
  await assert.rejects(
    verifiedGoogleIdentity("token", {}, async () => payload),
    (error) => error.status === 503,
  );
});

test('direct linking accepts only authoritative verified Google emails', () => {
 assert.equal(googleOwnsEmail({email:'user@gmail.com',email_verified:true}),true);
 assert.equal(googleOwnsEmail({email:'user@business.example',email_verified:true,hd:'business.example'}),true);
 for (const identity of [{email:'user@gmail.com',email_verified:false},{email:'user@example.test',email_verified:true},{email:'user@gmail.com.evil.test',email_verified:true},{email:'user@example.test',email_verified:true,hd:'other.test'}]) assert.equal(Boolean(googleOwnsEmail(identity)),false);
});
