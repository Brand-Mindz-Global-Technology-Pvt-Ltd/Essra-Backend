import { test } from "node:test";
import assert from "node:assert/strict";
import {
  couponInput,
  couponDiscount,
  couponCodeInput,
} from "../src/coupons.js";
test("coupon rules validate money, products, dates and limits without accepting client discounts", () => {
  const base = {
    code: " save10 ",
    name: "Summer",
    discountType: "Percentage",
    discountValue: 10,
    scope: "All",
  };
  assert.equal(couponInput.parse(base).code, "SAVE10");
  for (const change of [
    { discountValue: 0 },
    { discountValue: 101 },
    { discountValue: 1.001 },
    { scope: "Selected", productIds: [] },
    { scope: "Selected", productIds: ["a", "a"] },
    { usageLimit: 0 },
    { startsAt: "2026-02-30T12:00" },
    { startsAt: "2026-12-20T00:00", expiresAt: "2026-12-19T00:00" },
    { discount: 99 },
  ])
    assert.equal(
      couponInput.safeParse({ ...base, ...change }).success,
      false,
      JSON.stringify(change),
    );
  assert.equal(couponCodeInput.safeParse("<script>").success, false);
});
test("discounts use eligible minor units and cannot exceed eligible prices or configured cap", () => {
  assert.equal(
    couponDiscount(
      { discount_type: "Percentage", discount_value: "12.50" },
      19999,
    ),
    2499,
  );
  assert.equal(
    couponDiscount({ discount_type: "Fixed", discount_value: "500.00" }, 10000),
    10000,
  );
  assert.equal(
    couponDiscount(
      {
        discount_type: "Percentage",
        discount_value: "50.00",
        maximum_discount: "10.00",
      },
      10000,
    ),
    1000,
  );
  assert.equal(
    couponDiscount(
      { discount_type: "Percentage", discount_value: "100.00" },
      10000,
    ),
    10000,
  );
});
