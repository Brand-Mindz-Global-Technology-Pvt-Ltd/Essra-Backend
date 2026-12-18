import { z } from "zod";
import { fail } from "./http.js";
export const couponCodeInput = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^[A-Z0-9][A-Z0-9_-]{2,31}$/,
    "Use 3-32 letters, numbers, hyphens or underscores.",
  );
const money = z.coerce
  .number()
  .finite()
  .min(0)
  .max(1000000)
  .refine(
    (value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001,
    "Use at most two decimal places.",
  );
const optionalMoney = z
  .preprocess(
    (value) => (value === "" || value == null ? null : value),
    money.positive().nullable(),
  )
  .default(null);
const optionalLimit = z
  .preprocess(
    (value) => (value === "" || value == null ? null : value),
    z.coerce.number().int().min(1).max(1000000).nullable(),
  )
  .default(null);
const date = z
  .preprocess(
    (value) => (value === "" || value == null ? null : value),
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/)
      .refine((value) => {
        const d = new Date(value + "Z");
        return (
          Number.isFinite(d.getTime()) &&
          d.getUTCFullYear() >= 1000 &&
          d.toISOString().slice(0, 16) === value.slice(0, 16)
        );
      }, "Enter a valid UTC date and time.")
      .nullable(),
  )
  .default(null);
export const couponInput = z
  .object({
    code: couponCodeInput,
    name: z.string().trim().min(1).max(120),
    discountType: z.enum(["Percentage", "Fixed"]),
    discountValue: money.refine((value) => value > 0),
    scope: z.enum(["All", "Selected"]),
    productIds: z.array(z.string().min(1).max(100)).max(500).default([]),
    minimumSpend: money.default(0),
    maximumDiscount: optionalMoney,
    startsAt: date,
    expiresAt: date,
    usageLimit: optionalLimit,
    perCustomerLimit: optionalLimit,
    status: z.enum(["Active", "Inactive"]).default("Active"),
    revision: z.coerce.number().int().min(0).default(0),
  })
  .strict()
  .refine(
    (input) =>
      input.discountType !== "Percentage" || input.discountValue <= 100,
    { path: ["discountValue"], message: "Percentage cannot exceed 100." },
  )
  .refine(
    (input) => input.scope !== "Selected" || input.productIds.length > 0,
    { path: ["productIds"], message: "Select at least one product." },
  )
  .refine(
    (input) => new Set(input.productIds).size === input.productIds.length,
    { path: ["productIds"], message: "Choose unique products." },
  )
  .refine(
    (input) =>
      !input.startsAt || !input.expiresAt || input.expiresAt > input.startsAt,
    { path: ["expiresAt"], message: "Expiry must be after the start date." },
  );
export function couponDiscount(coupon, eligibleCents) {
  const value = Math.round(Number(coupon.discount_value) * 100);
  const discount =
    coupon.discount_type === "Percentage"
      ? Math.floor((eligibleCents * value) / 10000)
      : value;
  const cap =
    coupon.maximum_discount == null
      ? eligibleCents
      : Math.round(Number(coupon.maximum_discount) * 100);
  return Math.min(eligibleCents, discount, cap);
}
export async function couponQuote(connection, code, userId, items) {
  const subtotalCents = items.reduce(
    (sum, item) => sum + Math.round(item.lineTotal * 100),
    0,
  );
  if (!code)
    return {
      couponId: null,
      couponCode: null,
      subtotal: subtotalCents / 100,
      discount: 0,
      total: subtotalCents / 100,
    };
  const [rows] = await connection.execute(
    "SELECT *,UTC_TIMESTAMP() server_now FROM coupons WHERE code=? FOR UPDATE",
    [code],
  );
  const coupon = rows[0];
  if (
    !coupon ||
    !coupon.active ||
    (coupon.starts_at &&
      new Date(coupon.starts_at) > new Date(coupon.server_now)) ||
    (coupon.expires_at &&
      new Date(coupon.expires_at) <= new Date(coupon.server_now))
  )
    fail(
      422,
      "COUPON_UNAVAILABLE",
      "This coupon is invalid, inactive or outside its validity period.",
    );
  if (subtotalCents < Math.round(Number(coupon.minimum_spend) * 100))
    fail(
      422,
      "COUPON_MINIMUM",
      "Your cart does not meet this coupon?s minimum spend.",
    );
  const [targets] =
    coupon.scope === "Selected"
      ? await connection.execute(
          "SELECT product_id FROM coupon_products WHERE coupon_id=?",
          [coupon.id],
        )
      : [[]];
  const eligibleCents = items
    .filter(
      (item) =>
        coupon.scope === "All" ||
        targets.some((target) => target.product_id === item.productId),
    )
    .reduce((sum, item) => sum + Math.round(item.lineTotal * 100), 0);
  if (!eligibleCents)
    fail(
      422,
      "COUPON_NOT_APPLICABLE",
      "This coupon does not apply to the products in your cart.",
    );
  const [customerUses] =
    coupon.per_customer_limit != null
      ? await connection.execute(
          "SELECT order_id FROM coupon_redemptions WHERE coupon_id=? AND user_id=? FOR UPDATE",
          [coupon.id, userId],
        )
      : [[]];
  // The coupon row is a current locking read. Never count global usage from an older REPEATABLE READ snapshot.
  if (
    (coupon.usage_limit != null &&
      Number(coupon.redeemed_count) >= coupon.usage_limit) ||
    (coupon.per_customer_limit != null &&
      customerUses.length >= coupon.per_customer_limit)
  )
    fail(422, "COUPON_LIMIT", "This coupon?s usage limit has been reached.");
  const discountCents = couponDiscount(coupon, eligibleCents);
  if (discountCents <= 0)
    fail(
      422,
      "COUPON_NOT_APPLICABLE",
      "This coupon does not provide a discount for this cart.",
    );
  return {
    couponId: coupon.id,
    couponCode: coupon.code,
    subtotal: subtotalCents / 100,
    eligibleSubtotal: eligibleCents / 100,
    discount: discountCents / 100,
    total: (subtotalCents - discountCents) / 100,
  };
}
