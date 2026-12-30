import { customerPurchases,purchaseLimitations } from '../customerPurchases.js';
import { customerProfileRouter } from './customerProfile.routes.js';
import { customerEditingRouter } from './customerEditing.routes.js';
import { Router } from "express";
import { z } from "zod";
import { parse, ok } from "../http.js";
import { customerTypeForSource, customerCode } from "../customerRegistration.js";

const filters = z.object({
  search: z.string().trim().max(100).default(""),
  status: z.enum(["", "Active", "Inactive"]).default(""),
  customerType: z.enum(["", "B2B", "B2C", "Unverified"]).default(""),
  registrationSource: z
    .enum(["", "Website", "Admin", "Unverified"])
    .default(""),
});
const listing = filters
  .extend({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
const limitations = [
  "Legacy registration sources remain unverified until their original creation source is confirmed.",
  "Total Orders and Last Order Date include unpaid and cancelled orders, but exclude legacy test orders.",
  ...purchaseLimitations,
];

export function customerWhere(query) {
  const clauses = [],
    values = [];
  if (query.search) {
    const terms = ["u.id", "u.name", "u.email", "COALESCE(u.phone,'')"].map(
      (column) => `LOCATE(?,${column})>0`,
    );
    values.push(...Array(4).fill(query.search));
    const reference = /^essra-0*([1-9][0-9]*)$/i.exec(query.search);
    if (reference) {
      terms.push('u.customer_number=?');
      values.push(reference[1]);
    }
    if (
      /^[+\d ().-]+$/.test(query.search) &&
      query.search.replace(/\D/g, "").length >= 3
    ) {
      terms.push(
        "LOCATE(?,REGEXP_REPLACE(COALESCE(u.phone,''),'[^0-9]',''))>0",
      );
      values.push(query.search.replace(/\D/g, ""));
    }
    clauses.push(`(${terms.join(" OR ")})`);
  }
  if (query.status) {
    clauses.push("u.active=?");
    values.push(query.status === "Active" ? 1 : 0);
  }
  if (query.registrationSource) {
    if (query.registrationSource === "Unverified") clauses.push("u.registration_source IS NULL");
    else {
      clauses.push("u.registration_source=?");
      values.push(query.registrationSource);
    }
  }
  if (query.customerType) {
    if (query.customerType === "Unverified") clauses.push("u.customer_type IS NULL");
    else {
      clauses.push("u.customer_type=?");
      values.push(query.customerType);
    }
  }
  return {
    sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "",
    values,
  };
}

async function customers(db, where, limit, offset) {
  const [rows] = await db.execute(
    `SELECT u.id,CAST(u.customer_number AS CHAR) customer_number,u.name,u.email,u.phone,u.active,u.created_at,u.registration_source,u.customer_type,u.customer_group FROM users u${where.sql} ORDER BY u.created_at DESC,u.id LIMIT ${limit} OFFSET ${offset}`,
    where.values,
  );
  if (!rows.length) return [];
  const summaries=await customerPurchases(db,rows.map(row=>row.id));
  return rows.map((row) => {
    const summary=summaries.get(row.id);
    return {
      id: row.id,
      customerCode: customerCode(row.customer_number),
      name: row.name,
      phone: row.phone,
      email: row.email,
      registrationSource: row.registration_source || null,
      customerType: customerTypeForSource(row.registration_source, row.customer_type),
      customerGroup: row.customer_group || "",
      totalOrders:summary.totalOrders,lastOrderAt:summary.lastOrderAt,purchaseTotals:summary.purchaseTotals,unknownPaymentOrders:summary.unknownPaymentOrders,
      createdAt: row.created_at,
      status: row.active ? "Active" : "Inactive",
    };
  });
}

const columns = [
  ["customerCode", "Customer ID"],
  ["name", "Customer Name"],
  ["phone", "Mobile Number"],
  ["email", "Email Address"],
  ["customerType", "Customer Type"],
  ["customerGroup", "Customer Group"],
  ["registrationSource", "Registration Source"],
  ["totalOrders", "Total Orders"],
  ["purchaseTotals", "Total Purchase Amount"],
  ["lastOrderAt", "Last Order Date"],
  ["createdAt", "Registration Date"],
  ["status", "Customer Status"],
  ["purchaseBasis", "Purchase Calculation Notes"],
];
function date(value) {
  return value ? new Date(value).toISOString() : "";
}
export function customerCsvRow(row) {
  return (
    columns
      .map(([key]) => {
        let value =
          key === "purchaseBasis"
            ? "Verified Net Spend = completed collected payments minus completed refunds, separately by currency; incomplete financial histories unavailable."
            : key === "purchaseTotals"
              ? row.purchaseTotals
                  .map(
                    (total) =>
                      `${total.currency} ${total.amount ?? "Unavailable (financial history incomplete)"}`,
                  )
                  .join("; ") || "No recorded paid purchases"
              : ["lastOrderAt", "createdAt"].includes(key)
                ? date(row[key])
                : ["registrationSource", "customerType"].includes(key)
                  ? row[key] || "Unverified"
                  : (row[key] ?? "");
        value = String(value);
        if (/^[\s\u0000-\u001f]*[=+@-]/.test(value)) value = `'${value}`;
        return `"${value.replaceAll('"', '""')}"`;
      })
      .join(",") + "\r\n"
  );
}
async function write(res, chunk) {
  if (res.destroyed) throw new Error("Export connection closed.");
  if (res.write(chunk)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", drained);
      res.off("close", closed);
      res.off("error", closed);
    };
    const drained = () => {
      cleanup();
      resolve();
    };
    const closed = () => {
      cleanup();
      reject(new Error("Export connection closed."));
    };
    res.once("drain", drained);
    res.once("close", closed);
    res.once("error", closed);
  });
}

