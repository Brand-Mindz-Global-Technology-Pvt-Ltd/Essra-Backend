export const ADMIN_EMAIL = "essrafoods@gmail.com";

export function isAllowedAdminEmail(email) {
  return typeof email === "string" && email.trim().toLowerCase() === ADMIN_EMAIL;
}
