import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction } from "../db.js";
import { fail, ok, parse } from "../http.js";
import {
  customerInput,
  normalizedOrFail,
  validateAddress,
} from "../customerValidation.js";
import {
  customerRegistrationFor,
  customerCode,
  customerTypeForSource,
} from "../customerRegistration.js";

const idSchema = z.string().uuid();
const defaultCustomerGroup = (customerType) => customerType === "B2B" ? "Distributor" : "Customer";
const addressSchema = customerInput.shape.addresses.unwrap().element;
const addressDto = (row) => ({
  id: row.id,
  label: row.label,
  addressType: row.address_type,
  recipient: row.recipient,
  phone: row.phone,
  line1: row.line1,
  line2: row.line2,
  landmark: row.landmark,
  city: row.city,
  region: row.region,
  postalCode: row.postal_code,
  country: row.country,
  isDefault: Boolean(row.is_default),
});
const basicDto = (row) => ({
  id: row.id,
  customerCode: customerCode(row.customer_number),
  name: row.name,
  phone: row.phone,
  email: row.email,
  status: row.active ? "Active" : "Inactive",
  registrationSource: row.registration_source,
  customerType: customerTypeForSource(row.registration_source, row.customer_type),
  customerGroup: row.customer_group || "",
});
async function lockedCustomer(connection, id, revision) {
  const [rows] = await connection.execute(
    "SELECT * FROM users WHERE id=? FOR UPDATE",
    [id],
  );
  if (!rows.length) fail(404, "NOT_FOUND", "Customer not found.");
  if (revision !== Number(rows[0].customer_revision))
    fail(
      409,
      "STALE_CUSTOMER",
      "This customer changed since you opened the form. Reload before saving.",
    );
  return rows[0];
}
async function saveAddresses(connection, userId, inputs = []) {
  const [existing] = await connection.execute(
    "SELECT * FROM user_addresses WHERE user_id=?",
    [userId],
  );
  if (existing.length + inputs.filter((row) => !row.id).length > 20)
    fail(409, "ADDRESS_LIMIT", "A customer can have up to 20 saved addresses.");
  for (const [addressIndex, value] of inputs.entries()) {
    const old = existing.find((row) => row.id === value.id);
    if (value.id && !old)
      fail(404, "NOT_FOUND", "Address does not belong to this customer.");
    if (!value.addressType && (!old || old.address_type !== null))
      fail(
        422,
        "ADDRESS_TYPE_REQUIRED",
        "Choose Billing or Shipping for new addresses.",
      );
    let input;
    try {
      input = validateAddress(value);
    } catch (error) {
      error.message = `Address ${addressIndex + 1}: ${error.message}`;
      throw error;
    }
    const id = input.id || randomUUID(),
      type = input.addressType;
    if (input.isDefault)
      await connection.execute(
        "UPDATE user_addresses SET is_default=FALSE WHERE user_id=? AND address_type<=>?",
        [userId, type],
      );
    const params = [
      type || old?.label || "Address",
      type,
      input.recipient,
      input.phone,
      input.line1,
      input.line2,
      input.landmark,
      input.city,
      input.region,
      input.postalCode,
      input.country,
      input.isDefault,
    ];
    if (old)
      await connection.execute(
        "UPDATE user_addresses SET label=?,address_type=?,recipient=?,phone=?,line1=?,line2=?,landmark=?,city=?,region=?,postal_code=?,country=?,is_default=? WHERE id=? AND user_id=?",
        [...params, id, userId],
      );
    else
      await connection.execute(
        "INSERT INTO user_addresses(label,address_type,recipient,phone,line1,line2,landmark,city,region,postal_code,country,is_default,id,user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [...params, id, userId],
      );
  }
  for (const type of ["Billing", "Shipping"]) {
    const [rows] = await connection.execute(
      "SELECT id,is_default FROM user_addresses WHERE user_id=? AND address_type=? ORDER BY created_at,id",
      [userId, type],
    );
    if (rows.length && !rows.some((row) => row.is_default))
      await connection.execute(
        "UPDATE user_addresses SET is_default=TRUE WHERE id=?",
        [rows[0].id],
      );
  }
}
function duplicateError(error) {
  if (error.code === "ER_DUP_ENTRY")
    fail(
      409,
      error.message.includes("customer_mobile_unique")
        ? "DUPLICATE_MOBILE"
        : "DUPLICATE_EMAIL",
      "A customer already uses this mobile or email. Search for the existing record instead.",
    );
  throw error;
}

