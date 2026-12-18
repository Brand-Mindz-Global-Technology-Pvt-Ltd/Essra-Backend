# Google activation of an existing admin-created customer

Local implementation only. No production DB connection, deployment or OAuth
credential change is authorized by this work.

## Audit and policy

Admin creation stores a customer with source Admin, an optional normalized email,
a canonical mobile and no website credentials/email verification. Previously,
Google login found that email but required an already email-verified account for
automatic Gmail linking; it returned ACCOUNT_LINK_REQUIRED suggesting password
login even though the offline customer had no password.

A matching administrator-entered email is linked directly only after server-side
Google token validation proves authoritative ownership: a verified Gmail identity,
or a verified Workspace identity whose signed hosted-domain claim matches the
email domain. No emailed code or recorded mobile is requested for these accounts.
The customer must be active and have no pre-existing website credentials or
conflicting Google subject. Linking, stale-challenge deletion and session creation
commit atomically. Failed session creation rolls back the link.

For third-party email identities where Google is not authoritative, the existing
emailed OTP and recorded-mobile consistency check remain. Matching the mobile is
not proof of mobile ownership. See Google's identity guidance:
https://developers.google.com/identity/gsi/web/guides/verify-google-id-token

## Workflow

1. The existing Google button sends only the ID token. The backend Google library
   verifies its signature/audience/issuer/time claims; explicit checks also require
   the configured audience/authorized party, valid issuer, issued/expiry timestamps,
   a stable string subject and a verified, valid normalized email.
2. An already linked subject authenticates its existing customer, subject to active
   status/session rules. Conflicting subject/email account pairs are rejected; no
   profile/contact data is overwritten. Existing verified Gmail/password linking
   policy remains in place for already activated customers.
3. A matching active Admin customer with no credentials and authoritative Google
   email ownership gets HTTP 200 and a session for the existing customer ID.
   Other matching Admin customers get HTTP 202 and a typed
   google-link challenge. A code is sent to the recorded matching email. No session
   cookie or CSRF token is issued yet, and the recorded mobile is not disclosed.
4. A small verification panel asks only for the code and recorded international
   mobile. The backend locks the customer before its challenge, verifies both,
   rechecks active status, contact details/revision and subject uniqueness, and
   links the subject. Linking, one-time challenge consumption and session creation
   commit or roll back together using the existing session transaction.
5. The browser confirms /auth/me with the cookie before updating signed-in state
   and redirecting to the existing destination/profile.

No Google token is stored in localStorage, the database or challenge response.
Only validated subject/email and the pending verification metadata are stored.
Codes use the existing keyed OTP digest, last for at most ten minutes and never
outlive the Google credential. Resend does not extend expiry or reset attempts.
Five failed attempts lock a challenge; sends have a 60-second cooldown and five
per-hour limit. Auth endpoint rate limiting also remains enabled. SMTP delivery
must succeed before a code can be consumed. Expired rows are cleaned up by the
existing server cleanup cadence.

Deactivation/reactivation or other revision/contact changes invalidate pending
proof. Inactive customers cannot complete linking or create a new session.
The checkout/session-revocation hotfix is unchanged. Database subject uniqueness
and transactions prevent concurrent duplicate linking. A duplicate new Google
registration re-reads through the normal conflict policy rather than merging.

## Data preservation

The existing customer ID, name, main/alternate mobile, email, status, original
registration date/source/type, saved addresses, orders and relationships remain.
Only Google subject, email-verification timestamp and normal revision/update audit
metadata change. Username and password remain NULL for Google-only activation;
no fake credentials are created. Internal notes remain admin-only.

| Scenario | Result |
| --- | --- |
| Admin customer with matching authoritative Gmail/Workspace identity | Direct sign-in with the existing ID; no emailed OTP/mobile prompt |
| Admin customer with a third-party Google email | Code + recorded mobile, then existing ID signs in |
| Admin customer without email | No phone-only guessing/linking; support must first verify and record the correct email. Unknown Google email follows normal website registration, never silently merges the offline record |
| Already linked Google subject | Normal login to the same customer |
| No matching customer | Existing Website Google registration, with concurrent duplicate protection |
| Inactive customer | Authentication rejected |
| Conflicting subject/email/customer | No merge or reassignment; secure support resolution required |

## API and database

- POST /api/v1/auth/google: existing session response, or 202 with
  `{verificationRequired:true,purpose:'google-link',challengeId,email,expiresAt,resendAfterSeconds}`.
- POST /api/v1/auth/google/link/verify:
  `{challengeId,otp,phone,phoneCountry?}`. Returns the existing authenticated session
  DTO only after full verification. No frontend email/subject claims are accepted.
- POST /api/v1/auth/google/link/resend: `{challengeId}`. Returns a refreshed challenge
  descriptor; old codes stop working. No session is issued by resend.

New additive migration 016_google_customer_link.sql creates
google_customer_verifications with a customer FK and one pending row per customer.
The password signup table has mandatory password/username fields, so reusing it
would require dummy credentials or weakening its contract. The new table stores
only short-lived Google linking proof; existing customer/auth tables are reused
for final identity and sessions. Applied migrations 001-015 are not modified.
No seed/backfill/account merge or production migration is performed.

## Local verification and manual review

Use `node --test --test-concurrency=1 tests/*.test.js` for backend tests and
`node scripts/test-local-integration.js` for all DB suites on the isolated
127.0.0.1:33317 instance. Neither command loads .env. All SMTP/Google verification
in local tests is controlled; no real emails or Google credentials are used.

Manual review on an isolated/staging environment after separate approval:
1. Add an admin customer with its actual email/mobile and saved Billing/Shipping
   addresses. Record its ID and source/type.
2. Select the matching Google account from the website button; verify no session
   is started before entering the recorded mobile and emailed code.
3. Verify the same profile, addresses/orders and source/type appear; inspect API
   responses to confirm notes and authentication internals are absent.
4. Sign out and repeat Google login; it should use the same subject/customer without
   the first-link form. Test invalid code/mobile, resend/expiry and inactive status.
5. Review cookie blocking, support guidance for missing/mismatched recorded details,
   and ordinary password/email verification/checkout regression behavior.

Real Google consent, SMTP delivery and native browser UI remain manual checks.
Production deployment/migration 016 require separate explicit approval.
