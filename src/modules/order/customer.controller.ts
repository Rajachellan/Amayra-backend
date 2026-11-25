import type { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { validatePaymentVerification } from "razorpay/dist/utils/razorpay-utils.js";
import { Order } from "../../models/Order.js";
import { Payment } from "../../models/Payment.js";
import {
  buildOrderDraft,
  createPendingOrderFromDraft,
  markOrderPaid,
  type CheckoutLineInput,
  type ShippingAddressInput,
} from "../../services/checkoutService.js";
import { createRazorpayOrder } from "../../services/razorpayService.js";
import { trackByAwb } from "../../services/shiprocketService.js";
import { AppError } from "../../utils/AppError.js";
import { mergeOrderListFilter, orderIsVisibleToCustomer } from "../../utils/orderListVisibility.js";

type ShiprocketPublic = {
  awbCode?: string;
  courierName?: string;
  trackingUrl?: string;
  lastStatus?: string;
  syncedAt?: string;
};

function sanitizeShiprocket(sr: unknown): ShiprocketPublic | undefined {
  if (!sr || typeof sr !== "object") return undefined;
  const o = sr as Record<string, unknown>;
  const awbCode = typeof o.awbCode === "string" ? o.awbCode : undefined;
  const trackingUrl = typeof o.trackingUrl === "string" ? o.trackingUrl : undefined;
  if (!awbCode && !trackingUrl) return undefined;
  return {
    awbCode,
    courierName: typeof o.courierName === "string" ? o.courierName : undefined,
    trackingUrl,
    lastStatus: typeof o.lastStatus === "string" ? o.lastStatus : undefined,
    syncedAt: o.syncedAt ? new Date(o.syncedAt as string | Date).toISOString() : undefined,
  };
}

function sanitizeOrderForCustomer<T extends Record<string, unknown>>(order: T) {
  return {
    ...order,
    shiprocket: sanitizeShiprocket(order.shiprocket),
  };
}

export async function postCheckout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customerId = (req as Request & { customerId?: string }).customerId;
    if (!customerId) throw new AppError(401, "Unauthorized");

    const body = req.body as {
      items?: CheckoutLineInput[];
      shippingAddress?: ShippingAddressInput;
      couponCode?: string;
      paymentMethod?: string;
      storeCreditCodes?: string[];
      gaClientId?: string;
    };
    if (!body.items?.length || !body.shippingAddress)
      throw new AppError(400, "items and shippingAddress required");

    const cid = customerId;

    const { extractGaClientId } = await import("../analytics/ga4.service.js");
    const gaClientId =
      extractGaClientId(body.gaClientId) ||
      extractGaClientId(req.headers["x-ga-client-id"] as string) ||
      extractGaClientId(req.cookies?._ga) ||
      extractGaClientId(req.headers.cookie);

    const draft = await buildOrderDraft(
      new mongoose.Types.ObjectId(cid),
      body.items as CheckoutLineInput[],
      body.shippingAddress as ShippingAddressInput,
      body.couponCode
    );

    // Reserve Store Credit if provided
    const targetOrderId = new mongoose.Types.ObjectId();
    let storeCreditAmount = 0;
    let storeCreditsUsed: Array<{
      storeCreditId: mongoose.Types.ObjectId;
      creditNoteId: mongoose.Types.ObjectId;
      code: string;
      amount: number;
    }> = [];

    if (body.storeCreditCodes && body.storeCreditCodes.length > 0) {
      const { reserveStoreCredits } = await import("../credit/credit.service.js");
      const reservationRes = await reserveStoreCredits({
        customerId: cid,
        orderId: targetOrderId,
        creditCodes: body.storeCreditCodes,
        requiredAmount: draft.total,
      });
      storeCreditAmount = reservationRes.totalReserved;
      storeCreditsUsed = reservationRes.reservations;
    }

    const payableAmount = Math.max(0, draft.total - storeCreditAmount);

    // Flow 1: 100% covered by Store Credit
    if (payableAmount === 0 && storeCreditAmount > 0) {
      const { createStoreCreditOrderFromDraft } = await import("../../services/checkoutService.js");
      const order = await createStoreCreditOrderFromDraft({
        customerId: cid,
        draft,
        shippingAddress: body.shippingAddress as ShippingAddressInput,
        orderId: targetOrderId,
        storeCreditAmount,
        storeCreditsUsed,
        gaClientId,
      });

      res.status(201).json({
        orderId: order._id,
        orderNumber: order.orderNumber,
        paymentMethod: "STORE_CREDIT",
        amount: 0,
        payableAmount: 0,
        storeCreditAmount,
        currency: "INR",
        displayTotal: draft.total,
      });
      return;
    }

    const isCod = body.paymentMethod === "cod" || body.paymentMethod === "COD";

    // Flow 2: COD with or without partial Store Credit
    if (isCod) {
      const { createCodOrderFromDraft } = await import("../../services/checkoutService.js");
      const order = await createCodOrderFromDraft({
        customerId: cid,
        draft,
        shippingAddress: body.shippingAddress as ShippingAddressInput,
        orderId: targetOrderId,
        storeCreditAmount,
        storeCreditsUsed,
        gaClientId,
      });

      res.status(201).json({
        orderId: order._id,
        orderNumber: order.orderNumber,
        paymentMethod: "COD",
        amount: payableAmount,
        payableAmount,
        storeCreditAmount,
        currency: "INR",
        displayTotal: draft.total,
      });
      return;
    }

    // Flow 3: Prepaid Razorpay Flow with or without partial Store Credit
    const amountPaise = Math.round(payableAmount * 100);

    let rzOrder: { id: string };
    try {
      rzOrder = (await createRazorpayOrder(amountPaise, draft.orderNumber, {
        customerId: cid,
      })) as { id: string };
    } catch (e: any) {
      // Release any reserved store credits if Razorpay order initialization fails
      if (storeCreditsUsed.length > 0) {
        const { releaseStoreCreditReservations } = await import("../credit/credit.service.js");
        await releaseStoreCreditReservations({
          orderId: targetOrderId,
          reason: "RAZORPAY_INIT_FAILED",
        });
      }
      let msg = "Razorpay payment creation failed";
      if (
        e &&
        typeof e === "object" &&
        e.error &&
        typeof e.error === "object" &&
        e.error.description
      ) {
        msg = `Razorpay error: ${e.error.description}`;
      } else if (e instanceof Error) {
        msg = `Razorpay error: ${e.message}`;
      }
      next(new AppError(400, msg));
      return;
    }

    const { order, payment } = await createPendingOrderFromDraft({
      customerId: cid,
      draft,
      shippingAddress: body.shippingAddress as ShippingAddressInput,
      razorpayOrderId: rzOrder.id,
      orderId: targetOrderId,
      storeCreditAmount,
      storeCreditsUsed,
      gaClientId,
    });

    res.status(201).json({
      orderId: order._id,
      orderNumber: order.orderNumber,
      razorpayOrderId: payment.razorpayOrderId,
      amount: amountPaise,
      payableAmount,
      storeCreditAmount,
      currency: "INR",
      key: process.env.RAZORPAY_KEY_ID ?? "",
      displayTotal: draft.total,
    });
  } catch (e) {
    next(e);
  }
}

