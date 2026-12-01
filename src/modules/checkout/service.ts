import mongoose from "mongoose";
import { Product } from "../../models/Product.js";
import { Order } from "../../models/Order.js";
import { Payment } from "../../models/Payment.js";
import { PromotionalBanner } from "../../models/PromotionalBanner.js";
import { AppError } from "../../utils/AppError.js";

const publishedStatuses = ["published", null] as unknown[];

export type CheckoutLineInput = { slug: string; quantity: number };

export type ShippingAddressInput = {
  fullName: string;
  phone: string;
  line1: string;
  city: string;
  state: string;
  pincode: string;
  country?: string;
};

function normalizeOrderTotal(subtotal: number, taxPercent: number, shipping: number) {
  const tax = Math.round(subtotal * taxPercent);
  const total = Math.round(subtotal + tax + shipping);
  return { tax, total };
}

function todayOrderPrefix(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

export async function generateOrderNumber(): Promise<string> {
  const datePart = todayOrderPrefix();
  const prefix = `AMY-${datePart}-`;
  const count = await Order.countDocuments({
    orderNumber: new RegExp(`^${prefix.replace(/-/g, "\\-")}`),
  });
  const seq = String(count + 1).padStart(3, "0");
  return `${prefix}${seq}`;
}

import { calculateCartPricing } from "../pricing/pricing.service.js";

export async function buildOrderDraft(
  customerId: mongoose.Types.ObjectId,
  lines: CheckoutLineInput[],
  shippingAddress: ShippingAddressInput,
  couponCode?: string
): Promise<{
  orderNumber: string;
  items: {
    product?: mongoose.Types.ObjectId;
    name: string;
    slug: string;
    sku?: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
    image?: string;
    isPromotionalGift?: boolean;
    inventoryTracked?: boolean;
  }[];
  subtotal: number;
  discount: number;
  automaticDiscount: number;
  couponDiscount: number;
  taxableValue: number;
  gstRate: number;
  gstAmount: number;
  discountSlab: { minimumCartValue: number; discountPercentage: number };
  tax: number;
  shipping: number;
  total: number;
  couponCode?: string;
}> {
  if (!lines?.length) throw new AppError(400, "Cart is empty");

  // Calculate pricing using centralized pricing engine
  const pricing = await calculateCartPricing({
    items: lines.map((l) => ({ slug: l.slug, quantity: l.quantity })),
    couponCode,
    userId: customerId.toString(),
  });

  const items: {
    product?: mongoose.Types.ObjectId;
    name: string;
    slug: string;
    sku?: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
    image?: string;
    isPromotionalGift?: boolean;
    inventoryTracked?: boolean;
  }[] = [];

  for (const item of pricing.items) {
    items.push({
      product: new mongoose.Types.ObjectId(item.productId),
      name: item.name,
      slug: item.slug,
      sku: item.sku,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      lineTotal: item.lineTotal,
      image: item.image,
      isPromotionalGift: false,
      inventoryTracked: true,
    });
  }

  // Shipping charges: dynamic from admin settings via pricing engine
  const freeShippingThreshold =
    pricing.freeShippingThreshold != null && !isNaN(Number(pricing.freeShippingThreshold))
      ? Number(pricing.freeShippingThreshold)
      : 999;
  const shippingFee =
    pricing.shippingFee != null && !isNaN(Number(pricing.shippingFee))
      ? Number(pricing.shippingFee)
      : 199;
  const shipping =
    typeof pricing.shipping === "number" && !isNaN(pricing.shipping)
      ? pricing.shipping
      : pricing.subtotal > 0 && pricing.subtotal < freeShippingThreshold
        ? shippingFee
        : 0;

  // Free Gift (only if enabled in admin settings and threshold unlocked)
  if (pricing.freeGift?.enabled && pricing.freeGift?.unlocked) {
    let giftProduct = await Product.findOne({ sku: "GIFT799" }).lean();
    if (!giftProduct) {
      giftProduct = await Product.findOne({ isPromotionalGift: true }).lean();
    }

    items.push({
      product: giftProduct?._id as mongoose.Types.ObjectId | undefined,
      name: pricing.freeGift.name || giftProduct?.name || "Promotional Free Gift (Worth ₹799)",
      slug: giftProduct?.slug || "free-gift-worth-799",
      sku: "GIFT799",
      unitPrice: 0,
      quantity: 1,
      lineTotal: 0,
      image: giftProduct?.images?.[0] || "/images/gift-box.webp",
      isPromotionalGift: true,
      inventoryTracked: false,
    });
  }

  const finalTotal = Math.round(pricing.finalAmount + shipping);

  const addr = shippingAddress;
  const fullName = addr.fullName?.trim();
  const phone = addr.phone?.trim();
  const line1 = addr.line1?.trim();
  const city = addr.city?.trim();
  const state = addr.state?.trim();
  const pincode = addr.pincode?.trim();
  if (!fullName || !phone || !line1 || !city || !state || !pincode) {
    throw new AppError(400, "Complete shipping address required");
  }

  const orderNumber = await generateOrderNumber();

  return {
    orderNumber,
    items,
    subtotal: pricing.subtotal,
    discount: pricing.totalDiscount,
    automaticDiscount: pricing.automaticDiscount,
    couponDiscount: pricing.couponDiscount,
    taxableValue: pricing.taxableValue,
    gstRate: pricing.gstRate,
    gstAmount: pricing.gstAmount,
    discountSlab: pricing.discountSlab,
    tax: pricing.gstAmount,
    shipping,
    total: finalTotal,
    couponCode:
      pricing.appliedCoupon?.code || (couponCode ? couponCode.trim().toUpperCase() : undefined),
  };
}

export async function createPendingOrderFromDraft(args: {
  customerId: string;
  draft: Awaited<ReturnType<typeof buildOrderDraft>>;
  shippingAddress: ShippingAddressInput;
  razorpayOrderId: string;
  orderId?: mongoose.Types.ObjectId;
  storeCreditAmount?: number;
  storeCreditsUsed?: Array<{
    storeCreditId: mongoose.Types.ObjectId;
    creditNoteId: mongoose.Types.ObjectId;
    code: string;
    amount: number;
  }>;
  gaClientId?: string;
}) {
  const cid = new mongoose.Types.ObjectId(args.customerId);
  const d = args.draft;
  const storeCreditAmt = args.storeCreditAmount || 0;
  const payableAmount = Math.max(0, d.total - storeCreditAmt);

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const orderDocData: any = {
      orderNumber: d.orderNumber,
      customer: cid,
      gaClientId: args.gaClientId,
      items: d.items,
      shippingAddress: {
        fullName: args.shippingAddress.fullName.trim(),
        phone: args.shippingAddress.phone.trim(),
        line1: args.shippingAddress.line1.trim(),
        city: args.shippingAddress.city.trim(),
        state: args.shippingAddress.state.trim(),
        pincode: args.shippingAddress.pincode.trim(),
        country: (args.shippingAddress.country ?? "IN").trim() || "IN",
      },
      subtotal: d.subtotal,
      discount: d.discount,
      automaticDiscount: d.automaticDiscount,
      couponDiscount: d.couponDiscount,
      couponCode: d.couponCode,
      taxableValue: d.taxableValue,
      gstRate: d.gstRate,
      gstAmount: d.gstAmount,
      discountSlab: d.discountSlab,
      tax: d.tax,
      shipping: d.shipping,
      total: d.total,
      currency: "INR",
      storeCreditAmount: storeCreditAmt,
      storeCreditsUsed: args.storeCreditsUsed || [],
      status: "pending_payment",
      orderStatus: "PENDING",
      paymentStatus: "PENDING",
      shippingStatus: "NOT_CREATED",
      returnStatus: "NOT_REQUESTED",
      refundStatus: "NOT_APPLICABLE",
      paymentMethod: "PREPAID",
      paymentInfo: {
        provider: "RAZORPAY",
        razorpayOrderId: args.razorpayOrderId,
        status: "PENDING",
      },
      shippingInfo: {
        provider: "SHIPROCKET",
        status: "NOT_CREATED",
      },
    };

    if (args.orderId) {
      orderDocData._id = args.orderId;
    }

    const [order] = await Order.create([orderDocData], { session });

    // Create atomic inventory reservations within the same transaction
    const { createInventoryReservations } = await import("../inventory/inventory.service.js");
    await createInventoryReservations(session, cid, order._id, d.items);

    const amountPaise = Math.round(payableAmount * 100);

    const [payment] = await Payment.create(
      [
        {
          order: order._id,
          customer: cid,
          razorpayOrderId: args.razorpayOrderId,
          amount: amountPaise,
          currency: "INR",
          status: "created",
        },
      ],
      { session }
    );

    order.payment = payment._id;
    await order.save({ session });

    await session.commitTransaction();
    session.endSession();

    return { order, payment, payableAmount, amountPaise };
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
}

import { processPrepaidPaymentCapture, processPaymentFailure } from "../payment/payment.service.js";

export async function markOrderPaid(args: {
  paymentDocId: mongoose.Types.ObjectId;
  razorpayPaymentId?: string;
  razorpaySignature?: string | null;
  method?: string;
  appendRaw?: Record<string, unknown>;
}): Promise<{ alreadyDone: boolean }> {
  return processPrepaidPaymentCapture(args);
}

export async function markPaymentFailed(
  paymentId: mongoose.Types.ObjectId,
  reason?: string,
  appendRaw?: Record<string, unknown>
): Promise<void> {
  return processPaymentFailure(paymentId, reason, appendRaw);
}

export async function createCodOrderFromDraft(args: {
  customerId: string;
  draft: Awaited<ReturnType<typeof buildOrderDraft>>;
  shippingAddress: ShippingAddressInput;
  orderId?: mongoose.Types.ObjectId;
  storeCreditAmount?: number;
  storeCreditsUsed?: Array<{
    storeCreditId: mongoose.Types.ObjectId;
    creditNoteId: mongoose.Types.ObjectId;
    code: string;
    amount: number;
  }>;
  gaClientId?: string;
}) {
  const cid = new mongoose.Types.ObjectId(args.customerId);
  const d = args.draft;
  const storeCreditAmt = args.storeCreditAmount || 0;
  const codPayable = Math.max(0, d.total - storeCreditAmt);

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const orderDocData: any = {
      orderNumber: d.orderNumber,
      customer: cid,
      gaClientId: args.gaClientId,
      items: d.items,
      shippingAddress: {
        fullName: args.shippingAddress.fullName.trim(),
        phone: args.shippingAddress.phone.trim(),
        line1: args.shippingAddress.line1.trim(),
        city: args.shippingAddress.city.trim(),
        state: args.shippingAddress.state.trim(),
        pincode: args.shippingAddress.pincode.trim(),
        country: (args.shippingAddress.country ?? "IN").trim() || "IN",
      },
      subtotal: d.subtotal,
      discount: d.discount,
      automaticDiscount: d.automaticDiscount,
      couponDiscount: d.couponDiscount,
      couponCode: d.couponCode,
      taxableValue: d.taxableValue,
      gstRate: d.gstRate,
      gstAmount: d.gstAmount,
      discountSlab: d.discountSlab,
      tax: d.tax,
      shipping: d.shipping,
      total: d.total,
      currency: "INR",
      storeCreditAmount: storeCreditAmt,
      storeCreditsUsed: args.storeCreditsUsed || [],
      status: "processing", // Legacy: COD starts as processing
      orderStatus: "CONFIRMED",
      paymentStatus: "COD_PENDING",
      shippingStatus: "NOT_CREATED",
      returnStatus: "NOT_REQUESTED",
      refundStatus: "NOT_APPLICABLE",
      paymentMethod: "COD",
      paymentInfo: {
        provider: "COD",
        status: "COD_PENDING",
        codAmount: codPayable,
      },
      shippingInfo: {
        provider: "SHIPROCKET",
        status: "NOT_CREATED",
      },
    };

    if (args.orderId) {
      orderDocData._id = args.orderId;
    }

    const [createdOrder] = await Order.create([orderDocData], { session });

    const { decrementStockForOrder } = await import("../inventory/inventory.service.js");
    await decrementStockForOrder(session, createdOrder, "CUSTOMER");

    // Commit any reserved store credit within the same session
    if (args.storeCreditsUsed && args.storeCreditsUsed.length > 0) {
      const { commitStoreCreditReservations } = await import("../credit/credit.service.js");
      await commitStoreCreditReservations({ orderId: createdOrder._id, session });
    }

    // Record coupon redemption count atomically within the same session
    if (createdOrder.couponCode) {
      const { recordCouponRedemption } = await import("../coupon/coupon.service.js");
      await recordCouponRedemption({ couponCode: createdOrder.couponCode, session });
    }

    await session.commitTransaction();
    session.endSession();

    const { recordOrderEvent } = await import("../order/order.service.js");
    await recordOrderEvent({
      orderId: createdOrder._id,
      eventType: "ORDER_CREATED",
      previousStatus: undefined,
      newStatus: "CONFIRMED",
      source: "CUSTOMER",
      metadata: {
        paymentMethod: "COD",
        storeCreditAmount: storeCreditAmt,
        codAmount: codPayable,
      },
    });

    return createdOrder;
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
}

export async function createStoreCreditOrderFromDraft(args: {
  customerId: string;
  draft: Awaited<ReturnType<typeof buildOrderDraft>>;
  shippingAddress: ShippingAddressInput;
  orderId?: mongoose.Types.ObjectId;
  storeCreditAmount: number;
  storeCreditsUsed: Array<{
    storeCreditId: mongoose.Types.ObjectId;
    creditNoteId: mongoose.Types.ObjectId;
    code: string;
    amount: number;
  }>;
  gaClientId?: string;
}) {
  const cid = new mongoose.Types.ObjectId(args.customerId);
  const d = args.draft;

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const orderDocData: any = {
      orderNumber: d.orderNumber,
      customer: cid,
      gaClientId: args.gaClientId,
      items: d.items,
      shippingAddress: {
        fullName: args.shippingAddress.fullName.trim(),
        phone: args.shippingAddress.phone.trim(),
        line1: args.shippingAddress.line1.trim(),
        city: args.shippingAddress.city.trim(),
        state: args.shippingAddress.state.trim(),
        pincode: args.shippingAddress.pincode.trim(),
        country: (args.shippingAddress.country ?? "IN").trim() || "IN",
      },
      subtotal: d.subtotal,
      discount: d.discount,
      automaticDiscount: d.automaticDiscount,
      couponDiscount: d.couponDiscount,
      couponCode: d.couponCode,
      taxableValue: d.taxableValue,
      gstRate: d.gstRate,
      gstAmount: d.gstAmount,
      discountSlab: d.discountSlab,
      tax: d.tax,
      shipping: d.shipping,
      total: d.total,
      currency: "INR",
      storeCreditAmount: args.storeCreditAmount,
      storeCreditsUsed: args.storeCreditsUsed,
      status: "paid",
      orderStatus: "CONFIRMED",
      paymentStatus: "CAPTURED",
      shippingStatus: "NOT_CREATED",
      returnStatus: "NOT_REQUESTED",
      refundStatus: "NOT_APPLICABLE",
      paymentMethod: "STORE_CREDIT",
      paymentInfo: {
        provider: "STORE_CREDIT",
        status: "CAPTURED",
      },
      shippingInfo: {
        provider: "SHIPROCKET",
        status: "NOT_CREATED",
      },
    };

    if (args.orderId) {
      orderDocData._id = args.orderId;
    }

    const [createdOrder] = await Order.create([orderDocData], { session });

    const { decrementStockForOrder } = await import("../inventory/inventory.service.js");
    await decrementStockForOrder(session, createdOrder, "CUSTOMER");

    // Commit reserved store credit within the session
    const { commitStoreCreditReservations } = await import("../credit/credit.service.js");
    await commitStoreCreditReservations({ orderId: createdOrder._id, session });

    // Record coupon redemption count atomically within the same session
    if (createdOrder.couponCode) {
      const { recordCouponRedemption } = await import("../coupon/coupon.service.js");
      await recordCouponRedemption({ couponCode: createdOrder.couponCode, session });
    }

    await session.commitTransaction();
    session.endSession();

    const { recordOrderEvent } = await import("../order/order.service.js");
    await recordOrderEvent({
      orderId: createdOrder._id,
      eventType: "ORDER_CREATED",
      previousStatus: undefined,
      newStatus: "CONFIRMED",
      source: "CUSTOMER",
      metadata: {
        paymentMethod: "STORE_CREDIT",
        storeCreditAmount: args.storeCreditAmount,
      },
    });

    return createdOrder;
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
}
