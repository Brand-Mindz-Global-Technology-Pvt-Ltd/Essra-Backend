import { orderChannelDetails } from './orderChannel.js';
import { fail } from "./http.js";
import { publicOrderNumber } from './orderNumber.js';

// Reused by global order management and customer-scoped history. The optional
// customer predicate is enforced in SQL, never only by the browser.
export async function adminOrderDetails(pool, id, customerId) {
  const [rows] = await pool.execute(
    `SELECT o.id,o.order_channel,o.order_type,o.sales_org,o.customer_group,o.customer_type,o.order_number,o.public_order_number,o.status,o.fulfillment_status,o.currency,o.total,o.subtotal,o.shipping_amount,o.tax_amount,o.discount_amount,o.coupon_code,o.payment_status,o.payment_method,o.payment_environment,o.shipping_address,o.billing_address,o.items,o.tracking_number,o.shipping_provider,o.shipped_at,o.delivered_at,o.updated_at,o.created_at,u.name customer,u.email,u.phone FROM account_orders o JOIN users u ON u.id=o.user_id WHERE o.id=? AND COALESCE(o.payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(o.payment_status,''))<>'test_paid'${customerId ? " AND o.user_id=? AND LOWER(o.status)<>'test'" : ""}`,
    [id, ...(customerId ? [customerId] : [])],
  );
  if (!rows.length) fail(404, "NOT_FOUND", "Order not found.");
  const row = rows[0];
  const [items] = await pool.execute(
    "SELECT i.id,i.product_id,i.sku,i.product_name,i.quantity,i.unit_price,i.line_total,p.image,p.weight FROM account_order_items i LEFT JOIN products p ON p.id=i.product_id WHERE i.order_id=? ORDER BY i.id",
    [id],
  );
  const [productIssues]=await pool.execute('SELECT id,item_id itemId,issue_type issueType,description,created_at createdAt FROM customer_product_issues WHERE order_id=? ORDER BY created_at,id',[id]);
  const [fulfillmentEvents] = await pool.execute(
    `SELECT e.id,e.previous_status previousStatus,e.fulfillment_status status,
            e.tracking_number trackingNumber,e.shipping_provider shippingProvider,
            e.note,e.created_at createdAt,a.name changedBy
     FROM account_order_fulfillment_events e
     LEFT JOIN admin a ON a.id=e.changed_by
     WHERE e.order_id=? ORDER BY e.created_at,e.id`,
    [id],
  );
  const [cashfreeTransactions] = await pool.execute(
    `SELECT t.id,t.attempt_id attemptId,t.provider_reference reference,t.kind,t.status,t.amount,t.currency,t.transaction_at transactionAt,'Cashfree' source
     FROM cashfree_payment_transactions t
     JOIN cashfree_payment_attempts a ON a.id=t.attempt_id
     WHERE t.order_id=? AND a.payment_environment<>'sandbox'
     UNION ALL
     SELECT f.id,NULL attemptId,f.reference,f.kind,f.status,f.amount,f.currency,f.transaction_at,'AdminVerified' source
     FROM order_financial_records f WHERE f.order_id=?
     ORDER BY transactionAt,id`,
    [id, id],
  );
  const refundRecords = cashfreeTransactions
    .filter((record) => record.kind === 'Refund')
    .map((record) => ({ ...record, amount: String(record.amount) }));
  const paymentAttempts = [...new Set(cashfreeTransactions
    .filter((record) => record.source === 'Cashfree')
    .map((record) => record.attemptId))];
  const grossPaid = cashfreeTransactions
    .filter((record) => record.kind === 'Payment' && record.status === 'Completed')
    .reduce((sum, record) => sum + Number(record.amount), 0);
  const refundedAmount = refundRecords
    .filter((record) => record.status === 'Completed')
    .reduce((sum, record) => sum + Number(record.amount), 0);
  const pendingRefundAmount = refundRecords
    .filter((record) => record.status === 'Pending')
    .reduce((sum, record) => sum + Number(record.amount), 0);
  const effectivePaymentStatus =
    refundedAmount > 0 && grossPaid > 0 && refundedAmount >= grossPaid
      ? 'refunded'
      : refundedAmount > 0
        ? 'partially_refunded'
        : row.payment_status;
  const legacy =
    typeof row.items === "string" ? JSON.parse(row.items) : row.items;
  return {
    id: row.id,
    productIssues,
    number: publicOrderNumber(row.public_order_number, row.order_number),
    couponCode: row.coupon_code || null,
    ...orderChannelDetails(row.order_channel),
    orderType: row.order_type || "ORDER",
    customerType: row.customer_type || "Unverified",
    salesOrg: row.sales_org || "CHEN",
    customerGroup: row.customer_group || "",
    invoiceNumber: ['sandbox','unknown'].includes(row.payment_environment) ? null : `INV-${row.order_number}`,
    invoiceAvailable: !['sandbox','unknown'].includes(row.payment_environment),
    paymentEnvironment: row.payment_environment,
    testPayment: row.payment_environment === 'sandbox',
    customer: row.customer,
    email: row.email,
    status: row.status,
    fulfillmentStatus: row.fulfillment_status,
    fulfillmentEvents,
    currency: row.currency,
    total: Number(row.total),
    subtotal: row.subtotal == null ? null : Number(row.subtotal),
    shipping: row.shipping_amount == null ? null : Number(row.shipping_amount),
    tax: row.tax_amount == null ? null : Number(row.tax_amount),
    discount: row.discount_amount == null ? null : Number(row.discount_amount),
    paymentStatus: effectivePaymentStatus,
    paymentAttempts,
    refundRecords,
    refundedAmount: refundedAmount.toFixed(2),
    pendingRefundAmount: pendingRefundAmount.toFixed(2),
    paymentMethod: row.payment_method,
    shippingAddress:
      typeof row.shipping_address === "string"
        ? JSON.parse(row.shipping_address)
        : row.shipping_address,
    billingAddress:
      typeof row.billing_address === "string"
        ? JSON.parse(row.billing_address)
        : row.billing_address,
    billingSameAsShipping: !row.billing_address,
    phone: row.phone,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trackingNumber: row.tracking_number,
    shippingProvider: row.shipping_provider,
    shippedAt: row.shipped_at,
    deliveredAt: row.delivered_at,
    items: items.length
      ? items.map((item) => ({
          id: item.id,
          productId: item.product_id,
          sku: item.sku,
          name: item.product_name,
          image: item.image,
          weight: item.weight,
          quantity: item.quantity,
          unitPrice: Number(item.unit_price),
          lineTotal: Number(item.line_total),
        }))
      : Array.isArray(legacy)
        ? legacy
        : [],
  };
}