export async function postVerifyPayment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const customerId = (req as Request & { customerId?: string }).customerId;
    if (!customerId) throw new AppError(401, "Unauthorized");

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body as {
      razorpay_order_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
    };
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature)
      throw new AppError(400, "payment response fields missing");

    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) throw new AppError(500, "RAZORPAY_KEY_SECRET not configured");

    let valid = false;
    try {
      valid = validatePaymentVerification(
        {
          order_id: razorpay_order_id,
          payment_id: razorpay_payment_id,
        },
        razorpay_signature,
        secret
      );
    } catch {
      valid = false;
    }
    if (!valid) throw new AppError(400, "Invalid payment signature");

    const paymentDoc = await Payment.findOne({
      razorpayOrderId: razorpay_order_id,
      customer: new mongoose.Types.ObjectId(customerId),
    });
    if (!paymentDoc?.order) throw new AppError(404, "Payment not found for this account");

    const orderDoc = await Order.findById(paymentDoc.order);
    if (!orderDoc || orderDoc.customer?.toString() !== customerId) {
      throw new AppError(403, "Order does not belong to you");
    }

    // Preserve client identifier if provided during verification and not already set
    const { extractGaClientId } = await import("../analytics/ga4.service.js");
    const clientVerifyGaId =
      extractGaClientId((req.body as any)?.gaClientId) ||
      extractGaClientId(req.headers["x-ga-client-id"] as string) ||
      extractGaClientId(req.cookies?._ga) ||
      extractGaClientId(req.headers.cookie);

    if (clientVerifyGaId && !orderDoc.gaClientId) {
      orderDoc.gaClientId = clientVerifyGaId;
      await orderDoc.save();
    }

    await markOrderPaid({
      paymentDocId: paymentDoc._id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      appendRaw: { verifiedAt: new Date().toISOString(), source: "client_verify" },
    });

    res.json({
      ok: true,
      orderId: orderDoc._id,
      orderNumber: orderDoc.orderNumber,
    });
  } catch (e) {
    next(e);
  }
}

