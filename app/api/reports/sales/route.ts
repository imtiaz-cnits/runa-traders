import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getAuthUser } from "@/lib/auth";
import { reconcileCancelledOrders } from "@/lib/cancelled-order-cleanup";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const startDate = searchParams.get("start_date");
    const endDate = searchParams.get("end_date");
    const customerId = searchParams.get("customer_id");
    const search = searchParams.get("search")?.trim().toLowerCase();

    await reconcileCancelledOrders(prisma);

    const where: any = {
      challan_status: { not: "CANCELLED" },
    };
    const dueWhere: any = {};

    if (startDate && endDate) {
      const rangeStart = new Date(`${startDate}T00:00:00.000+06:00`);
      const rangeEnd = new Date(`${endDate}T23:59:59.999+06:00`);
      const rangeStartUtcDate = new Date(`${startDate}T00:00:00.000Z`);
      const rangeEndUtcDate = new Date(`${endDate}T23:59:59.999Z`);

      where.OR = [
        { created_at: { gte: rangeStart, lte: rangeEnd } },
        { invoice_date: { gte: rangeStartUtcDate, lte: rangeEndUtcDate } },
      ];
      dueWhere.OR = [
        { created_at: { gte: rangeStart, lte: rangeEnd } },
        { due_collection_date: { gte: rangeStartUtcDate, lte: rangeEndUtcDate } },
      ];
    } else if (startDate) {
      const rangeStart = new Date(`${startDate}T00:00:00.000+06:00`);
      const rangeStartUtcDate = new Date(`${startDate}T00:00:00.000Z`);
      where.OR = [
        { created_at: { gte: rangeStart } },
        { invoice_date: { gte: rangeStartUtcDate } },
      ];
      dueWhere.OR = [
        { created_at: { gte: rangeStart } },
        { due_collection_date: { gte: rangeStartUtcDate } },
      ];
    } else if (endDate) {
      const rangeEnd = new Date(`${endDate}T23:59:59.999+06:00`);
      const rangeEndUtcDate = new Date(`${endDate}T23:59:59.999Z`);
      where.OR = [
        { created_at: { lte: rangeEnd } },
        { invoice_date: { lte: rangeEndUtcDate } },
      ];
      dueWhere.OR = [
        { created_at: { lte: rangeEnd } },
        { due_collection_date: { lte: rangeEndUtcDate } },
      ];
    }

    if (customerId && customerId !== "all") {
      where.customer_id = BigInt(customerId);
      dueWhere.customer_id = BigInt(customerId);
    }

    const [orders, dueCollectionRecords] = await Promise.all([
      prisma.orders.findMany({
        where,
        orderBy: { id: "desc" },
        include: {
          customers: {
            select: {
              id: true,
              customer_name: true,
              mobile: true,
            },
          },
          order_details: {
            include: {
              products: {
                select: {
                  id: true,
                  product_name: true,
                  cost_price: true,
                  sell_price: true,
                },
              },
            },
          },
          product_returns: {
            select: {
              id: true,
              amount: true,
            },
          },
        },
      }),
      prisma.customer_payment_details.findMany({
        where: dueWhere,
        orderBy: { id: "desc" },
        include: {
          customers: {
            select: {
              id: true,
              customer_name: true,
              mobile: true,
            },
          },
          users: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
    ]);

    let totalSalesAmount = 0;
    let totalCostAmount = 0;
    let totalGrossProfit = 0;
    let totalOrderPaidAmount = 0;
    let totalDueAmount = 0;
    let totalDiscountAmount = 0;
    let totalReturnAmount = 0;

    let formatted = orders.map((o) => {
      const returnAmount = o.product_returns.reduce(
        (sum, r) => sum + parseFloat(String(r.amount || 0)),
        0
      );

      let costSum = 0;
      let salesDetailsSum = 0;

      for (const d of o.order_details) {
        const qty = parseFloat(String(d.quantity || 0));
        const buyingPrice =
          parseFloat(String(d.products?.cost_price || 0)) ||
          parseFloat(String(d.price || 0));
        const sellingPrice = parseFloat(String(d.selling_price || 0));

        costSum += buyingPrice * qty;
        salesDetailsSum += sellingPrice * qty;
      }

      const subTotal = parseFloat(String(o.sub_total || salesDetailsSum));
      const discount = parseFloat(String(o.discount_amount || 0));
      const delivery = parseFloat(String(o.delivery_charge || 0));
      const netInvoiceAmount = subTotal - discount + delivery;
      const paid = parseFloat(String(o.paid_amount || 0));
      const due = parseFloat(String(o.due_amount || 0));
      const profit = netInvoiceAmount - costSum - returnAmount;

      totalSalesAmount += netInvoiceAmount;
      totalCostAmount += costSum;
      totalGrossProfit += profit;
      totalOrderPaidAmount += paid;
      totalDueAmount += due;
      totalDiscountAmount += discount;
      totalReturnAmount += returnAmount;

      const dateStr = o.invoice_date
        ? o.invoice_date.toISOString().split("T")[0]
        : o.created_at.toISOString().split("T")[0];

      return {
        id: Number(o.id),
        order_no: o.order_no || `#ORD-${o.id}`,
        customer_id: o.customer_id ? Number(o.customer_id) : null,
        customer_name: o.customers?.customer_name || "Walk-in Customer",
        customer_mobile: o.customers?.mobile || "",
        items_count: o.order_details.length,
        sub_total: subTotal,
        discount_amount: discount,
        delivery_charge: delivery,
        net_amount: netInvoiceAmount,
        cost_amount: costSum,
        profit_amount: profit,
        paid_amount: paid,
        due_amount: due,
        return_amount: returnAmount,
        date: dateStr,
        created_at: o.created_at,
      };
    });

    const totalDueCollected = dueCollectionRecords.reduce(
      (sum, d) => sum + parseFloat(String(d.paid_amount || "0")),
      0
    );

    // Match Dashboard Cash Collection logic: POS order payments + Customer due collections
    const totalPaidAmount = totalOrderPaidAmount + totalDueCollected;

    let formattedDueCollections = dueCollectionRecords.map((d) => {
      const colDateStr = d.due_collection_date
        ? d.due_collection_date.toISOString().split("T")[0]
        : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(d.created_at);

      return {
        id: Number(d.id),
        customer_id: Number(d.customer_id),
        customer_name: d.customers?.customer_name || "Walk-in Customer",
        customer_mobile: d.customers?.mobile || "",
        previous_due_amount: parseFloat(String(d.previous_due_amount || "0")),
        paid_amount: parseFloat(String(d.paid_amount || "0")),
        discount_amount: parseFloat(String(d.discount_amount || "0")),
        due_amount: parseFloat(String(d.due_amount || "0")),
        payment_method: d.payment_method || "Cash",
        transaction_id: d.transaction_id || null,
        payment_status: d.payment_status || "Paid",
        collected_by: d.users?.name || "System",
        date: colDateStr,
        created_at: d.created_at,
      };
    });

    if (search) {
      formatted = formatted.filter(
        (o) =>
          o.order_no.toLowerCase().includes(search) ||
          o.customer_name.toLowerCase().includes(search) ||
          o.customer_mobile.includes(search)
      );
      formattedDueCollections = formattedDueCollections.filter(
        (d) =>
          d.customer_name.toLowerCase().includes(search) ||
          d.customer_mobile.includes(search) ||
          d.payment_method.toLowerCase().includes(search) ||
          (d.transaction_id && d.transaction_id.toLowerCase().includes(search)) ||
          d.date.includes(search)
      );
    }

    const authUser = await getAuthUser(req);
    const isAdmin = !authUser || authUser.role === "admin" || authUser.role === "super_admin";

    const sanitizedData = isAdmin
      ? formatted
      : formatted.map((o) => ({
          ...o,
          profit_amount: 0,
        }));

    return NextResponse.json({
      status: "success",
      summary: {
        total_orders: formatted.length,
        total_sales_amount: totalSalesAmount,
        total_cost_amount: totalCostAmount,
        total_gross_profit: isAdmin ? totalGrossProfit : null,
        total_paid_amount: totalPaidAmount,
        total_order_paid_amount: totalOrderPaidAmount,
        total_due_collected: totalDueCollected,
        total_due_amount: totalDueAmount,
        total_discount_amount: totalDiscountAmount,
        total_return_amount: totalReturnAmount,
      },
      data: sanitizedData,
      due_collections: formattedDueCollections,
    });
  } catch (error: any) {
    console.error("Sales Report API Error:", error);
    return NextResponse.json(
      { status: "fail", message: error?.message || "Failed to generate sales report" },
      { status: 500 }
    );
  }
}
