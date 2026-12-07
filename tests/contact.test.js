import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  contactRouter,
  contactSchema,
  prepareContactAttachment,
} from "../src/routes/contact.routes.js";
import { errorHandler } from "../src/http.js";

const message = {
  name: "Customer",
  email: "customer@example.com",
  phone: "+4915112345678",
  orderId: "ESSRA-1",
  subject: "Package Delivery & Tracking Issue",
  message: "Please help me track this order.",
  website: "",
  attachment: null,
};
test("contact validation restricts recipients, attachments and required fields", () => {
  assert.ok(contactSchema.safeParse(message).success);
  for (const changes of [
    { email: "bad" },
    { phone: "123" },
    { message: "short" },
    { website: "spam" },
    { to: "attacker@example.com" },
  ])
    assert.equal(
      contactSchema.safeParse({ ...message, ...changes }).success,
      false,
    );
  const attachment = {
    filename: "../receipt.pdf",
    contentType: "application/pdf",
    content: Buffer.from("%PDF-1.7\nReceipt").toString("base64"),
  };
  assert.equal(prepareContactAttachment(attachment).filename, "receipt.pdf");
  assert.throws(
    () => prepareContactAttachment({ ...attachment, contentType: "image/png" }),
    (error) => error.code === "INVALID_ATTACHMENT",
  );
});

test("contact success is returned only after email acceptance and SMTP failures stay failures", async (t) => {
  let sent = 0,
    unavailable = false;
  const mailer = {
    contactConfigured: true,
    sendContactMessage: async (input) => {
      assert.equal(input.email, message.email);
      if (unavailable) throw new Error("SMTP unavailable");
      sent++;
    },
  };
  const app = express();
  app.use(express.json());
  app.use("/contact", contactRouter(mailer));
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const send = (body) =>
    fetch(`http://127.0.0.1:${server.address().port}/contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await send({ ...message, email: "invalid" })).status, 422);
  assert.equal(sent, 0);
  const response = await send(message);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.sent, true);
  assert.equal(sent, 1);
  unavailable = true;
  assert.equal((await send(message)).status, 500);
  mailer.contactConfigured = false;
  assert.equal((await send(message)).status, 503);
});
