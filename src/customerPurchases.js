import { financialTotals } from './financialAmounts.js';
// One financial policy for the list, exports and customer profile. Decimal sums
// remain strings; no currency conversion or invented refund/channel data.
export const purchaseLimitations = [
  "Total Purchase Amount / Total Spend is verified Net Spend: completed collected payments minus completed refunds, separately by currency.",
  "Pending/failed transactions do not enter totals. Cancellation is not a refund. Historical status labels are not payment evidence; incomplete financial histories remain unavailable.",
];
const paid =
  "LOWER(payment_status)='paid' AND COALESCE(payment_environment,'production')='production' AND LOWER(status) NOT IN ('cancelled','canceled','refunded','partially_refunded','test')";

export async function customerPurchases(db, ids) {
  if (!ids.length) return new Map();
  const placeholders = ids.map(() => "?").join(",");
  const [orders] = await db.execute(
    `SELECT user_id,COUNT(*) total_orders,SUM(order_channel='Online' AND COALESCE(payment_environment,'production')='production') online_orders,SUM(order_channel='Offline') offline_orders,SUM(order_channel='Unverified') unverified_orders,MAX(created_at) last_order_at,SUM(CASE WHEN payment_status IS NULL OR payment_status='' THEN 1 ELSE 0 END) unknown_payments,SUM(CASE WHEN LOWER(status) IN ('cancelled','canceled') THEN 1 ELSE 0 END) cancelled_orders,MAX(CASE WHEN ${paid} THEN created_at ELSE NULL END) last_purchase_at FROM account_orders WHERE user_id IN (${placeholders}) AND LOWER(status)<>'test' AND COALESCE(payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(payment_status,''))<>'test_paid' GROUP BY user_id`,
    ids,
  );
  const amounts = await financialTotals(db,{customerIds:ids});
  return new Map(
    ids.map((id) => {
      const row = orders.find((order) => order.user_id === id);
      return [
        id,
        {
          totalOrders: Number(row?.total_orders || 0),
          onlineOrders: Number(row?.online_orders || 0),
          offlineOrders: Number(row?.offline_orders || 0),
          unverifiedOrders: Number(row?.unverified_orders || 0),
          lastOrderAt: row?.last_order_at || null,
          unknownPaymentOrders: Number(row?.unknown_payments || 0),
          cancelledOrders: Number(row?.cancelled_orders || 0),
          lastPurchaseAt: row?.last_purchase_at || null,
          purchaseTotals: amounts.filter(amount=>amount.customerId===id).map(({customerId,...amount})=>amount),
          financialInformationAvailable: amounts.filter(amount=>amount.customerId===id).every(amount=>amount.financialDataComplete),
          refundedAmounts: amounts.filter(amount=>amount.customerId===id).map(amount=>({currency:amount.currency,amount:amount.refundedAmount,limitation:amount.limitation})),
        },
      ];
    }),
  );
}