export function customerRouter(pool) {
  const router = Router(); // Mounted behind adminMiddleware by adminRouter.
  router.get("/", async (req, res) => {
    const query = parse(listing, req.query),
      where = customerWhere(query);
    const [[count]] = await pool.execute(
      `SELECT COUNT(*) total FROM users u${where.sql}`,
      where.values,
    );
    const items = await customers(
      pool,
      where,
      query.pageSize,
      (query.page - 1) * query.pageSize,
    );
    return ok(res, {
      items,
      total: Number(count.total),
      page: query.page,
      pageSize: query.pageSize,
      statuses: ["Active", "Inactive"],
      customerTypes: ["B2B", "B2C", "Unverified"],
      registrationSources: ["Website", "Admin", "Unverified"],
      capabilities: {
        create: true,
        view: true,
        update: true,
        orderHistory: true,
        delete: false,
        export: true,
      },
      limitations,
    });
  });
  router.get("/export", async (req, res) => {
    const query = parse(filters.strict(), req.query),
      where = customerWhere(query);
    const connection = await pool.getConnection();
    try {
      // Every exported batch sees the same rows and financial state.
      await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await connection.query(
        "START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT",
      );
      let offset = 0,
        batch = await customers(connection, where, 500, offset);
      res.set({
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="essra-customers.csv"',
        "Cache-Control": "no-store",
      });
      await write(
        res,
        "\uFEFF" + columns.map(([, label]) => `"${label}"`).join(",") + "\r\n",
      );
      while (batch.length) {
        for (const row of batch) await write(res, customerCsvRow(row));
        offset += batch.length;
        batch =
          batch.length === 500
            ? await customers(connection, where, 500, offset)
            : [];
      }
      await connection.commit();
      res.end();
    } catch (error) {
      await connection.rollback();
      if (res.headersSent) res.destroy();
      else throw error;
    } finally {
      connection.release();
    }
  });
  router.use(customerProfileRouter(pool));
  router.use(customerEditingRouter(pool));
  return router;
}
