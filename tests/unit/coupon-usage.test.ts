import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateCouponUsageLimits } from "../../src/modules/coupon/coupon.service.js";

describe("Coupon People & Usage Limit Evaluation Unit Tests", () => {
  it("allows coupon when no limits are configured", () => {
    const err = evaluateCouponUsageLimits({
      code: "OPEN10",
      usageLimit: null,
      maxUsers: null,
      perUserLimit: null,
      timesUsed: 100,
      totalOrderUses: 100,
      uniqueUsersCount: 80,
      userUsesCount: 5,
      hasUserUsedBefore: true,
      hasUserId: true,
    });
    assert.strictEqual(err, null);
  });

  it("blocks coupon when total usageLimit is reached via timesUsed or order count", () => {
    const err = evaluateCouponUsageLimits({
      code: "LIMITED5",
      usageLimit: 5,
      maxUsers: null,
      perUserLimit: null,
      timesUsed: 3,
      totalOrderUses: 5,
      uniqueUsersCount: 4,
      userUsesCount: 0,
      hasUserUsedBefore: false,
      hasUserId: true,
    });
    assert.ok(err && err.includes("usage limit reached"));
  });

  it("blocks new customer when maxUsers (people limit) is reached", () => {
    const err = evaluateCouponUsageLimits({
      code: "FIRST10",
      usageLimit: null,
      maxUsers: 10,
      perUserLimit: 1,
      timesUsed: 10,
      totalOrderUses: 10,
      uniqueUsersCount: 10,
      userUsesCount: 0,
      hasUserUsedBefore: false,
      hasUserId: true,
    });
    assert.ok(err && err.includes("limit of 10 people"));
  });

  it("allows an existing customer who already used the coupon if under perUserLimit even when maxUsers is full", () => {
    const err = evaluateCouponUsageLimits({
      code: "VIP10",
      usageLimit: null,
      maxUsers: 10,
      perUserLimit: 2,
      timesUsed: 10,
      totalOrderUses: 10,
      uniqueUsersCount: 10,
      userUsesCount: 1,
      hasUserUsedBefore: true,
      hasUserId: true,
    });
    assert.strictEqual(err, null);
  });

  it("blocks customer when perUserLimit is reached", () => {
    const err = evaluateCouponUsageLimits({
      code: "ONCE10",
      usageLimit: 100,
      maxUsers: 100,
      perUserLimit: 1,
      timesUsed: 5,
      totalOrderUses: 5,
      uniqueUsersCount: 5,
      userUsesCount: 1,
      hasUserUsedBefore: true,
      hasUserId: true,
    });
    assert.ok(err && err.includes("maximum allowed 1 time"));
  });

  it("blocks guest when maxUsers is already reached", () => {
    const err = evaluateCouponUsageLimits({
      code: "FIRST1",
      usageLimit: null,
      maxUsers: 1,
      perUserLimit: 1,
      timesUsed: 1,
      totalOrderUses: 1,
      uniqueUsersCount: 1,
      userUsesCount: 0,
      hasUserUsedBefore: false,
      hasUserId: false,
    });
    assert.ok(err && err.includes("limit of 1 person"));
  });
});