export function customerEditingRouter(pool) {
  const router = Router();
  router.get("/lookup", async (req, res) => {
    const query = parse(
      z
        .object({
          phone: z.string().min(1).max(30),
          country: z.string().max(100).default(""),
          excludeId: z.string().uuid().optional(),
        })
        .strict(),
      req.query,
    );
    const number = normalizedOrFail(query.phone, query.country).number;
    const [rows] = await pool.execute(
      "SELECT id,customer_number,name,phone,email,active,registration_source,customer_type FROM users WHERE phone_e164=? AND id<>?",
      [number, query.excludeId || ""],
    );
    return ok(res, {
      normalizedMobile: number,
      customer: rows[0] ? basicDto(rows[0]) : null,
    });
  });
  router.get("/:id", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const [rows] = await pool.execute(
      "SELECT u.*,c.name creator_name,e.name editor_name,n.name notes_editor_name FROM users u LEFT JOIN admin c ON c.id=u.created_by LEFT JOIN admin e ON e.id=u.updated_by LEFT JOIN admin n ON n.id=u.notes_updated_by WHERE u.id=?",
      [id],
    );
    if (!rows.length) fail(404, "NOT_FOUND", "Customer not found.");
    const row = rows[0];
    const [addresses] = await pool.execute(
      "SELECT * FROM user_addresses WHERE user_id=? ORDER BY created_at,id",
      [id],
    );
    return ok(res, {
      ...basicDto(row),
      phoneCountry: row.phone_country || "",
      alternatePhone: row.alternate_phone || "",
      notes: row.internal_notes || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      createdBy: row.creator_name || null,
      updatedBy: row.editor_name || null,
      notesUpdatedBy: row.notes_editor_name || null,
      notesUpdatedAt: row.notes_updated_at,
      revision: Number(row.customer_revision),
      hasWebsiteAccess: Boolean(row.password_hash || row.google_sub),
      addresses: addresses.map(addressDto),
    });
  });
  async function save(req, res) {
    const input = parse(customerInput, req.body),
      id = req.params.id ? parse(idSchema, req.params.id) : randomUUID();
    const phone = normalizedOrFail(input.phone, input.phoneCountry),
      alternate = input.alternatePhone
        ? normalizedOrFail(input.alternatePhone, input.phoneCountry).number
        : null;
    try {
      await transaction(pool, async (connection) => {
        const old = req.params.id
          ? await lockedCustomer(connection, id, input.expectedRevision)
          : null;
        const customerType = input.customerType !== undefined
          ? input.customerType
          : old ? old.customer_type : customerRegistrationFor("admin").customerType;
        const customerGroup = input.customerGroup || (
          old && (input.customerType === undefined || input.customerType === old.customer_type)
            ? old.customer_group
            : null
        ) || defaultCustomerGroup(customerType);
        const [duplicates] = await connection.execute(
          "SELECT id FROM users WHERE phone_e164=? AND id<>?",
          [phone.number, id],
        );
        if (duplicates.length)
          fail(
            409,
            "DUPLICATE_MOBILE",
            "A customer with this mobile already exists. Use the existing customer.",
          );
        if (
          old &&
          (old.password_hash || old.google_sub) &&
          input.email !== old.email
        )
          fail(
            422,
            "LOGIN_EMAIL_READ_ONLY",
            "The linked website login email requires a separate verified change process.",
          );
        if (old) {
          const notesChanged = (old.internal_notes || "") !== input.notes;
          await connection.execute(
            "UPDATE users SET name=?,phone=?,phone_e164=?,phone_country=?,email=?,alternate_phone=?,customer_type=?,customer_group=?,active=?,internal_notes=?,updated_by=?,notes_updated_by=IF(?, ?,notes_updated_by),notes_updated_at=IF(?,UTC_TIMESTAMP(),notes_updated_at),customer_revision=customer_revision+1 WHERE id=?",
            [
              input.name,
              phone.number,
              phone.number,
              phone.country,
              input.email,
              alternate,
              customerType,
              customerGroup,
              input.status === "Active",
              input.notes,
              req.admin.id,
              notesChanged,
              req.admin.id,
              notesChanged,
              id,
            ],
          );
          if (input.status === "Inactive")
            await connection.execute("DELETE FROM sessions WHERE user_id=?", [
              id,
            ]);
          if (
            old.email !== input.email ||
            old.phone_e164 !== phone.number ||
            input.status === "Inactive"
          )
            await connection.execute(
              "DELETE FROM signup_verifications WHERE link_user_id=?",
              [id],
            );
        } else {
          await connection.execute(
            "INSERT INTO users(id,name,phone,phone_e164,phone_country,email,alternate_phone,active,registration_source,customer_type,customer_group,internal_notes,created_by,updated_by,notes_updated_by,notes_updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,IF(?,UTC_TIMESTAMP(),NULL))",
            [
              id,
              input.name,
              phone.number,
              phone.number,
              phone.country,
              input.email,
              alternate,
              input.status === "Active",
              customerRegistrationFor("admin").registrationSource,
              customerType,
              customerGroup,
              input.notes,
              req.admin.id,
              req.admin.id,
              input.notes ? req.admin.id : null,
              Boolean(input.notes),
            ],
          );
        }
        await saveAddresses(connection, id, input.addresses);
      });
    } catch (error) {
      duplicateError(error);
    }
    return ok(res, { id }, req.params.id ? 200 : 201);
  }
  router.post("/", save);
  router.patch("/:id", save);
  router.patch("/:id/status", async (req, res) => {
    const id = parse(idSchema, req.params.id),
      input = parse(
        z
          .object({
            status: z.enum(["Active", "Inactive"]),
            expectedRevision: z.number().int().nonnegative(),
          })
          .strict(),
        req.body,
      );
    await transaction(pool, async (connection) => {
      await lockedCustomer(connection, id, input.expectedRevision);
      await connection.execute(
        "UPDATE users SET active=?,updated_by=?,customer_revision=customer_revision+1 WHERE id=?",
        [input.status === "Active", req.admin.id, id],
      );
      if (input.status === "Inactive") {
        await connection.execute("DELETE FROM sessions WHERE user_id=?", [id]);
        await connection.execute(
          "DELETE FROM signup_verifications WHERE link_user_id=?",
          [id],
        );
      }
    });
    return ok(res, { saved: true });
  });
  router.patch("/:id/notes", async (req, res) => {
    const id = parse(idSchema, req.params.id),
      input = parse(
        z
          .object({
            notes: z.string().trim().max(10000),
            expectedRevision: z.number().int().nonnegative(),
          })
          .strict(),
        req.body,
      );
    await transaction(pool, async (connection) => {
      await lockedCustomer(connection, id, input.expectedRevision);
      await connection.execute(
        "UPDATE users SET internal_notes=?,notes_updated_by=?,notes_updated_at=UTC_TIMESTAMP(),updated_by=?,customer_revision=customer_revision+1 WHERE id=?",
        [input.notes, req.admin.id, req.admin.id, id],
      );
    });
    return ok(res, { saved: true });
  });
  async function address(req, res) {
    const id = parse(idSchema, req.params.id),
      input = parse(
        z
          .object({
            address: addressSchema,
            expectedRevision: z.number().int().nonnegative(),
          })
          .strict(),
        req.body,
      );
    if (req.params.addressId)
      input.address.id = parse(idSchema, req.params.addressId);
    else if (input.address.id)
      fail(
        422,
        "INVALID_ADDRESS",
        "Do not supply an ID when adding an address.",
      );
    await transaction(pool, async (connection) => {
      await lockedCustomer(connection, id, input.expectedRevision);
      await saveAddresses(connection, id, [input.address]);
      await connection.execute(
        "UPDATE users SET updated_by=?,customer_revision=customer_revision+1 WHERE id=?",
        [req.admin.id, id],
      );
    });
    return ok(res, { saved: true }, req.params.addressId ? 200 : 201);
  }
  router.post("/:id/addresses", address);
  router.patch("/:id/addresses/:addressId", address);
  return router;
}
