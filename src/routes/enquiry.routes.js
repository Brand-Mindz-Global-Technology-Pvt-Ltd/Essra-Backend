import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction } from "../db.js";
import { fail, ok, parse } from "../http.js";

const enquiryStatuses = ["New", "In Progress", "Resolved", "Closed"];
const departmentInput = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(300).default(""),
  sortOrder: z.coerce.number().int().min(0).max(65535).default(0),
  active: z.boolean().default(true),
  expectedRevision: z.coerce.number().int().min(1).optional(),
}).strict();
const dto = (row) => ({
  id: row.id,
  name: row.customer_name,
  email: row.email,
  phone: row.phone,
  orderReference: row.order_reference,
  department: row.department_name,
  message: row.message,
  status: row.status,
  adminNote: row.admin_note,
  notificationStatus: row.notification_status,
  hasAttachment: Boolean(row.attachment_filename),
  attachmentFilename: row.attachment_filename,
  attachmentContentType: row.attachment_content_type,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  revision: Number(row.revision),
});
const idSchema = z.string().uuid();

export function enquiryRouter(pool) {
  const router = Router();
  router.get("/departments", async (_req, res) => {
    const [items] = await pool.execute("SELECT id,name,description,sort_order sortOrder,active,revision FROM enquiry_departments ORDER BY sort_order,name,id");
    return ok(res, { items: items.map((item) => ({ ...item, active: Boolean(item.active), revision: Number(item.revision) })), total: items.length });
  });
  router.post("/departments", async (req, res) => {
    const input = parse(departmentInput.omit({ expectedRevision: true }), req.body);
    const id = randomUUID();
    try {
      await pool.execute("INSERT INTO enquiry_departments(id,name,description,sort_order,active) VALUES(?,?,?,?,?)", [id, input.name, input.description, input.sortOrder, input.active]);
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") fail(409, "DEPARTMENT_EXISTS", "An enquiry subject with this name already exists.");
      throw error;
    }
    return ok(res, { id }, 201);
  });
  router.patch("/departments/:id", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const input = parse(departmentInput, req.body);
    const [result] = await pool.execute("UPDATE enquiry_departments SET name=?,description=?,sort_order=?,active=?,revision=revision+1 WHERE id=? AND revision=?", [input.name, input.description, input.sortOrder, input.active, id, input.expectedRevision]);
    if (!result.affectedRows) {
      const [[current]] = await pool.execute("SELECT revision FROM enquiry_departments WHERE id=?", [id]);
      if (!current) fail(404, "NOT_FOUND", "Enquiry subject not found.");
      fail(409, "REVISION_CONFLICT", "This enquiry subject changed. Reload and try again.");
    }
    return ok(res, { id });
  });

  router.get("/", async (req, res) => {
    const { page, pageSize, search, status } = parse(z.object({
      page: z.coerce.number().int().min(1).max(100000).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(20),
      search: z.string().trim().max(100).default(""),
      status: z.enum(["", ...enquiryStatuses]).default(""),
    }).strict(), req.query);
    const where = [], args = [];
    if (search) {
      where.push("(LOCATE(?,e.customer_name)>0 OR LOCATE(?,e.email)>0 OR LOCATE(?,e.phone)>0 OR LOCATE(?,e.order_reference)>0 OR LOCATE(?,e.department_name)>0)");
      args.push(search, search, search, search, search);
    }
    if (status) { where.push("e.status=?"); args.push(status); }
    const filter = where.length ? " WHERE " + where.join(" AND ") : "";
    const [[count]] = await pool.execute("SELECT COUNT(*) total FROM contact_enquiries e" + filter, args);
    const [rows] = await pool.execute(`SELECT e.id,e.customer_name,e.email,e.phone,e.order_reference,e.department_name,e.message,e.status,e.admin_note,e.notification_status,e.attachment_filename,e.attachment_content_type,e.created_at,e.updated_at,e.revision FROM contact_enquiries e${filter} ORDER BY FIELD(e.status,'New','In Progress','Resolved','Closed'),e.created_at DESC,e.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, args);
    return ok(res, { items: rows.map(dto), total: Number(count.total), page, pageSize, statuses: enquiryStatuses, capabilities: { create: false, update: true, delete: false } });
  });
  router.get("/:id/attachment", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const [[row]] = await pool.execute("SELECT attachment_filename,attachment_content_type,attachment_data FROM contact_enquiries WHERE id=?", [id]);
    if (!row) fail(404, "NOT_FOUND", "Enquiry not found.");
    if (!row.attachment_data) fail(404, "NOT_FOUND", "This enquiry has no attachment.");
    const filename = String(row.attachment_filename).replace(/[\r\n"\\]/g, "_");
    res.set({ "Content-Type": row.attachment_content_type, "Content-Disposition": `attachment; filename="${filename}"`, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    return res.send(row.attachment_data);
  });
  router.get("/:id", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const [[row]] = await pool.execute("SELECT id,customer_name,email,phone,order_reference,department_name,message,status,admin_note,notification_status,attachment_filename,attachment_content_type,created_at,updated_at,revision FROM contact_enquiries WHERE id=?", [id]);
    if (!row) fail(404, "NOT_FOUND", "Enquiry not found.");
    const [events] = await pool.execute("SELECT e.previous_status previousStatus,e.next_status nextStatus,e.created_at createdAt,a.name updatedBy FROM contact_enquiry_events e JOIN admin a ON a.id=e.admin_id WHERE e.enquiry_id=? ORDER BY e.created_at,e.id", [id]);
    return ok(res, { ...dto(row), events });
  });
  router.patch("/:id", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const input = parse(z.object({ status: z.enum(enquiryStatuses), adminNote: z.string().max(5000), expectedRevision: z.coerce.number().int().min(1) }).strict(), req.body);
    await transaction(pool, async (connection) => {
      const [[current]] = await connection.execute("SELECT status,revision FROM contact_enquiries WHERE id=? FOR UPDATE", [id]);
      if (!current) fail(404, "NOT_FOUND", "Enquiry not found.");
      if (Number(current.revision) !== input.expectedRevision) fail(409, "REVISION_CONFLICT", "This enquiry changed. Reload and try again.");
      await connection.execute("UPDATE contact_enquiries SET status=?,admin_note=?,revision=revision+1 WHERE id=?", [input.status, input.adminNote.trim(), id]);
      if (current.status !== input.status) await connection.execute("INSERT INTO contact_enquiry_events(id,enquiry_id,admin_id,previous_status,next_status) VALUES(?,?,?,?,?)", [randomUUID(), id, req.admin.id, current.status, input.status]);
    });
    return ok(res, { id });
  });
  return router;
}
