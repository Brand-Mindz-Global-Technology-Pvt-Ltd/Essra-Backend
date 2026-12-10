import { fail } from "./http.js";
import { safeEqual } from "./security.js";

// Operations taking both customer and session locks take the customer first.
// A locking read sees the current committed status, even in REPEATABLE READ.
export async function lockActiveCustomer(connection, id) {
  const [rows] = await connection.execute(
    "SELECT id,active FROM users WHERE id=? FOR UPDATE",
    [id],
  );
  if (!rows[0]?.active)
    fail(
      401,
      "UNAUTHENTICATED",
      "Account access is unavailable. Please log in again.",
    );
}

export async function lockCheckoutSession(connection, user, csrfToken) {
  await lockActiveCustomer(connection, user.id);
  if (!/^[a-f0-9]{64}$/.test(user.token_hash || ""))
    fail(
      401,
      "UNAUTHENTICATED",
      "Your session has expired. Please log in again.",
    );
  const [rows] = await connection.execute(
    "SELECT token_hash,csrf_token FROM sessions WHERE token_hash=? AND user_id=? AND expires_at>UTC_TIMESTAMP() FOR UPDATE",
    [user.token_hash, user.id],
  );
  if (!rows.length)
    fail(
      401,
      "UNAUTHENTICATED",
      "Your session has expired. Please log in again.",
    );
  if (!safeEqual(csrfToken, rows[0].csrf_token))
    fail(403, "CSRF_INVALID", "A valid CSRF token is required.");
}
