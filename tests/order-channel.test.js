import { test } from "node:test";
import assert from "node:assert/strict";
import { orderChannelFor, orderChannelDetails } from "../src/orderChannel.js";
test("order creation workflow determines channel independently of customers and payments", () => {
  assert.equal(orderChannelFor("website-checkout"), "Online");
  assert.equal(orderChannelFor("admin-order"), "Offline");
  assert.throws(() => orderChannelFor("cash_on_delivery"), /Unknown/);
  assert.throws(() => orderChannelFor("Admin"), /Unknown/);
  assert.deepEqual(orderChannelDetails("Online"), {
    channel: "Online",
    orderSource: "Website",
    channelLabel: "Online / Website",
  });
  assert.equal(orderChannelDetails("Offline").orderSource, "Admin");
  assert.equal(orderChannelDetails(null).channel, "Unverified");
});
