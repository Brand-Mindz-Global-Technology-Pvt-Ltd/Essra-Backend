import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction } from "../db.js";
import { fail, ok, parse } from "../http.js";

const enquiryStatuses = ["New", "In Progress", "Waiting for Customer", "Closed"];
const enquiryActions = ["Resolved", "Refund Initiated", "Replacement"];
const categories = ["Product Enquiries", "Business Partnerships", "Order Assistance", "General Enquiry"];
const departmentInput = z.object({ name: z.string().trim().min(2).max(100), description: z.string().trim().max(300).default(""), sortOrder: z.coerce.number().int().min(0).max(65535).default(0), active: z.boolean().default(true), expectedRevision: z.coerce.number().int().min(1).optional() }).strict();
const idSchema = z.string().uuid();
const dto = (row) => ({
  id: row.id, enquiryNumber: row.enquiry_number, customerId: row.customer_id || null,
  name: row.customer_name, email: row.email, phone: row.phone,
  orderReference: row.order_reference, category: row.category, department: row.department_name,
  message: row.message, status: row.status, action: row.resolution_action === "Voucher" ? null : row.resolution_action || null,
  adminNote: row.admin_note, notificationStatus: row.notification_status,
  customerNotificationStatus: row.customer_notification_status,
  statusNotificationStatus: row.status_notification_status,
  statusNotificationSentAt: row.status_notification_sent_at,
  hasAttachment: Boolean(row.attachment_filename), attachmentFilename: row.attachment_filename,
  attachmentContentType: row.attachment_content_type, createdAt: row.created_at,
  updatedAt: row.updated_at, revision: Number(row.revision),
});
const filtersSchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(""),
  status: z.enum(["", ...enquiryStatuses]).default(""),
  category: z.enum(["", ...categories]).default(""),
}).strict();
function whereFor({ search, status, category }) {
  const where = [], args = [];
  if (search) { where.push("(e.enquiry_number LIKE ? OR e.customer_id LIKE ? OR LOCATE(?,e.customer_name)>0 OR LOCATE(?,e.email)>0 OR LOCATE(?,e.phone)>0 OR LOCATE(?,e.order_reference)>0)"); args.push(`%${search}%`, `%${search}%`, search, search, search, search); }
  if (status) { where.push("e.status=?"); args.push(status); }
  if (category) { where.push("e.category=?"); args.push(category); }
  return { sql: where.length ? ` WHERE ${where.join(" AND ")}` : "", args };
}
const csvCell = (value) => `"${String(value ?? "").replace(/"/g, '""').replace(/[\r\n]+/g, " ")}"`;

