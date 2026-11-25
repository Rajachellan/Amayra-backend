import mongoose from "mongoose";
import { Order, type OrderDoc } from "../order/model.js";
import { recordOrderEvent } from "../order/order.service.js";
import { ga4Config, isGa4Configured } from "../../config/ga4.js";
import { logger } from "../../config/logger.js";
import type {
  Ga4MeasurementProtocolPayload,
  Ga4TrackResult,
  Ga4Item,
  Ga4DebugResponse,
} from "./ga4.types.js";

/**
 * Extracts GA client_id from a raw _ga cookie string or pre-parsed value.
 * Standard format: "GA1.1.123456789.987654321" -> "123456789.987654321".
 */
export function extractGaClientId(cookieOrHeader?: string): string | undefined {
  if (!cookieOrHeader || typeof cookieOrHeader !== "string") return undefined;
  const trimmed = cookieOrHeader.trim();
  if (!trimmed) return undefined;

  // If passed a full Cookie header: e.g. "foo=bar; _ga=GA1.1.123.456; baz=qux"
  const match = trimmed.match(/(?:^|;\s*)_ga=([^;]+)/);
  const val = (match ? match[1] : trimmed).trim();

  // Standard GA cookie pattern: GA1.1.XXXXXXXXXX.YYYYYYYYYY or GA1.2.XXXXXXXXXX.YYYYYYYYYY
  const parts = val.split(".");
  if (parts.length >= 4 && parts[0].startsWith("GA")) {
    return `${parts[2]}.${parts[3]}`;
  }

  // Already two numeric parts: "XXXXXXXXXX.YYYYYYYYYY"
  if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
    return val;
  }

  // Generic valid client ID format (alphanumeric with dots, underscores, dashes)
  if (/^[a-zA-Z0-9_\-\.]{6,64}$/.test(val) && !val.includes("=")) {
    return val;
  }

  return undefined;
}

/**
 * Maps actual MongoDB Order document to GA4 Measurement Protocol payload.
 */
export function buildGa4PurchasePayload(order: OrderDoc): Ga4MeasurementProtocolPayload {
  const items: Ga4Item[] = (order.items || []).map((item: any) => {
    const itemSku =
      (item.sku && String(item.sku).trim()) ||
      (item.product && String((item.product as any)._id || item.product)) ||
      item.slug ||
      "UNKNOWN_SKU";

    const ga4Item: Ga4Item = {
      item_id: itemSku,
      item_name: item.name || "Unknown Product",
      price: Number(item.unitPrice) || 0,
      quantity: Number(item.quantity) || 1,
    };

    if (item.size) {
      ga4Item.item_variant = String(item.size);
    }

    ga4Item.item_brand = "MAIRII";

    // If product category was populated
    const productRef = item.product;
    if (productRef && typeof productRef === "object" && (productRef as any).category) {
      const cat = (productRef as any).category;
      if (typeof cat === "string") {
        ga4Item.item_category = cat;
      } else if (typeof cat === "object" && cat.name) {
        ga4Item.item_category = String(cat.name);
      }
    }

    return ga4Item;
  });

  const payload: Ga4MeasurementProtocolPayload = {
    client_id: order.gaClientId || "",
    timestamp_micros: Date.now() * 1000,
    events: [
      {
        name: "purchase",
        params: {
          transaction_id: order.orderNumber,
          value: Number(order.total) || 0,
          currency: order.currency || "INR",
          tax: Number(order.tax) || 0,
          shipping: Number(order.shipping) || 0,
          coupon: order.couponCode ? String(order.couponCode).trim() : "",
          items,
        },
      },
    ],
  };

  if (order.customer) {
    payload.user_id = order.customer.toString();
  }

  return payload;
}

/**
 * Sends payload to GA4 Measurement Protocol with sanitized error handling.
 */
