import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  extractGaClientId,
  buildGa4PurchasePayload,
  sendGa4MeasurementProtocolEvent,
  trackGa4PurchaseForOrder,
  retryGa4PurchaseTracking,
} from "../../src/modules/analytics/ga4.service.js";
import { ga4Config } from "../../src/config/ga4.js";
import { Order, type OrderDoc } from "../../src/modules/order/model.js";
import { OrderHistory } from "../../src/modules/order/order-history.model.js";

describe("GA4 Measurement Protocol Purchase Tracking Unit Tests", () => {
  const originalFetch = global.fetch;
  const originalMeasurementId = ga4Config.measurementId;
  const originalApiSecret = ga4Config.apiSecret;
  const originalOrderHistoryCreate = OrderHistory.create;

  beforeEach(() => {
    ga4Config.measurementId = "G-29ZP7RZ7SE";
    ga4Config.apiSecret = "test_api_secret_12345";
    (OrderHistory as any).create = () => Promise.resolve({});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    ga4Config.measurementId = originalMeasurementId;
    ga4Config.apiSecret = originalApiSecret;
    OrderHistory.create = originalOrderHistoryCreate;
    mock.reset();
  });

  // Test Suite A: Client ID Extraction
  describe("Client ID Extraction & Normalization", () => {
    it("should extract client ID from standard _ga cookie format GA1.1.X.Y", () => {
      const cookie = "GA1.1.123456789.987654321";
      const clientId = extractGaClientId(cookie);
      assert.strictEqual(clientId, "123456789.987654321");
    });

    it("should extract client ID from standard _ga cookie format GA1.2.X.Y", () => {
      const cookie = "GA1.2.555555555.666666666";
      const clientId = extractGaClientId(cookie);
      assert.strictEqual(clientId, "555555555.666666666");
    });

    it("should extract client ID from full raw Cookie header string", () => {
      const cookieHeader = "session_token=xyz123; _ga=GA1.1.888888888.999999999; theme=dark";
      const clientId = extractGaClientId(cookieHeader);
      assert.strictEqual(clientId, "888888888.999999999");
    });

    it("should accept already-clean numeric pair client ID format", () => {
      const raw = "123456789.987654321";
      const clientId = extractGaClientId(raw);
      assert.strictEqual(clientId, "123456789.987654321");
    });

    it("should return undefined for empty or invalid cookie strings", () => {
      assert.strictEqual(extractGaClientId(""), undefined);
      assert.strictEqual(extractGaClientId("   "), undefined);
      assert.strictEqual(extractGaClientId(undefined), undefined);
    });
  });

  // Test Suite B: Product Data Mapping & Payload Building
  describe("Product Data Mapping & Purchase Payload", () => {
    it("should accurately map order document fields into GA4 purchase event format", () => {
      const mockOrder = {
        _id: new mongoose.Types.ObjectId(),
        orderNumber: "AMY-20261125-001",
        customer: new mongoose.Types.ObjectId("65f1a1a1a1a1a1a1a1a1a1a1"),
        gaClientId: "123456789.987654321",
        total: 2499,
        subtotal: 2400,
        tax: 72,
        shipping: 0,
        currency: "INR",
        couponCode: "WELCOME10",
        items: [
          {
            name: "Kundan Heritage Choker Necklace",
            sku: "AMY-KUN-001",
            slug: "kundan-heritage-choker",
            unitPrice: 2400,
            quantity: 1,
            size: "Standard",
            product: {
              _id: new mongoose.Types.ObjectId(),
              category: { name: "Necklaces" },
            },
          },
        ],
      } as any;

      const payload = buildGa4PurchasePayload(mockOrder);

      assert.strictEqual(payload.client_id, "123456789.987654321");
      assert.strictEqual(payload.user_id, "65f1a1a1a1a1a1a1a1a1a1a1");
      assert.strictEqual(payload.events.length, 1);

      const event = payload.events[0];
      assert.strictEqual(event.name, "purchase");
      assert.strictEqual(event.params.transaction_id, "AMY-20261125-001");
      assert.strictEqual(event.params.value, 2499);
      assert.strictEqual(event.params.currency, "INR");
      assert.strictEqual(event.params.tax, 72);
      assert.strictEqual(event.params.shipping, 0);
      assert.strictEqual(event.params.coupon, "WELCOME10");

      assert.strictEqual(event.params.items.length, 1);
      const item = event.params.items[0];
      assert.strictEqual(item.item_id, "AMY-KUN-001");
      assert.strictEqual(item.item_name, "Kundan Heritage Choker Necklace");
      assert.strictEqual(item.price, 2400);
      assert.strictEqual(item.quantity, 1);
      assert.strictEqual(item.item_brand, "MAIRII");
      assert.strictEqual(item.item_variant, "Standard");
      assert.strictEqual(item.item_category, "Necklaces");
    });

    it("should handle multi-item orders without double-counting tax, shipping, or discounts", () => {
      const mockOrder = {
        _id: new mongoose.Types.ObjectId(),
        orderNumber: "AMY-20261125-002",
        gaClientId: "111111111.222222222",
        total: 5150,
        subtotal: 5000,
        tax: 150,
        shipping: 100,
        currency: "INR",
        items: [
          {
            name: "Gold Plated Bangles",
            sku: "BAN-001",
            unitPrice: 1500,
            quantity: 2,
          },
          {
            name: "Polki Pearl Earrings",
            sku: "EAR-002",
            unitPrice: 2000,
            quantity: 1,
          },
        ],
      } as any;

      const payload = buildGa4PurchasePayload(mockOrder);
      const event = payload.events[0];

      assert.strictEqual(event.params.value, 5150);
      assert.strictEqual(event.params.tax, 150);
      assert.strictEqual(event.params.shipping, 100);
      assert.strictEqual(event.params.items.length, 2);
      assert.strictEqual(event.params.items[0].quantity, 2);
      assert.strictEqual(event.params.items[0].price, 1500);
      assert.strictEqual(event.params.items[1].quantity, 1);
      assert.strictEqual(event.params.items[1].price, 2000);
    });
  });

  // Test Suite C: Scenarios 1 to 9
  describe("Payment Lifecycle Scenarios (1 to 9)", () => {
    // Scenario 1: Successful Razorpay payment -> One GA4 purchase event
    it("Scenario 1: Successful Razorpay payment triggers exactly one GA4 purchase event", async () => {
      let fetchCalls = 0;
      global.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC1",
        paymentStatus: "CAPTURED",
        orderStatus: "CONFIRMED",
        ga4PurchaseStatus: "NOT_SENT",
        ga4PurchaseAttempts: 0,
        gaClientId: "123456789.987654321",
        total: 3500,
        tax: 105,
        shipping: 0,
        currency: "INR",
        items: [{ sku: "SKU-SC1", name: "Ring", unitPrice: 3500, quantity: 1 }],
      };

      // Mock Order findById and findOneAndUpdate
      const originalFindById = Order.findById;
      const originalFindOneAndUpdate = Order.findOneAndUpdate;
      const originalUpdateOne = Order.updateOne;

      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      (Order as any).findOneAndUpdate = () => ({
        populate: () => {
          mockOrderDoc.ga4PurchaseStatus = "SENDING";
          mockOrderDoc.ga4PurchaseAttempts = 1;
          return Promise.resolve(mockOrderDoc);
        },
      });

      let updatedFields: any = null;
      (Order as any).updateOne = (filter: any, update: any) => {
        updatedFields = update.$set;
        mockOrderDoc.ga4PurchaseStatus = update.$set.ga4PurchaseStatus;
        mockOrderDoc.ga4PurchaseEventId = update.$set.ga4PurchaseEventId;
        return Promise.resolve({ modifiedCount: 1 });
      };

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });

        assert.strictEqual(result.success, true);
        assert.strictEqual(fetchCalls, 1);
        assert.ok(result.eventId);
        assert.strictEqual(mockOrderDoc.ga4PurchaseStatus, "SENT");
        assert.strictEqual(updatedFields.ga4PurchaseStatus, "SENT");
        assert.strictEqual(updatedFields.ga4PurchaseError, null);
      } finally {
        Order.findById = originalFindById;
        Order.findOneAndUpdate = originalFindOneAndUpdate;
        Order.updateOne = originalUpdateOne;
      }
    });

    // Scenario 2: Duplicate Razorpay webhook -> No duplicate purchase
    it("Scenario 2: Duplicate Razorpay webhook does not create duplicate purchase event", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC2",
        paymentStatus: "CAPTURED",
        ga4PurchaseStatus: "SENT",
        ga4PurchaseEventId: "ga4-evt-existing-123",
      };

      const originalFindById = Order.findById;
      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.alreadyTracked, true);
        assert.strictEqual(result.eventId, "ga4-evt-existing-123");
        assert.strictEqual(fetchCalls, 0, "Fetch must NOT be called for already-sent orders");
      } finally {
        Order.findById = originalFindById;
      }
    });

    // Scenario 3: Frontend verification followed by webhook -> No duplicate purchase
    it("Scenario 3: Frontend verification followed by webhook results in only one delivery", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC3",
        paymentStatus: "CAPTURED",
        orderStatus: "CONFIRMED",
        ga4PurchaseStatus: "NOT_SENT",
        gaClientId: "123456789.987654321",
        total: 1999,
        items: [{ sku: "SKU-SC3", name: "Necklace", unitPrice: 1999, quantity: 1 }],
      };

      const originalFindById = Order.findById;
      const originalFindOneAndUpdate = Order.findOneAndUpdate;
      const originalUpdateOne = Order.updateOne;

      (Order as any).findById = () => ({
        lean: () => Promise.resolve({ ...mockOrderDoc }),
      });

      (Order as any).findOneAndUpdate = () => ({
        populate: () => {
          if (mockOrderDoc.ga4PurchaseStatus === "SENT") return Promise.resolve(null);
          mockOrderDoc.ga4PurchaseStatus = "SENDING";
          return Promise.resolve(mockOrderDoc);
        },
      });

      (Order as any).updateOne = (filter: any, update: any) => {
        if (update.$set) Object.assign(mockOrderDoc, update.$set);
        return Promise.resolve({ modifiedCount: 1 });
      };

      try {
        // First trigger: Frontend verification
        const firstResult = await trackGa4PurchaseForOrder({ orderId, source: "CLIENT_VERIFY" });
        assert.strictEqual(firstResult.success, true);
        assert.strictEqual(fetchCalls, 1);
        assert.strictEqual(mockOrderDoc.ga4PurchaseStatus, "SENT");

        // Second trigger: Delayed Razorpay Webhook arrival
        const secondResult = await trackGa4PurchaseForOrder({ orderId, source: "WEBHOOK" });
        assert.strictEqual(secondResult.success, true);
        assert.strictEqual(secondResult.alreadyTracked, true);
        assert.strictEqual(fetchCalls, 1, "Webhook must NOT re-send event");
      } finally {
        Order.findById = originalFindById;
        Order.findOneAndUpdate = originalFindOneAndUpdate;
        Order.updateOne = originalUpdateOne;
      }
    });

    // Scenario 4: Failed payment -> No purchase event
    it("Scenario 4: Failed payment does not trigger GA4 purchase event", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC4",
        paymentStatus: "FAILED",
        orderStatus: "PENDING",
        ga4PurchaseStatus: "NOT_SENT",
      };

      const originalFindById = Order.findById;
      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });

        assert.strictEqual(result.success, false);
        assert.strictEqual(result.reason, "PAYMENT_NOT_CAPTURED_FAILED");
        assert.strictEqual(fetchCalls, 0);
      } finally {
        Order.findById = originalFindById;
      }
    });

    // Scenario 5: Pending payment -> No purchase event
    it("Scenario 5: Pending payment does not trigger GA4 purchase event", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC5",
        paymentStatus: "PENDING",
        orderStatus: "PENDING",
        ga4PurchaseStatus: "NOT_SENT",
      };

      const originalFindById = Order.findById;
      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });

        assert.strictEqual(result.success, false);
        assert.strictEqual(result.reason, "PAYMENT_NOT_CAPTURED_PENDING");
        assert.strictEqual(fetchCalls, 0);
      } finally {
        Order.findById = originalFindById;
      }
    });

    // Scenario 6: GA4 API failure -> Payment remains successful
    it("Scenario 6: GA4 API failure does not disrupt payment and sets status to FAILED", async () => {
      global.fetch = async () => {
        return new Response("Internal Server Error in GA4 endpoint", { status: 500 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC6",
        paymentStatus: "CAPTURED",
        orderStatus: "CONFIRMED",
        ga4PurchaseStatus: "NOT_SENT",
        gaClientId: "123456789.987654321",
        total: 1500,
        items: [{ sku: "SKU-6", name: "Pendant", unitPrice: 1500, quantity: 1 }],
      };

      const originalFindById = Order.findById;
      const originalFindOneAndUpdate = Order.findOneAndUpdate;
      const originalUpdateOne = Order.updateOne;

      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      (Order as any).findOneAndUpdate = () => ({
        populate: () => {
          mockOrderDoc.ga4PurchaseStatus = "SENDING";
          return Promise.resolve(mockOrderDoc);
        },
      });

      (Order as any).updateOne = (filter: any, update: any) => {
        if (update.$set) Object.assign(mockOrderDoc, update.$set);
        return Promise.resolve({ modifiedCount: 1 });
      };

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });

        // Result should indicate GA4 delivery failed
        assert.strictEqual(result.success, false);
        assert.ok(result.error);
        // Order document should record FAILED status for retry
        assert.strictEqual(mockOrderDoc.ga4PurchaseStatus, "FAILED");
        assert.ok(mockOrderDoc.ga4PurchaseError.includes("500"));
        // Payment status must remain CAPTURED
        assert.strictEqual(mockOrderDoc.paymentStatus, "CAPTURED");
      } finally {
        Order.findById = originalFindById;
        Order.findOneAndUpdate = originalFindOneAndUpdate;
        Order.updateOne = originalUpdateOne;
      }
    });

    // Scenario 7: GA4 retry -> Event can be delivered without creating duplicate records
    it("Scenario 7: GA4 retry safely delivers event without duplicating records", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC7",
        paymentStatus: "CAPTURED",
        orderStatus: "CONFIRMED",
        ga4PurchaseStatus: "FAILED",
        ga4PurchaseAttempts: 1,
        ga4PurchaseError: "Previous network timeout",
        gaClientId: "123456789.987654321",
        total: 2100,
        items: [{ sku: "SKU-7", name: "Earrings", unitPrice: 2100, quantity: 1 }],
      };

      const originalFindById = Order.findById;
      const originalFindOneAndUpdate = Order.findOneAndUpdate;
      const originalUpdateOne = Order.updateOne;

      (Order as any).findById = () => ({
        lean: () => Promise.resolve({ ...mockOrderDoc }),
      });

      (Order as any).findOneAndUpdate = (filter: any, update: any) => ({
        populate: () => {
          mockOrderDoc.ga4PurchaseStatus = "SENDING";
          mockOrderDoc.ga4PurchaseAttempts = (mockOrderDoc.ga4PurchaseAttempts || 0) + 1;
          return Promise.resolve(mockOrderDoc);
        },
      });

      (Order as any).updateOne = (filter: any, update: any) => {
        if (update.$set) Object.assign(mockOrderDoc, update.$set);
        return Promise.resolve({ modifiedCount: 1 });
      };

      try {
        const retryResult = await retryGa4PurchaseTracking(orderId);

        assert.strictEqual(retryResult.success, true);
        assert.strictEqual(fetchCalls, 1);
        assert.strictEqual(mockOrderDoc.ga4PurchaseStatus, "SENT");
        assert.strictEqual(mockOrderDoc.ga4PurchaseAttempts, 2);
        assert.strictEqual(mockOrderDoc.ga4PurchaseError, null);
      } finally {
        Order.findById = originalFindById;
        Order.findOneAndUpdate = originalFindOneAndUpdate;
        Order.updateOne = originalUpdateOne;
      }
    });

    // Scenario 8: Multiple concurrent payment confirmation requests -> Only one purchase event sent
    it("Scenario 8: Concurrent payment confirmation requests result in exactly one network delivery", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        // Small delay to simulate real network latency
        await new Promise((r) => setTimeout(r, 10));
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      let currentState = "NOT_SENT";
      let eventIdAssigned = "";

      const originalFindById = Order.findById;
      const originalFindOneAndUpdate = Order.findOneAndUpdate;
      const originalUpdateOne = Order.updateOne;

      (Order as any).findById = (id: any, projection: any) => ({
        lean: () =>
          Promise.resolve({
            _id: orderId,
            orderNumber: "AMY-20261125-SC8",
            paymentStatus: "CAPTURED",
            ga4PurchaseStatus: currentState,
            ga4PurchaseEventId: eventIdAssigned,
          }),
      });

      // Atomic lock simulation: only one caller can match NOT_SENT -> SENDING
      (Order as any).findOneAndUpdate = (filter: any, update: any) => ({
        populate: () => {
          if (currentState === "NOT_SENT") {
            currentState = "SENDING";
            return Promise.resolve({
              _id: orderId,
              orderNumber: "AMY-20261125-SC8",
              paymentStatus: "CAPTURED",
              ga4PurchaseStatus: "SENDING",
              gaClientId: "123456789.987654321",
              total: 4200,
              items: [{ sku: "SKU-8", name: "Bangle", unitPrice: 4200, quantity: 1 }],
            });
          }
          // Second caller fails to claim atomic lock
          return Promise.resolve(null);
        },
      });

      (Order as any).updateOne = (filter: any, update: any) => {
        if (update.$set) {
          currentState = update.$set.ga4PurchaseStatus;
          eventIdAssigned = update.$set.ga4PurchaseEventId;
        }
        return Promise.resolve({ modifiedCount: 1 });
      };

      try {
        const [res1, res2] = await Promise.all([
          trackGa4PurchaseForOrder({ orderId, source: "REQ_1" }),
          trackGa4PurchaseForOrder({ orderId, source: "REQ_2" }),
        ]);

        assert.strictEqual(fetchCalls, 1, "Exactly one HTTP request must be made to GA4");
        // One succeeded in sending, other recognized in progress or completed
        const oneSent = res1.success && res1.eventId;
        const oneClaimed = res2.inProgress || res2.alreadyTracked;
        assert.ok(oneSent || res2.eventId);
        assert.ok(oneClaimed || res1.inProgress);
      } finally {
        Order.findById = originalFindById;
        Order.findOneAndUpdate = originalFindOneAndUpdate;
        Order.updateOne = originalUpdateOne;
      }
    });

    // Scenario 9: COD order -> No purchase event before actual payment
    it("Scenario 9: COD order in pending collection does not trigger purchase event", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SC9",
        paymentMethod: "COD",
        paymentStatus: "COD_PENDING",
        orderStatus: "PENDING",
        ga4PurchaseStatus: "NOT_SENT",
      };

      const originalFindById = Order.findById;
      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });

        assert.strictEqual(result.success, false);
        assert.strictEqual(result.reason, "PAYMENT_NOT_CAPTURED_COD_PENDING");
        assert.strictEqual(fetchCalls, 0, "No purchase event for unpaid COD");
      } finally {
        Order.findById = originalFindById;
      }
    });

    // Handling Missing Client Identifier Gracefully
    it("Gracefully handles missing client identifier without inventing fake UUIDs", async () => {
      let fetchCalls = 0;
      global.fetch = async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-NO-CLIENT",
        paymentStatus: "CAPTURED",
        orderStatus: "CONFIRMED",
        ga4PurchaseStatus: "NOT_SENT",
        gaClientId: undefined, // No client ID from browser session
        total: 1000,
        items: [{ sku: "SKU-NOCLIENT", name: "Chain", unitPrice: 1000, quantity: 1 }],
      };

      const originalFindById = Order.findById;
      const originalFindOneAndUpdate = Order.findOneAndUpdate;
      const originalUpdateOne = Order.updateOne;

      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      (Order as any).findOneAndUpdate = () => ({
        populate: () => Promise.resolve(mockOrderDoc),
      });

      let updatedStatus = "";
      (Order as any).updateOne = (filter: any, update: any) => {
        updatedStatus = update.$set.ga4PurchaseStatus;
        return Promise.resolve({ modifiedCount: 1 });
      };

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });

        assert.strictEqual(result.success, false);
        assert.strictEqual(result.reason, "NO_CLIENT_ID");
        assert.strictEqual(updatedStatus, "SKIPPED_NO_CLIENT_ID");
        assert.strictEqual(fetchCalls, 0, "Must NOT send fake UUID to GA4");
      } finally {
        Order.findById = originalFindById;
        Order.findOneAndUpdate = originalFindOneAndUpdate;
        Order.updateOne = originalUpdateOne;
      }
    });

    // API Secret Protection in Error Logs
    it("Sanitizes and never exposes GA4 API secret in error messages", async () => {
      const secret = "SUPER_SECRET_KEY_999";
      ga4Config.apiSecret = secret;

      global.fetch = async () => {
        return new Response(`Authentication error involving ${secret}`, { status: 401 });
      };

      const orderId = new mongoose.Types.ObjectId();
      const mockOrderDoc: any = {
        _id: orderId,
        orderNumber: "AMY-20261125-SECRET",
        paymentStatus: "CAPTURED",
        orderStatus: "CONFIRMED",
        ga4PurchaseStatus: "NOT_SENT",
        gaClientId: "123456789.987654321",
        total: 500,
        items: [{ sku: "SKU-S", name: "Charm", unitPrice: 500, quantity: 1 }],
      };

      const originalFindById = Order.findById;
      const originalFindOneAndUpdate = Order.findOneAndUpdate;
      const originalUpdateOne = Order.updateOne;

      (Order as any).findById = () => ({
        lean: () => Promise.resolve(mockOrderDoc),
      });

      (Order as any).findOneAndUpdate = () => ({
        populate: () => Promise.resolve(mockOrderDoc),
      });

      let savedError = "";
      (Order as any).updateOne = (filter: any, update: any) => {
        savedError = update.$set.ga4PurchaseError;
        return Promise.resolve({ modifiedCount: 1 });
      };

      try {
        const result = await trackGa4PurchaseForOrder({ orderId });
        assert.strictEqual(result.success, false);
        assert.ok(!savedError.includes(secret), "API secret must NOT appear in saved error");
        assert.ok(savedError.includes("***"), "API secret must be masked with ***");
      } finally {
        Order.findById = originalFindById;
        Order.findOneAndUpdate = originalFindOneAndUpdate;
        Order.updateOne = originalUpdateOne;
      }
    });
  });
});