export function enquiryRouter(pool, mailer) {
  const router = Router();
  router.get("/departments", async (_req, res) => {
    const [items] = await pool.execute("SELECT id,name,description,sort_order sortOrder,active,revision FROM enquiry_departments ORDER BY sort_order,name,id");
    return ok(res, { items: items.map((item) => ({ ...item, active: Boolean(item.active), revision: Number(item.revision) })), total: items.length });
  });
  router.post("/departments", async (req, res) => {
    const input = parse(departmentInput.omit({ expectedRevision: true }), req.body), id = randomUUID();
    try { await pool.execute("INSERT INTO enquiry_departments(id,name,description,sort_order,active) VALUES(?,?,?,?,?)", [id, input.name, input.description, input.sortOrder, input.active]); }
    catch (error) { if (error.code === "ER_DUP_ENTRY") fail(409, "DEPARTMENT_EXISTS", "An enquiry subject with this name already exists."); throw error; }
    return ok(res, { id }, 201);
  });
  router.patch("/departments/:id", async (req, res) => {
    const id = parse(idSchema, req.params.id), input = parse(departmentInput, req.body);
    const [result] = await pool.execute("UPDATE enquiry_departments SET name=?,description=?,sort_order=?,active=?,revision=revision+1 WHERE id=? AND revision=?", [input.name, input.description, input.sortOrder, input.active, id, input.expectedRevision]);
    if (!result.affectedRows) { const [[current]] = await pool.execute("SELECT revision FROM enquiry_departments WHERE id=?", [id]); if (!current) fail(404, "NOT_FOUND", "Enquiry subject not found."); fail(409, "REVISION_CONFLICT", "This enquiry subject changed. Reload and try again."); }
    return ok(res, { id });
  });
  router.get("/stats", async (_req, res) => {
    const [[row]] = await pool.execute(
      `SELECT COUNT(*) total,
        COALESCE(SUM(status='New'),0) newCount,
        COALESCE(SUM(status='In Progress'),0) inProgress,
        COALESCE(SUM(status='Waiting for Customer'),0) waitingForCustomer,
        COALESCE(SUM(status='Closed'),0) resolvedCount,
        COALESCE(SUM(resolution_action='Refund Initiated'),0) refund,
        COALESCE(SUM(resolution_action='Replacement'),0) replacement
       FROM contact_enquiries`,
    );
    return ok(res, { stats: Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)])) });
  });
  router.get("/export", async (req, res) => {
    const filters = parse(filtersSchema.omit({ page: true, pageSize: true }), req.query), { sql, args } = whereFor(filters);
    const [rows] = await pool.execute(`SELECT e.enquiry_number,e.customer_id,e.customer_name,e.category,e.order_reference,e.created_at,e.status,IF(e.resolution_action='Voucher',NULL,e.resolution_action) resolution_action FROM contact_enquiries e${sql} ORDER BY e.created_at DESC,e.id DESC`, args);
    const lines = [["Enquiry ID", "Customer ID", "Customer Name", "Category", "Order ID", "Received At", "Status", "Action"], ...rows.map((row) => [row.enquiry_number,row.customer_id,row.customer_name,row.category,row.order_reference,row.created_at,row.status,row.resolution_action])];
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="essra-enquiries-${new Date().toISOString().slice(0,10)}.csv"`, "Cache-Control": "no-store" });
    return res.send(`\uFEFF${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}`);
  });
  router.get("/", async (req, res) => {
    const filters = parse(filtersSchema, req.query), { sql, args } = whereFor(filters);
    const [[count]] = await pool.execute(`SELECT COUNT(*) total FROM contact_enquiries e${sql}`, args);
    const [rows] = await pool.execute(`SELECT e.id,e.enquiry_number,e.customer_id,e.customer_name,e.email,e.phone,e.order_reference,e.category,e.department_name,e.message,e.status,e.resolution_action,e.admin_note,e.notification_status,e.customer_notification_status,e.status_notification_status,e.status_notification_sent_at,e.attachment_filename,e.attachment_content_type,e.created_at,e.updated_at,e.revision FROM contact_enquiries e${sql} ORDER BY FIELD(e.status,'New','In Progress','Waiting for Customer','Closed'),e.created_at DESC,e.id DESC LIMIT ${filters.pageSize} OFFSET ${(filters.page - 1) * filters.pageSize}`, args);
    return ok(res, { items: rows.map(dto), total: Number(count.total), page: filters.page, pageSize: filters.pageSize, statuses: enquiryStatuses, categories, capabilities: { create: false, update: true, delete: false } });
  });
  router.get("/:id/attachment", async (req, res) => {
    const id = parse(idSchema, req.params.id), [[row]] = await pool.execute("SELECT attachment_filename,attachment_content_type,attachment_data FROM contact_enquiries WHERE id=?", [id]);
    if (!row) fail(404, "NOT_FOUND", "Enquiry not found.");
    if (!row.attachment_data) fail(404, "NOT_FOUND", "This enquiry has no attachment.");
    const filename = String(row.attachment_filename).replace(/[\r\n"\\]/g, "_");
    res.set({ "Content-Type": row.attachment_content_type, "Content-Disposition": `attachment; filename="${filename}"`, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    return res.send(row.attachment_data);
  });
  router.get("/:id", async (req, res) => {
    const id = parse(idSchema, req.params.id), [[row]] = await pool.execute("SELECT id,enquiry_number,customer_id,customer_name,email,phone,order_reference,category,department_name,message,status,resolution_action,admin_note,notification_status,customer_notification_status,status_notification_status,status_notification_sent_at,attachment_filename,attachment_content_type,created_at,updated_at,revision FROM contact_enquiries WHERE id=?", [id]);
    if (!row) fail(404, "NOT_FOUND", "Enquiry not found.");
    const [events] = await pool.execute("SELECT e.event_type eventType,e.previous_status previousStatus,e.next_status nextStatus,IF(e.resolution_action='Voucher',NULL,e.resolution_action) action,e.admin_note adminNote,e.created_at createdAt,COALESCE(a.name,'Customer') updatedBy FROM contact_enquiry_events e LEFT JOIN admin a ON a.id=e.admin_id WHERE e.enquiry_id=? ORDER BY e.created_at,e.id", [id]);
    return ok(res, { ...dto(row), events });
  });
  router.patch("/:id", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const input = parse(z.object({ status: z.enum(enquiryStatuses), action: z.enum(["", ...enquiryActions]).default(""), adminNote: z.string().max(5000), expectedRevision: z.coerce.number().int().min(1) }).strict(), req.body);
    let updated;
    await transaction(pool, async (connection) => {
      const [[current]] = await connection.execute("SELECT status,resolution_action,admin_note,revision,enquiry_number,customer_name,email FROM contact_enquiries WHERE id=? FOR UPDATE", [id]);
      if (!current) fail(404, "NOT_FOUND", "Enquiry not found.");
      if (Number(current.revision) !== input.expectedRevision) fail(409, "REVISION_CONFLICT", "This enquiry changed. Reload and try again.");
      const action = input.action || null, note = input.adminNote.trim();
      const changed = current.status !== input.status || (current.resolution_action || null) !== action || current.admin_note !== note;
      if (!changed) { updated = { id, notificationStatus: "Unchanged" }; return; }
      await connection.execute("UPDATE contact_enquiries SET status=?,resolution_action=?,admin_note=?,revision=revision+1 WHERE id=?", [input.status, action, note, id]);
      await connection.execute("INSERT INTO contact_enquiry_events(id,enquiry_id,admin_id,event_type,previous_status,next_status,resolution_action,admin_note) VALUES(?,?,?,'Updated',?,?,?,?)", [randomUUID(), id, req.admin.id, current.status, input.status, action, note || null]);
      updated = { id, enquiryNumber: current.enquiry_number, name: current.customer_name, email: current.email, status: input.status, action, shouldNotify: current.status !== input.status || (current.resolution_action || null) !== action, notificationStatus: "Not configured" };
    });
    if (updated?.shouldNotify) {
      updated.statusNotificationStatus = "Not configured";
      if (updated.email && mailer?.contactConfigured && typeof mailer.sendEnquiryStatusUpdate === "function") {
        try { await mailer.sendEnquiryStatusUpdate(updated); updated.statusNotificationStatus = "Sent"; }
        catch { updated.statusNotificationStatus = "Failed"; }
      }
      await pool.execute("UPDATE contact_enquiries SET status_notification_status=?,status_notification_sent_at=IF(?='Sent',UTC_TIMESTAMP(),status_notification_sent_at) WHERE id=?", [updated.statusNotificationStatus, updated.statusNotificationStatus, id]);
    }
    return ok(res, { id, revision: updated?.shouldNotify ? input.expectedRevision + 1 : input.expectedRevision, statusChanged: Boolean(updated?.shouldNotify), statusNotificationStatus: updated?.statusNotificationStatus || "Not sent" });
  });
  router.post("/:id/notify", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    if (!mailer?.contactConfigured || typeof mailer.sendEnquiryStatusUpdate !== "function") fail(503, "EMAIL_NOT_CONFIGURED", "Status update email is not configured on the server.");
    const [[row]] = await pool.execute("SELECT enquiry_number,customer_name,email,status,IF(resolution_action='Voucher',NULL,resolution_action) resolution_action FROM contact_enquiries WHERE id=?", [id]);
    if (!row) fail(404, "NOT_FOUND", "Enquiry not found.");
    try { await mailer.sendEnquiryStatusUpdate({ enquiryNumber: row.enquiry_number, name: row.customer_name, email: row.email, status: row.status, action: row.resolution_action }); }
    catch { await pool.execute("UPDATE contact_enquiries SET status_notification_status='Failed' WHERE id=?", [id]); fail(502, "STATUS_EMAIL_FAILED", "The status email could not be sent. Please try again."); }
    await pool.execute("UPDATE contact_enquiries SET status_notification_status='Sent',status_notification_sent_at=UTC_TIMESTAMP() WHERE id=?", [id]);
    return ok(res, { id, statusNotificationStatus: "Sent" });
  });
  return router;
}
