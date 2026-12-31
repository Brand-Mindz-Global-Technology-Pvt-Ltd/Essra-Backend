import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { fail, ok, parse } from "../http.js";
import { transaction } from "../db.js";

const categories = ["Product Enquiries", "Business Partnerships", "Order Assistance", "General Enquiry"];

const attachmentSchema = z.object({
  filename: z.string().min(1).max(200),
  contentType: z.enum(["application/pdf", "image/jpeg", "image/png", "image/webp"]),
  content: z.string().max(2800000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();

export const contactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  phone: z.string().trim().max(30).regex(/^\+?[\d ().-]+$/).refine((value) => value.replace(/\D/g, "").length >= 7 && value.replace(/\D/g, "").length <= 15, "Enter a valid phone number."),
  orderId: z.string().trim().max(80).default(""),
  category: z.enum(categories).default("General Enquiry"),
  departmentId: z.string().uuid(),
  message: z.string().trim().min(10).max(5000),
  website: z.string().max(200).optional(),
  attachment: attachmentSchema.nullable().optional(),
}).strict();

export function prepareContactAttachment(attachment) {
  if (!attachment) return null;
  const content = Buffer.from(attachment.content, "base64");
  if (content.length > 2 * 1024 * 1024 || content.toString("base64") !== attachment.content)
    fail(422, "INVALID_ATTACHMENT", "Attachments must be valid files no larger than 2 MB.");
  const valid = attachment.contentType === "application/pdf"
    ? content.toString("ascii", 0, 5) === "%PDF-"
    : attachment.contentType === "image/jpeg"
      ? content.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
      : attachment.contentType === "image/png"
        ? content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : content.toString("ascii", 0, 4) === "RIFF" && content.toString("ascii", 8, 12) === "WEBP";
  if (!valid) fail(422, "INVALID_ATTACHMENT", "The uploaded file does not match its file type.");
  const filename = attachment.filename.split(/[\\/]/).at(-1).replace(/[\r\n\x00-\x1f]/g, "").slice(0, 120) || "attachment";
  return { filename, content, contentType: attachment.contentType };
}

export function contactRouter(pool, mailer) {
  const router = Router();
  router.get("/options", async (_req, res) => {
    const [departments] = await pool.execute("SELECT id,name FROM enquiry_departments WHERE active=TRUE ORDER BY sort_order,name,id");
    return ok(res, { departments });
  });
  router.post("/", rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
      const resetAt = req.rateLimit?.resetTime;
      const retryAfter = resetAt instanceof Date
        ? Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))
        : 15 * 60;
      return res
        .set("Retry-After", String(retryAfter))
        .status(429)
        .json({
          error: {
            code: "CONTACT_RATE_LIMITED",
            message: "We've received several enquiries from this connection. Please wait before sending another.",
            requestId: req.id,
          },
        });
    },
  }), async (req, res) => {
    const input = parse(contactSchema, req.body);
    const attachment = prepareContactAttachment(input.attachment);
    // Quietly accept bot submissions without saving or notifying anyone.
    if (input.website) return ok(res, { received: true, notificationStatus: "Not configured" }, 202);
    const [[department]] = await pool.execute("SELECT id,name FROM enquiry_departments WHERE id=? AND active=TRUE", [input.departmentId]);
    if (!department) fail(422, "INVALID_ENQUIRY_DEPARTMENT", "Choose an available enquiry subject.");
    const id = randomUUID();
    const enquiryNumber = await transaction(pool, async (connection) => {
      const [[sequence]] = await connection.execute("SELECT next_number FROM contact_enquiry_sequence WHERE id=1 FOR UPDATE");
      if (!sequence || Number(sequence.next_number) > 99999) fail(503, "ENQUIRY_NUMBERS_EXHAUSTED", "We cannot accept enquiries right now. Please contact ESSRA directly.");
      const number = String(sequence.next_number).padStart(5, "0");
      await connection.execute("UPDATE contact_enquiry_sequence SET next_number=next_number+1 WHERE id=1");
      await connection.execute(
        `INSERT INTO contact_enquiries(id,enquiry_number,customer_id,department_id,department_name,category,customer_name,email,phone,order_reference,message,attachment_filename,attachment_content_type,attachment_data,admin_note)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, number, req.user?.id || null, department.id, department.name, input.category, input.name, input.email, input.phone, input.orderId, input.message,
          attachment?.filename || null, attachment?.contentType || null, attachment?.content || null, ""],
      );
      await connection.execute("INSERT INTO contact_enquiry_events(id,enquiry_id,admin_id,event_type,previous_status,next_status) VALUES(?,?,NULL,'Submitted',NULL,'New')", [randomUUID(), id]);
      return number;
    });
    let notificationStatus = "Not configured", customerNotificationStatus = "Not configured";
    if (mailer?.contactConfigured && typeof mailer.sendContactMessage === "function") {
      try {
        await mailer.sendContactMessage({ ...input, subject: department.name, enquiryNumber }, attachment && { filename: attachment.filename, content: attachment.content, contentType: attachment.contentType });
        notificationStatus = "Sent";
      } catch {
        notificationStatus = "Failed";
      }
      await pool.execute("UPDATE contact_enquiries SET notification_status=? WHERE id=?", [notificationStatus, id]);
      try {
        await mailer.sendEnquiryAcknowledgement({ ...input, enquiryNumber, subject: department.name });
        customerNotificationStatus = "Sent";
      } catch { customerNotificationStatus = "Failed"; }
      await pool.execute("UPDATE contact_enquiries SET customer_notification_status=? WHERE id=?", [customerNotificationStatus, id]);
    }
    return ok(res, { received: true, enquiryNumber, status: "New", notificationStatus, customerNotificationStatus }, 202);
  });
  return router;
}
