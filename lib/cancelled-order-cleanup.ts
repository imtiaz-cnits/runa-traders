/**
 * Cancelled invoice financial cleanup.
 *
 * When ALL items of an invoice are cancelled (challan_status = "CANCELLED" and no order_details left),
 * the invoice must disappear from every financial total in the system:
 *   - Paid amount is refunded -> orders.paid_amount = 0 and its order_payment_details rows are removed
 *     (so Daily Ledger / Income-Expense / Sales Report / Dashboard / Customer profile stop counting it).
 *   - Any portion paid through a customer "Due Collection" (order_payment_details rows after the initial
 *     checkout row) is deducted from the matching customer_payment_details record(s) by exact timestamp window.
 *   - All invoice monetary fields (including previous_due_amount snapshot) are zeroed.
 *
 * All operations are idempotent: running them again on an already-cleaned invoice does nothing.
 */

const round2 = (n: number): number => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;

export interface CancelledCleanupResult {
  cleaned: boolean;
  orderNo?: string | null;
  refundedAmount: number;
  dueCollectionAdjusted: number;
}

const NOTHING: CancelledCleanupResult = {
  cleaned: false,
  refundedAmount: 0,
  dueCollectionAdjusted: 0,
};

/**
 * Clean the financial data of ONE fully cancelled invoice. Must run inside a transaction client (`tx`).
 */
export async function cleanupCancelledOrderFinancials(
  tx: any,
  orderId: bigint | number | string
): Promise<CancelledCleanupResult> {
  const id = BigInt(orderId);

  // Row lock so concurrent requests can never clean the same invoice twice
  await tx.$queryRawUnsafe("SELECT id FROM orders WHERE id = ? FOR UPDATE", id);

  const order = await tx.orders.findUnique({ where: { id } });
  if (!order || order.challan_status !== "CANCELLED") return NOTHING;

  // Safety: only a fully cancelled invoice (0 order_details left) is cleaned
  const remainingItems = await tx.order_details.count({ where: { order_id: id } });
  if (remainingItems > 0) return NOTHING;

  const payments = await tx.order_payment_details.findMany({
    where: { order_id: id },
    orderBy: { id: "asc" },
  });

  const paidTotal = round2(Number(order.paid_amount || 0));
  const subTotal = round2(Number(order.sub_total || 0));
  const delivery = round2(Number(order.delivery_charge || 0));
  const discount = round2(Number(order.discount_amount || 0));
  const returnAdj = round2(Number(order.return_adjustment_amount || 0));
  const dueTotal = round2(Number(order.due_amount || 0));
  const prevDue = round2(Number(order.previous_due_amount || 0));

  const alreadyClean =
    payments.length === 0 &&
    paidTotal <= 0 &&
    subTotal <= 0 &&
    delivery <= 0 &&
    discount <= 0 &&
    returnAdj <= 0 &&
    dueTotal <= 0 &&
    prevDue <= 0;
  if (alreadyClean) return NOTHING;

  // The first payment row (index 0) is the initial POS checkout record; every later row (index > 0)
  // was posted by a customer Due Collection and corresponds to a customer_payment_details record.
  let totalDueCollectionAdjusted = 0;

  if (order.customer_id && payments.length > 1) {
    const duePaymentRows = payments.slice(1).filter((p: any) => Number(p.paid_amount || 0) > 0);

    for (const opd of duePaymentRows) {
      let remaining = round2(Number(opd.paid_amount || 0));
      if (remaining <= 0) continue;

      const opdTime = new Date(opd.created_at).getTime();
      const windowStart = new Date(opdTime - 5000);
      const windowEnd = new Date(opdTime + 5000);

      // 1. Prefer exact same-transaction match (within ±5 seconds of order_payment_details.created_at)
      let collections = await tx.customer_payment_details.findMany({
        where: {
          customer_id: order.customer_id,
          created_at: { gte: windowStart, lte: windowEnd },
        },
        orderBy: { id: "asc" },
      });

      // 2. Fallback to any collection created on or after the order if timestamps drifted
      if (collections.length === 0) {
        collections = await tx.customer_payment_details.findMany({
          where: {
            customer_id: order.customer_id,
            created_at: { gte: order.created_at },
          },
          orderBy: { id: "asc" },
        });
      }

      for (const c of collections) {
        if (remaining <= 0) break;
        const cPaid = parseFloat(String(c.paid_amount || "0"));
        if (!(cPaid > 0)) continue;

        const cut = Math.min(cPaid, remaining);
        const newPaid = Math.max(0, round2(cPaid - cut));
        const newPrevDue = Math.max(
          0,
          round2(parseFloat(String(c.previous_due_amount || "0")) - cut)
        );
        const cDiscount = parseFloat(String(c.discount_amount || "0"));

        if (newPaid <= 0 && !(cDiscount > 0)) {
          await tx.customer_payment_details.delete({ where: { id: c.id } });
        } else {
          await tx.customer_payment_details.update({
            where: { id: c.id },
            data: {
              paid_amount: String(newPaid),
              previous_due_amount: String(newPrevDue),
            },
          });
        }

        totalDueCollectionAdjusted = round2(totalDueCollectionAdjusted + cut);
        remaining = round2(remaining - cut);
      }
    }
  }

  // Remove the payment records of the cancelled invoice and zero all of its totals
  await tx.order_payment_details.deleteMany({ where: { order_id: id } });
  await tx.orders.update({
    where: { id },
    data: {
      sub_total: 0,
      delivery_charge: 0,
      discount_amount: 0,
      return_adjustment_amount: 0,
      paid_amount: 0,
      due_amount: 0,
      previous_due_amount: 0,
    },
  });

  return {
    cleaned: true,
    orderNo: order.order_no,
    refundedAmount: paidTotal,
    dueCollectionAdjusted: totalDueCollectionAdjusted,
  };
}

/**
 * Self-healing: finds every fully cancelled invoice that still carries money/payments and cleans it.
 * Cheap when nothing is pending and never throws.
 */
export async function reconcileCancelledOrders(db: any): Promise<void> {
  try {
    const candidates = await db.orders.findMany({
      where: {
        challan_status: "CANCELLED",
        OR: [
          { paid_amount: { gt: 0 } },
          { sub_total: { gt: 0 } },
          { due_amount: { gt: 0 } },
          { previous_due_amount: { gt: 0 } },
          { order_payment_details: { some: {} } },
        ],
      },
      select: { id: true },
    });

    for (const c of candidates) {
      await db.$transaction(async (tx: any) => {
        await cleanupCancelledOrderFinancials(tx, c.id);
      });
    }
  } catch (error) {
    console.error("Cancelled invoice reconcile error:", error);
  }
}
