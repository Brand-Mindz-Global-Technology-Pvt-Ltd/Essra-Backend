import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeMobile,
  validateAddress,
  customerInput,
} from "../src/customerValidation.js";

test("country-aware customer mobiles normalize formatting and reject ambiguous/invalid input", () => {
  assert.equal(normalizeMobile("98765 43210", "IN").number, "+919876543210");
  assert.equal(normalizeMobile("0049 (151) 23456789").number, "+4915123456789");
  for (const [phone, country] of [
    ["9876543210", null],
    ["123", "IN"],
    ["+919876543210", "Mars"],
    ["+919876543210 ext. 2", "IN"],
  ])
    assert.throws(() => normalizeMobile(phone, country));
  assert.equal(
    customerInput.safeParse({
      name: "Name",
      phone: "+919876543210",
      email: null,
      createdBy: "forged",
    }).success,
    false,
  );
});
test("address postal syntax is country-specific and countries without postal codes accept blank", () => {
  const address = {
    recipient: "Contact",
    phone: "+919876543210",
    line1: "Street",
    line2: "",
    landmark: "",
    city: "City",
    region: "Region",
    country: "IN",
    postalCode: "627011",
    isDefault: false,
    addressType: "Shipping",
  };
  assert.equal(validateAddress(address).postalCode, "627011");
  assert.throws(
    () => validateAddress({ ...address, postalCode: "ABCDE" }),
    (error) => error.status === 422,
  );
  assert.equal(
    validateAddress({
      ...address,
      country: "Germany",
      postalCode: "10115",
      phone: "+4915123456789",
    }).country,
    "DE",
  );
  assert.equal(
    validateAddress({
      ...address,
      country: "AE",
      postalCode: "",
      phone: "+971501234567",
    }).postalCode,
    "",
  );
});

test('permanent customer references keep all digits and a two-digit minimum', async () => {
 const {customerCode}=await import('../src/customerRegistration.js');
 assert.equal(customerCode(1),'essra-01');
 assert.equal(customerCode(99),'essra-99');
 assert.equal(customerCode(100),'essra-100');
 assert.equal(customerCode('9007199254740993'),'essra-9007199254740993');
 assert.equal(customerCode(null),null);
});
