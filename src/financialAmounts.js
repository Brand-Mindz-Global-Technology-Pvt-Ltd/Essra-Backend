// Existing order/ledger schema has two decimal places. Never convert money to Number.
export function minorUnits(value) {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(text))
    throw new TypeError("Invalid decimal amount");
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}
export function decimalAmount(value) {
  const negative = value < 0n;
  const amount = negative ? -value : value;
  return `${negative ? "-" : ""}${amount / 100n}.${String(amount % 100n).padStart(2, "0")}`;
}
export async function financialTotals(db, { customerIds = [], orderId } = {}) {
  if (!orderId && !customerIds.length) return [];
  const scope = orderId
    ? "o.id=?"
    : `o.user_id IN (${customerIds.map(() => "?").join(",")})`;
  const [rows] = await db.execute(
    `SELECT o.user_id,o.currency,COUNT(*) order_count,
    SUM(CASE WHEN c.history_complete=1 THEN 0 ELSE 1 END) incomplete_orders,
    SUM(COALESCE(f.gross_paid,0)) gross_paid,SUM(COALESCE(f.refunded,0)) refunded
    FROM account_orders o LEFT JOIN order_financial_reconciliations c ON c.order_id=o.id
    LEFT JOIN (SELECT order_id,SUM(CASE WHEN kind='Payment' AND status='Completed' THEN amount ELSE 0 END) gross_paid,
      SUM(CASE WHEN kind='Refund' AND status='Completed' THEN amount ELSE 0 END) refunded FROM (
        SELECT order_id,kind,status,amount FROM order_financial_records
        UNION ALL SELECT t.order_id,t.kind,t.status,t.amount FROM cashfree_payment_transactions t
          JOIN cashfree_payment_attempts a ON a.id=t.attempt_id
          WHERE a.payment_environment='production'
      ) all_financial_records GROUP BY order_id) f ON f.order_id=o.id
    WHERE ${scope} AND LOWER(o.status)<>'test' GROUP BY o.user_id,o.currency ORDER BY o.currency`,
    orderId ? [orderId] : customerIds,
  );
  return rows.map((row) => {
    const gross = String(row.gross_paid || "0.00"),
      refunded = String(row.refunded || "0.00");
    const net = decimalAmount(minorUnits(gross) - minorUnits(refunded));
    const complete = Number(row.incomplete_orders) === 0;
    return {
      customerId: row.user_id,
      currency: row.currency,
      amount: complete ? net : null,
      grossPaidAmount: complete ? gross : null,
      refundedAmount: complete ? refunded : null,
      netSpend: complete ? net : null,
      verifiedGrossPaidAmount: gross,
      verifiedRefundedAmount: refunded,
      verifiedNetSpend: net,
      financialDataComplete: complete,
      incompleteOrders: Number(row.incomplete_orders || 0),
      limitation: complete ? null : "Financial history incomplete",
    };
  });
}
