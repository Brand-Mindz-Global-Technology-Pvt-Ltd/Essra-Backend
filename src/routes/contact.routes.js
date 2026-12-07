import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { fail, ok, parse } from "../http.js";

const attachmentSchema = z
  .object({
    filename: z.string().min(1).max(200),
    contentType: z.enum([
      "application/pdf",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]),
    content: z
      .string()
      .max(2800000)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
export const contactSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(254),
    phone: z
      .string()
      .trim()
      .max(30)
      .regex(/^\+?[\d ().-]+$/)
      .refine(
        (value) =>
          value.replace(/\D/g, "").length >= 7 &&
          value.replace(/\D/g, "").length <= 15,
        "Enter a valid phone number.",
      ),
    orderId: z.string().trim().max(80).default(""),
    subject: z.enum([
      "Package Delivery & Tracking Issue",
      "Product Enquiry",
      "Order Enquiry",
      "Returns & Refunds",
      "Other",
    ]),
    message: z.string().trim().min(10).max(5000),
    website: z.literal("").optional(),
    attachment: attachmentSchema.nullable().optional(),
  })
  .strict();

export function prepareContactAttachment(attachment) {
  if (!attachment) return null;
  const content = Buffer.from(attachment.content, "base64");
  if (
    content.length > 2 * 1024 * 1024 ||
    content.toString("base64") !== attachment.content
  )
    fail(
      422,
      "INVALID_ATTACHMENT",
      "Attachments must be valid files no larger than 2 MB.",
    );
  const kind = attachment.contentType;
  const valid =
    kind === "application/pdf"
      ? content.toString("ascii", 0, 5) === "%PDF-"
      : kind === "image/jpeg"
        ? content.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
        : kind === "image/png"
          ? content
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : content.toString("ascii", 0, 4) === "RIFF" &&
            content.toString("ascii", 8, 12) === "WEBP";
  if (!valid)
    fail(
      422,
      "INVALID_ATTACHMENT",
      "The uploaded file does not match its file type.",
    );
  const filename =
    attachment.filename
      .split(/[\\/]/)
      .at(-1)
      .replace(/[\r\n\x00-\x1f]/g, "")
      .slice(0, 120) || "attachment";
  return { filename, content, contentType: kind };
}

export function contactRouter(mailer) {
  const router = Router();
  router.post(
    "/",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 5,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
    async (req, res) => {
      const input = parse(contactSchema, req.body);
      const attachment = prepareContactAttachment(input.attachment);
      if (
        !mailer.contactConfigured ||
        typeof mailer.sendContactMessage !== "function"
      )
        fail(
          503,
          "CONTACT_NOT_CONFIGURED",
          "The contact service is temporarily unavailable. Please try again later.",
        );
      await mailer.sendContactMessage(input, attachment);
      return ok(res, { sent: true });
    },
  );
  return router;
}
