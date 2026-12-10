// One financial policy for the list, exports and customer profile. Decimal sums
// remain strings; no currency conversion or invented refund/channel data.
export const purchaseLimitations = [
  "Purchase amounts include only recorded paid, non-cancelled purchases, separately by currency. Missing payment statuses are excluded.",
  "No verified refund amounts are stored. Totals are recorded paid amounts, not verified net receipts; refund-marked currencies show unavailable totals.",
];
const paid =
  "LOWER(payment_status)='paid' AND LOWER(status) NOT IN ('cancelled','canceled','refunded','partially_refunded','test')";

export async function customerPurchases(db, ids) {
  if (!ids.length) return new Map();
  const placeholders = ids.map(() => "?").join(",");
  const [orders] = await db.execute(
    `SELECT user_id,COUNT(*) total_orders,MAX(created_at) last_order_at,SUM(CASE WHEN payment_status IS NULL OR payment_status='' THEN 1 ELSE 0 END) unknown_payments,SUM(CASE WHEN LOWER(status) IN ('cancelled','canceled') THEN 1 ELSE 0 END) cancelled_orders,MAX(CASE WHEN ${paid} THEN created_at ELSE NULL END) last_purchase_at FROM account_orders WHERE user_id IN (${placeholders}) AND LOWER(status)<>'test' GROUP BY user_id`,
    ids,
  );
  const [amounts] = await db.execute(
    `SELECT user_id,currency,SUM(CASE WHEN ${paid} THEN total ELSE 0 END) paid_total,SUM(CASE WHEN LOWER(payment_status) IN ('refunded','partially_refunded') OR LOWER(status) IN ('refunded','partially_refunded') THEN 1 ELSE 0 END) unquantified_refunds FROM account_orders WHERE user_id IN (${placeholders}) AND LOWER(status) NOT IN ('cancelled','canceled','test') AND (LOWER(payment_status) IN ('paid','refunded','partially_refunded') OR LOWER(status) IN ('refunded','partially_refunded')) GROUP BY user_id,currency ORDER BY currency`,
    ids,
  );
  return new Map(
    ids.map((id) => {
      const row = orders.find((order) => order.user_id === id);
      return [
        id,
        {
          totalOrders: Number(row?.total_orders || 0),
          lastOrderAt: row?.last_order_at || null,
          unknownPaymentOrders: Number(row?.unknown_payments || 0),
          cancelledOrders: Number(row?.cancelled_orders || 0),
          lastPurchaseAt: row?.last_purchase_at || null,
          purchaseTotals: amounts
            .filter((amount) => amount.user_id === id)
            .map((amount) => ({
              currency: amount.currency,
              amount:
                Number(amount.unquantified_refunds) > 0
                  ? null
                  : String(amount.paid_total),
              limitation:
                Number(amount.unquantified_refunds) > 0
                  ? "Refund amount unavailable"
                  : null,
            })),
        },
      ];
    }),
  );
}
