// Trusted creation paths supply the origin, never a customer request body.
export function customerRegistrationFor(origin) {
  if (origin === "website")
    return { registrationSource: "Website", customerType: "B2C" };
  if (origin === "admin")
    return { registrationSource: "Admin", customerType: "B2B" };
  throw new TypeError("Customer creation origin must be website or admin.");
}

export function customerTypeForSource(source, storedType = null) {
  if (storedType === "B2B" || storedType === "B2C") return storedType;
  return source === "Website" ? "B2C" : source === "Admin" ? "B2B" : null;
}

export function customerCode(number) {
  const value = String(number ?? '');
  return /^[1-9][0-9]*$/.test(value) ? `essra-${value.padStart(2, '0')}` : null;
}
