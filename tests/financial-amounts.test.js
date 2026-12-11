import { test } from "node:test";
import assert from "node:assert/strict";
import { minorUnits, decimalAmount } from "../src/financialAmounts.js";
test("financial decimals use exact integer arithmetic without Number coercion", () => {
  assert.equal(decimalAmount(minorUnits("0.10") + minorUnits("0.20")), "0.30");
  assert.equal(
    decimalAmount(minorUnits("9999999999999999.99") - minorUnits("0.01")),
    "9999999999999999.98",
  );
  assert.equal(decimalAmount(0n), "0.00");
  assert.throws(() => minorUnits("1e3"));
  assert.throws(() => minorUnits("1.001"));
});