export async function sendGa4MeasurementProtocolEvent(
  payload: Ga4MeasurementProtocolPayload,
  isDebug: boolean = false
): Promise<{ success: boolean; statusCode: number; body?: any; error?: string }> {
  const measurementId = ga4Config.measurementId;
  const apiSecret = ga4Config.apiSecret;

  if (!measurementId || !apiSecret) {
    return {
      success: false,
      statusCode: 400,
      error:
        "GA4 Measurement Protocol credentials (GA4_MEASUREMENT_ID or GA4_API_SECRET) not configured",
    };
  }

  const endpoint = isDebug ? ga4Config.debugEndpoint : ga4Config.endpoint;
  const url = `${endpoint}?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    // Debug endpoint always returns 200 with JSON validationMessages
    if (isDebug) {
      const json = (await res.json()) as Ga4DebugResponse;
      const issues = json.validationMessages || [];
      if (issues.length > 0) {
        return {
          success: false,
          statusCode: res.status,
          body: json,
          error: issues.map((i) => i.description || i.validationCode).join("; "),
        };
      }
      return { success: true, statusCode: res.status, body: json };
    }

    // Standard endpoint returns 204 No Content on success
    if (res.status >= 200 && res.status < 300) {
      return { success: true, statusCode: res.status };
    }

    const text = await res.text().catch(() => "");
    return {
      success: false,
      statusCode: res.status,
      error: `GA4 HTTP ${res.status}: ${text.slice(0, 200)}`,
    };
  } catch (err: any) {
    clearTimeout(timeoutId);
    const isAbort = err?.name === "AbortError";
    const msg = isAbort ? "GA4 request timed out after 8000ms" : err?.message || String(err);
    return {
      success: false,
      statusCode: 0,
      error: msg,
    };
  }
}

/**
 * Triggers GA4 purchase tracking with concurrency-safe atomic claim in MongoDB.
 * Implements strictly exactly-once delivery and supports retry for failed attempts.
 */
export async function trackGa4PurchaseForOrder(args: {
  orderId: string | mongoose.Types.ObjectId;
  source?: string;
  isDebug?: boolean;
  forceRetry?: boolean;
}): Promise<Ga4TrackResult> {
  const { orderId, source = "PAYMENT_CAPTURE", isDebug = false, forceRetry = false } = args;
  const oid = typeof orderId === "string" ? new mongoose.Types.ObjectId(orderId) : orderId;

  // 1. Initial Inspection
  const existing = await Order.findById(oid).lean();
  if (!existing) {
    return { success: false, error: "Order not found" };
  }

  // Enforce business rules: only track paid / captured orders
  if (existing.paymentStatus !== "CAPTURED") {
    logger.info(
      { orderNumber: existing.orderNumber, paymentStatus: existing.paymentStatus },
      "GA4 purchase tracking skipped: payment is not captured"
    );
    return {
      success: false,
      reason: `PAYMENT_NOT_CAPTURED_${existing.paymentStatus}`,
    };
  }

  // Exactly-Once Check: if already successfully sent, never send again
  if (existing.ga4PurchaseStatus === "SENT") {
    return {
      success: true,
      alreadyTracked: true,
      eventId: existing.ga4PurchaseEventId || undefined,
    };
  }

  // 2. Concurrency-Safe Atomic Claim: Transition status from NOT_SENT/FAILED to SENDING
  // If forceRetry is true, or if stuck in SENDING for over 5 minutes (stale lock recovery)
  const allowedPreviousStatuses = forceRetry
    ? ["NOT_SENT", "FAILED", "SENDING", "SKIPPED_NO_CLIENT_ID", "SKIPPED_NOT_CONFIGURED"]
    : ["NOT_SENT", "FAILED"];

  const claimedOrder = await Order.findOneAndUpdate(
    {
      _id: oid,
      paymentStatus: "CAPTURED",
      $or: [
        { ga4PurchaseStatus: { $in: allowedPreviousStatuses } },
        // Stale lock recovery: in SENDING state for > 5 minutes
        {
          ga4PurchaseStatus: "SENDING",
          updatedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) },
        },
      ],
    },
    {
      $set: {
        ga4PurchaseStatus: "SENDING",
        ga4PurchaseError: null,
      },
      $inc: { ga4PurchaseAttempts: 1 },
    },
    { new: true }
  ).populate({
    path: "items.product",
    select: "sku name category",
    populate: { path: "category", select: "name" },
  });

  // If another concurrent request claimed this order first, exit gracefully
  if (!claimedOrder) {
    const current = await Order.findById(oid, {
      ga4PurchaseStatus: 1,
      ga4PurchaseEventId: 1,
    }).lean();
    if (current?.ga4PurchaseStatus === "SENT") {
      return {
        success: true,
        alreadyTracked: true,
        eventId: current.ga4PurchaseEventId || undefined,
      };
    }
    return { success: true, inProgress: true };
  }

  // 3. Configuration Check
  if (!isGa4Configured()) {
    logger.warn(
      { orderNumber: claimedOrder.orderNumber },
      "GA4 Measurement Protocol credentials not configured. Skipping purchase tracking."
    );
    await Order.updateOne(
      { _id: oid },
      {
        $set: {
          ga4PurchaseStatus: "SKIPPED_NOT_CONFIGURED",
          ga4PurchaseError: "GA4_MEASUREMENT_ID or GA4_API_SECRET not set in environment",
        },
      }
    );
    return { success: false, reason: "NOT_CONFIGURED" };
  }

  // 4. Client Identifier Check
  // Rule: Include client_id from originating browser session when available.
  // If unavailable, handle gracefully rather than inventing one.
  if (!claimedOrder.gaClientId || !claimedOrder.gaClientId.trim()) {
    logger.warn(
      { orderNumber: claimedOrder.orderNumber },
      "GA4 purchase tracking skipped: client_id unavailable from originating browser session"
    );
    await Order.updateOne(
      { _id: oid },
      {
        $set: {
          ga4PurchaseStatus: "SKIPPED_NO_CLIENT_ID",
          ga4PurchaseError: "client_id unavailable from originating browser session",
        },
      }
    );
    return { success: false, reason: "NO_CLIENT_ID" };
  }

  // 5. Build and Send GA4 Event
  const payload = buildGa4PurchasePayload(claimedOrder);
  const result = await sendGa4MeasurementProtocolEvent(payload, isDebug);

  // 6. Handle Result
  if (result.success) {
    const eventId = `ga4-evt-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

    await Order.updateOne(
      { _id: oid },
      {
        $set: {
          ga4PurchaseStatus: "SENT",
          ga4PurchaseEventId: eventId,
          ga4PurchaseSentAt: new Date(),
          ga4PurchaseError: null,
        },
      }
    );

    // Record immutable audit event
    await recordOrderEvent({
      orderId: oid,
      eventType: "GA4_PURCHASE_TRACKED",
      source: "SYSTEM",
      metadata: {
        eventId,
        transactionId: claimedOrder.orderNumber,
        value: claimedOrder.total,
        currency: claimedOrder.currency || "INR",
        itemCount: claimedOrder.items?.length || 0,
        sourceTrigger: source,
      },
    });

    logger.info(
      {
        orderNumber: claimedOrder.orderNumber,
        transactionId: claimedOrder.orderNumber,
        eventId,
        value: claimedOrder.total,
      },
      "GA4 purchase event delivered successfully"
    );

    return { success: true, eventId };
  }

  // Failure: Record error and set status to FAILED (ready for safe retry)
  const sanitizedErr = (result.error || "Unknown delivery failure").replace(
    ga4Config.apiSecret,
    "***"
  );

  await Order.updateOne(
    { _id: oid },
    {
      $set: {
        ga4PurchaseStatus: "FAILED",
        ga4PurchaseError: sanitizedErr,
      },
    }
  );

  logger.error(
    {
      orderNumber: claimedOrder.orderNumber,
      err: sanitizedErr,
      attempts: claimedOrder.ga4PurchaseAttempts,
    },
    "GA4 purchase event delivery failed. Order remains successfully paid."
  );

  return { success: false, error: sanitizedErr };
}

/**
 * Retries GA4 purchase tracking for an order that previously failed.
 * Safe to call: will not resend if already marked SENT.
 */
export async function retryGa4PurchaseTracking(
  orderId: string | mongoose.Types.ObjectId
): Promise<Ga4TrackResult> {
  return trackGa4PurchaseForOrder({
    orderId,
    source: "MANUAL_RETRY",
    forceRetry: true,
  });
}