export async function listMyOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customerId = (req as Request & { customerId?: string }).customerId;
    if (!customerId) throw new AppError(401, "Unauthorized");
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const visibility = mergeOrderListFilter(null);

    const [items, total] = await Promise.all([
      Order.find({ customer: customerId, ...visibility })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Order.countDocuments({ customer: customerId, ...visibility }),
    ]);

    res.json({
      items: items.map((o) => sanitizeOrderForCustomer(o as Record<string, unknown>)),
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (e) {
    next(e);
  }
}

export async function getMyOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customerId = (req as Request & { customerId?: string }).customerId;
    if (!customerId) throw new AppError(401, "Unauthorized");
    const { id } = req.params;
    const orderId = Array.isArray(id) ? id[0] : String(id);

    const isObjectId = mongoose.Types.ObjectId.isValid(orderId);
    const query = {
      customer: customerId,
      ...(isObjectId
        ? { $or: [{ _id: orderId }, { orderNumber: orderId }] }
        : { orderNumber: orderId }),
    };

    const order = await Order.findOne(query).populate("payment").lean();

    if (!order) throw new AppError(404, "Order not found");
    if (!orderIsVisibleToCustomer(order)) throw new AppError(404, "Order not found");
    res.json(sanitizeOrderForCustomer(order as Record<string, unknown>));
  } catch (e) {
    next(e);
  }
}

export async function getMyOrderTracking(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const customerId = (req as Request & { customerId?: string }).customerId;
    if (!customerId) throw new AppError(401, "Unauthorized");
    const { id } = req.params;
    const orderId = Array.isArray(id) ? id[0] : String(id);

    const isObjectId = mongoose.Types.ObjectId.isValid(orderId);
    const query = {
      customer: customerId,
      ...(isObjectId
        ? { $or: [{ _id: orderId }, { orderNumber: orderId }] }
        : { orderNumber: orderId }),
    };

    const order = await Order.findOne(query).lean();
    if (!order) throw new AppError(404, "Order not found");
    if (!orderIsVisibleToCustomer(order)) throw new AppError(404, "Order not found");

    const shiprocket = sanitizeShiprocket(order.shiprocket);
    if (!shiprocket?.awbCode) {
      res.json({
        orderStatus: order.status,
        shiprocket: null,
        tracking: null,
        message: "Tracking will appear once your order is shipped.",
      });
      return;
    }

    let tracking = null;
    let currentOrderDoc: any = order;
    try {
      const { syncShiprocketTrackingForOrder } = await import("../shipping/shipping.service.js");
      const syncRes = await syncShiprocketTrackingForOrder(order._id, "CUSTOMER");
      tracking = syncRes.tracking;
      currentOrderDoc = syncRes.order;
    } catch {
      try {
        tracking = await trackByAwb(shiprocket.awbCode);
      } catch {
        tracking = {
          awbCode: shiprocket.awbCode,
          trackingUrl: shiprocket.trackingUrl,
          currentStatus: shiprocket.lastStatus,
          activities: [],
          message: "Live tracking is temporarily unavailable. Use the track link below.",
        };
      }
    }

    res.json({
      orderStatus: currentOrderDoc.status || currentOrderDoc.orderStatus,
      shiprocket: sanitizeShiprocket(currentOrderDoc.shiprocket),
      tracking,
    });
  } catch (e) {
    next(e);
  }
}
