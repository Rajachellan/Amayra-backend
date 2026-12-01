import mongoose from "mongoose";
import { Coupon, type CouponDoc } from "./coupon.model.js";
import { Order } from "../order/model.js";

/**
 * Filter matching orders that actually consumed a coupon
 * (paid prepaid orders, confirmed COD orders, or store credit orders; excludes cancelled/failed/unpaid).
 */
export const COUPON_CONSUMED_ORDER_FILTER = {
  orderStatus: { $nin: ["CANCELLED", "RTO"] },
  status: { $nin: ["cancelled", "failed"] },
  $or: [
    { paymentStatus: { $in: ["CAPTURED", "COD_PENDING", "COD_COLLECTED"] } },
    { status: { $in: ["paid", "processing", "shipped", "delivered"] } },
  ],
};

export type CouponUsageSummary = {
  totalUses: number;
  uniqueUsersCount: number;
  totalDiscountGiven: number;
};

/**
 * Atomically increments Coupon.timesUsed when an order is confirmed/paid.
 * Safe to call inside a MongoDB transaction.
 */
export async function recordCouponRedemption(args: {
  couponCode?: string | null;
  session?: mongoose.ClientSession;
}): Promise<void> {
  const code = args.couponCode?.trim().toUpperCase();
  if (!code) return;

  await Coupon.updateOne(
    { code },
    { $inc: { timesUsed: 1 } },
    args.session ? { session: args.session } : undefined
  );
}

/**
 * Returns live usage statistics for a list of coupon codes aggregated from confirmed/paid orders.
 */
export async function getCouponUsageStatsMap(
  codes: string[]
): Promise<Map<string, CouponUsageSummary>> {
  const map = new Map<string, CouponUsageSummary>();
  const normalizedCodes = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (normalizedCodes.length === 0) return map;

  const rows = await Order.aggregate<{
    _id: string;
    totalUses: number;
    uniqueUsers: mongoose.Types.ObjectId[];
    totalDiscountGiven: number;
  }>([
    {
      $match: {
        couponCode: { $in: normalizedCodes },
        ...COUPON_CONSUMED_ORDER_FILTER,
      },
    },
    {
      $group: {
        _id: "$couponCode",
        totalUses: { $sum: 1 },
        uniqueUsers: { $addToSet: "$customer" },
        totalDiscountGiven: { $sum: { $ifNull: ["$couponDiscount", 0] } },
      },
    },
  ]);

  for (const row of rows) {
    const uniqueUsersCount = Array.isArray(row.uniqueUsers)
      ? row.uniqueUsers.filter(Boolean).length
      : 0;
    map.set(row._id, {
      totalUses: row.totalUses || 0,
      uniqueUsersCount,
      totalDiscountGiven: Math.round(row.totalDiscountGiven || 0),
    });
  }

  return map;
}

/**
 * Computes usage counts for a single coupon code (and optionally a specific customer)
 * to enforce usageLimit, maxUsers (unique people), and perUserLimit.
 */
export async function getSingleCouponUsageMetrics(args: {
  code: string;
  userId?: string;
}): Promise<{
  totalOrderUses: number;
  uniqueUsersCount: number;
  userUsesCount: number;
  hasUserUsedBefore: boolean;
}> {
  const code = args.code.trim().toUpperCase();

  const [aggResult] = await Order.aggregate<{
    totalUses: number;
    uniqueUsers: mongoose.Types.ObjectId[];
  }>([
    {
      $match: {
        couponCode: code,
        ...COUPON_CONSUMED_ORDER_FILTER,
      },
    },
    {
      $group: {
        _id: "$couponCode",
        totalUses: { $sum: 1 },
        uniqueUsers: { $addToSet: "$customer" },
      },
    },
  ]);

  const totalOrderUses = aggResult?.totalUses || 0;
  const uniqueUsers = (aggResult?.uniqueUsers || []).filter(Boolean);
  const uniqueUsersCount = uniqueUsers.length;

  let userUsesCount = 0;
  let hasUserUsedBefore = false;

  if (args.userId && mongoose.Types.ObjectId.isValid(args.userId)) {
    const uid = new mongoose.Types.ObjectId(args.userId);
    hasUserUsedBefore = uniqueUsers.some((id) => id.toString() === uid.toString());
    if (hasUserUsedBefore) {
      userUsesCount = await Order.countDocuments({
        couponCode: code,
        customer: uid,
        ...COUPON_CONSUMED_ORDER_FILTER,
      });
    }
  }

  return {
    totalOrderUses,
    uniqueUsersCount,
    userUsesCount,
    hasUserUsedBefore,
  };
}

/**
 * Pure validation helper for coupon usage limits (total uses, max unique people, per-user limit).
 * Returns an error message string if a limit is exceeded, or null if valid.
 */
