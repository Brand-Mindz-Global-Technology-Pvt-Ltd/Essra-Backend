import postalCodes from "postal-codes-js";
import postalFormats from "postal-codes-js/generated/postal-codes-alpha2.json" with { type: "json" };
import {
  parsePhoneNumberFromString,
  getCountries,
} from "libphonenumber-js/max";
import { z } from "zod";
import { fail } from "./http.js";

const countries = new Set(getCountries());
const names = new Intl.DisplayNames(["en"], { type: "region" });
export function countryCode(value) {
  const text = String(value || "").trim();
  if (countries.has(text.toUpperCase())) return text.toUpperCase();
  return (
    [...countries].find(
      (code) => names.of(code).toLowerCase() === text.toLowerCase(),
    ) || null
  );
}
export function normalizeMobile(value, country) {
  const raw = String(value || "")
    .trim()
    .replace(/^00/, "+");
  if (!/^[+\d ().-]+$/.test(raw))
    throw new Error("Enter a valid mobile number.");
  const code = countryCode(country);
  if (country && !code) throw new Error("Choose a recognised mobile country.");
  if (!raw.startsWith("+") && !code)
    throw new Error(
      "Select a country or use an international number beginning with +.",
    );
  const parsed = parsePhoneNumberFromString(raw, code || undefined);
  if (!parsed?.isValid() || parsed.ext)
    throw new Error("Enter a valid mobile number for the selected country.");
  return { number: parsed.number, country: parsed.country || code || null };
}
export function normalizedOrFail(value, country) {
  try {
    return normalizeMobile(value, country);
  } catch (error) {
    fail(422, "INVALID_MOBILE", error.message);
  }
}
const optionalText = (max) => z.string().trim().max(max).default("");
export const customerInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    phone: z.string().trim().min(1).max(30),
    phoneCountry: z.string().max(100).default(""),
    email: z.preprocess(
      (value) => (value === "" || value == null ? null : value),
      z
        .string()
        .trim()
        .email()
        .max(254)
        .transform((value) => value.toLowerCase())
        .nullable(),
    ),
    alternatePhone: optionalText(30),
    customerType: z.preprocess(
      (value) => (value === "" ? null : value),
      z.enum(["B2B", "B2C"]).nullable(),
    ).optional(),
    customerGroup: z.preprocess(
      (value) => (value === '' || value == null ? undefined : value),
      z.enum(['Customer', 'Distributor', 'Retailer', 'Super Market', 'APARTMENT', 'TRUST']).optional(),
    ),
    status: z.enum(["Active", "Inactive"]).default("Active"),
    notes: optionalText(10000),
    addresses: z
      .array(
        z
          .object({
            id: z.string().uuid().optional(),
            addressType: z.enum(["Billing", "Shipping"]).nullable(),
            recipient: z.string().trim().min(1).max(100),
            phone: z.string().trim().min(1).max(30),
            line1: z.string().trim().min(1).max(200),
            line2: optionalText(200),
            landmark: optionalText(150),
            city: z.string().trim().min(1).max(100),
            region: z.string().trim().min(1).max(100),
            postalCode: optionalText(20),
            country: z.string().trim().min(1).max(100),
            isDefault: z.boolean().default(false),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

export function validateAddress(address) {
  const country = countryCode(address.country);
  if (!country)
    fail(422, "INVALID_COUNTRY", "Choose a recognised address country.");
  const phone = normalizedOrFail(address.phone, country).number;
  const postal = address.postalCode.toUpperCase().replace(/\s+/g, " ").trim();
  const noPostalCode =
    postalFormats[country] && !postalFormats[country].postalCodeFormat;
  if (
    !(noPostalCode && !postal) &&
    postalCodes.validate(country, postal) !== true
  )
    fail(
      422,
      "INVALID_POSTAL_CODE",
      "Enter a valid postal code for the address country.",
    );
  return { ...address, country, phone, postalCode: postal };
}
