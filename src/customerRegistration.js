// Trusted creation paths supply the origin, never a customer request body.
// Reuse the admin metadata when Section 1.2 adds admin customer creation.
export function customerRegistrationFor(origin) {
  if (origin === "website")
    return { registrationSource: "Website", customerType: "Online" };
  if (origin === "admin")
    return { registrationSource: "Admin", customerType: "Offline" };
  throw new TypeError("Customer creation origin must be website or admin.");
}

export function customerTypeForSource(source) {
  return source === "Website"
    ? "Online"
    : source === "Admin"
      ? "Offline"
      : null;
}