export function evaluateCouponUsageLimits(params: {
  code: string;
  usageLimit?: number | null;
  maxUsers?: number | null;
  perUserLimit?: number | null;
  timesUsed: number;
  totalOrderUses: number;
  uniqueUsersCount: number;
  userUsesCount: number;
  hasUserUsedBefore: boolean;
  hasUserId: boolean;
}): string | null {
  const effectiveTotalUses = Math.max(params.timesUsed || 0, params.totalOrderUses || 0);

  if (
    params.usageLimit != null &&
    params.usageLimit > 0 &&
    effectiveTotalUses >= params.usageLimit
  ) {
    return `Coupon ${params.code} usage limit reached`;
  }

  if (params.maxUsers != null && params.maxUsers > 0) {
    // If max unique people reached and this customer hasn't already used it (or guest), block it
    if (
      params.uniqueUsersCount >= params.maxUsers &&
      (!params.hasUserId || !params.hasUserUsedBefore)
    ) {
      return `Coupon ${params.code} has reached its limit of ${params.maxUsers} ${params.maxUsers === 1 ? "person" : "people"}`;
    }
  }

  if (
    params.perUserLimit != null &&
    params.perUserLimit > 0 &&
    params.hasUserId &&
    params.userUsesCount >= params.perUserLimit
  ) {
    return `You have already used coupon ${params.code} the maximum allowed ${params.perUserLimit} ${params.perUserLimit === 1 ? "time" : "times"}`;
  }

  return null;
}

/**
 * Fetches detailed breakdown of all customers and orders that redeemed a specific coupon.
 */
export async function getCouponUsageDetails(couponDoc: CouponDoc) {
  const code = couponDoc.code.trim().toUpperCase();

  const orders = await Order.find({
    couponCode: code,
    ...COUPON_CONSUMED_ORDER_FILTER,
  })
    .populate("customer", "name email phone")
    .sort({ createdAt: -1 })
    .select(
      "orderNumber customer shippingAddress.fullName shippingAddress.phone couponDiscount total paymentMethod paymentStatus orderStatus createdAt"
    )
    .lean();

  const customerMap = new Map<
    string,
    {
      customerId: string;
      name: string;
      email: string;
      phone: string;
      usesCount: number;
      totalDiscount: number;
      totalSpent: number;
      lastUsedAt: Date;
      orders: Array<{
        orderId: string;
        orderNumber: string;
        discount: number;
        total: number;
        paymentMethod: string;
        orderStatus: string;
        createdAt: Date;
      }>;
    }
  >();

  let totalDiscountGiven = 0;

  for (const ord of orders as any[]) {
    const cust = ord.customer;
    const customerId = cust?._id ? cust._id.toString() : String(cust || "unknown");
    const name = cust?.name || ord.shippingAddress?.fullName || "Customer";
    const email = cust?.email || "";
    const phone = cust?.phone || ord.shippingAddress?.phone || "";
    const discount = Math.round(Number(ord.couponDiscount) || 0);
    const total = Math.round(Number(ord.total) || 0);
    totalDiscountGiven += discount;

    const existing = customerMap.get(customerId);
    const orderEntry = {
      orderId: ord._id.toString(),
      orderNumber: ord.orderNumber,
      discount,
      total,
      paymentMethod: ord.paymentMethod || "PREPAID",
      orderStatus: ord.orderStatus || "CONFIRMED",
      createdAt: ord.createdAt,
    };

    if (existing) {
      existing.usesCount += 1;
      existing.totalDiscount += discount;
      existing.totalSpent += total;
      if (new Date(ord.createdAt) > new Date(existing.lastUsedAt)) {
        existing.lastUsedAt = ord.createdAt;
      }
      existing.orders.push(orderEntry);
    } else {
      customerMap.set(customerId, {
        customerId,
        name,
        email,
        phone,
        usesCount: 1,
        totalDiscount: discount,
        totalSpent: total,
        lastUsedAt: ord.createdAt,
        orders: [orderEntry],
      });
    }
  }

  const users = Array.from(customerMap.values()).sort(
    (a, b) => new Date(b.lastUsedAt).getTime() - new Date(a.lastUsedAt).getTime()
  );

  const totalUses = Math.max(couponDoc.timesUsed || 0, orders.length);
  const uniqueUsersCount = users.length;

  return {
    coupon: {
      _id: couponDoc._id.toString(),
      code: couponDoc.code,
      title: couponDoc.title || "",
      discountType: couponDoc.discountType,
      discountValue: couponDoc.discountValue,
      usageLimit: couponDoc.usageLimit ?? null,
      maxUsers: (couponDoc as any).maxUsers ?? null,
      perUserLimit: couponDoc.perUserLimit ?? null,
      timesUsed: totalUses,
      uniqueUsersCount,
      totalDiscountGiven: Math.round(totalDiscountGiven),
    },
    users,
    totalOrders: orders.length,
  };
}
