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
  departmentId: "02300000-0000-4000-8000-000000000001",
  message: "Please help me track this order.",
  website: "",
  attachment: null,
};
test("contact validation restricts recipients, attachments and required fields", () => {
  assert.ok(contactSchema.safeParse(message).success);
  assert.ok(contactSchema.safeParse({ ...message, website: "spam" }).success);
  for (const changes of [
    { email: "bad" },
    { phone: "123" },
    { message: "short" },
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

test("contact enquiries persist before notification and expose configured form departments", async (t) => {
  const stored = [];
  let sent = 0,
    unavailable = false;
  const pool = {
    async execute(sql, args) {
      if (sql.startsWith("SELECT id,name FROM enquiry_departments"))
        return [[{ id: message.departmentId, name: "Package Delivery & Tracking Issue" }]];
      if (sql.startsWith("INSERT INTO contact_enquiries")) {
        stored.push({ id: args[0], departmentName: args[2], message: args[7], attachment: args[10] });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("UPDATE contact_enquiries SET notification_status")) return [{ affectedRows: 1 }];
      throw new Error("Unexpected contact query");
    },
  };
  const mailer = {
    contactConfigured: true,
    sendContactMessage: async (input) => {
      assert.equal(input.email, message.email);
      assert.equal(input.subject, "Package Delivery & Tracking Issue");
      if (unavailable) throw new Error("SMTP unavailable");
      sent++;
    },
  };
  const app = express();
  app.use(express.json());
  app.use("/contact", contactRouter(pool, mailer));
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
  const options = await fetch(`http://127.0.0.1:${server.address().port}/contact/options`);
  assert.equal(options.status, 200);
  assert.equal((await options.json()).data.departments[0].id, message.departmentId);
  assert.equal((await send({ ...message, email: "invalid" })).status, 422);
  assert.equal(sent, 0);
  const response = await send(message);
  assert.equal(response.status, 202);
  assert.equal((await response.json()).data.received, true);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].departmentName, "Package Delivery & Tracking Issue");
  assert.equal(sent, 1);
  unavailable = true;
  assert.equal((await send({ ...message, email: "next@example.com" })).status, 202);
  assert.equal(stored.length, 2);
  mailer.contactConfigured = false;
  assert.equal((await send({ ...message, email: "third@example.com" })).status, 202);
  assert.equal(stored.length, 3);
  assert.equal((await send({ ...message, website: "bot" })).status, 202);
  assert.equal(stored.length, 3);
  const limited = await send({ ...message, email: "fourth@example.com" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await limited.json()).error.code, "CONTACT_RATE_LIMITED");
  assert.equal(stored.length, 3);
});
