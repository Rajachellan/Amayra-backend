import mongoose from "mongoose";
import { Product } from "../../models/Product.js";
import { Coupon } from "../coupon/coupon.model.js";
import {
  getSingleCouponUsageMetrics,
  evaluateCouponUsageLimits,
} from "../coupon/coupon.service.js";
import { PromotionalBanner } from "../banner/promotional.model.js";
import { getOrCreatePricingSettings } from "./pricing.model.js";
import { AppError } from "../../utils/AppError.js";

export type CartItemInput = {
  productId?: string;
  slug?: string;
  quantity: number;
};

export type PricingResult = {
  subtotal: number;
  automaticDiscount: number;
  couponDiscount: number;
  totalDiscount: number;
  taxableValue: number;
  gstRate: number;
  gstAmount: number;
  finalAmount: number;
  currency: string;
  appliedCoupon: {
    code: string;
    discountType: string;
    discountValue: number;
    discountAmount: number;
  } | null;
  discountSlab: {
    minimumCartValue: number;
    discountPercentage: number;
  };
  discountSlabs?: Array<{
    minimumCartValue: number;
    discountPercentage: number;
  }>;
  upsell: {
    available: boolean;
    nextThreshold?: number;
    currentCartValue?: number;
    amountToUnlock?: number;
    currentDiscountPercentage?: number;
    nextDiscountPercentage?: number;
    currentPayable?: number;
    newPayable?: number;
    additionalPayment?: number;
  };
  freeGift: {
    enabled: boolean;
    threshold: number;
    name: string;
    unlocked: boolean;
  };
  freeShippingThreshold?: number;
  shippingFee?: number;
  shipping?: number;
  items: Array<{
    productId: string;
    name: string;
    slug: string;
    sku?: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
    gstRate: number;
    image?: string;
  }>;
};

function roundOff(val: number): number {
  return Math.round(val);
}

export async function calculateCartPricing(args: {
  items: CartItemInput[];
  couponCode?: string;
  userId?: string;
  customGstRate?: number;
}): Promise<PricingResult> {
  const settings = await getOrCreatePricingSettings();
  const slabs = [...(settings.discountSlabs || [])].sort(
    (a, b) => a.minimumCartValue - b.minimumCartValue
  );

  if (!args.items || !args.items.length) {
    throw new AppError(400, "Cart is empty");
  }

  // 1. Fetch products & resolve line items
  const productIdsOrSlugs = args.items
    .map((i) => i.productId || i.slug)
    .filter((v): v is string => Boolean(v));

  const objectIds = productIdsOrSlugs.filter((id) => mongoose.Types.ObjectId.isValid(id));

  const products = await Product.find({
    $or: [{ _id: { $in: objectIds } }, { slug: { $in: productIdsOrSlugs } }],
  }).lean();

  const productMap = new Map<string, (typeof products)[0]>();
  for (const p of products) {
    productMap.set(p._id.toString(), p);
    productMap.set(p.slug, p);
  }

  let subtotal = 0;
  let totalWeightedGst = 0;

  const resolvedItems: PricingResult["items"] = [];

  for (const input of args.items) {
    const qty = Math.floor(Number(input.quantity));
    if (qty < 1) continue;

    const key = input.productId || input.slug || "";
    const p = productMap.get(key);
    if (!p) {
      throw new AppError(400, `Product not found: ${key}`);
    }
    if (p.isPromotionalGift === true || p.sku === "GIFT799" || p.slug === "free-gift-worth-799") {
      throw new AppError(400, `Promotional gift "${p.name}" cannot be purchased directly.`);
    }

    const rawUnitPrice = p.salePrice != null && p.salePrice >= 0 ? p.salePrice : p.price;
    if (!(rawUnitPrice >= 0)) {
      throw new AppError(400, `Invalid price for ${p.name}`);
    }
    const unitPrice = roundOff(rawUnitPrice);

    const lineTotal = roundOff(unitPrice * qty);
    subtotal += lineTotal;

    const itemGstRate = args.customGstRate ?? (p as any).gstRate ?? settings.defaultGstRate ?? 3;
    totalWeightedGst += itemGstRate * lineTotal;

    resolvedItems.push({
      productId: p._id.toString(),
      name: p.name,
      slug: p.slug,
      sku: p.sku || undefined,
      unitPrice,
      quantity: qty,
      lineTotal,
      gstRate: itemGstRate,
      image: p.images?.[0],
    });
  }

  subtotal = roundOff(subtotal);
  const effectiveGstRate =
    subtotal > 0
      ? Math.round((totalWeightedGst / subtotal) * 100) / 100
      : (settings.defaultGstRate ?? 3);

  // 2. Determine applicable discount slab
  let activeSlab = { minimumCartValue: 0, discountPercentage: 0 };
  for (const slab of slabs) {
    if (subtotal >= slab.minimumCartValue) {
      activeSlab = slab;
    }
  }

  let automaticDiscount = roundOff(subtotal * (activeSlab.discountPercentage / 100));

  // 3. Validate & Calculate Coupon Discount
  let couponDiscount = 0;
  let appliedCoupon: PricingResult["appliedCoupon"] = null;

  if (args.couponCode?.trim()) {
    const code = args.couponCode.trim().toUpperCase();
    const now = new Date();

    // Check Coupon collection first
    const couponDoc = await Coupon.findOne({ code, active: true }).lean();

    if (couponDoc) {
      // Validate dates
      if (couponDoc.startDate && new Date(couponDoc.startDate) > now) {
        throw new AppError(400, `Coupon ${code} is not active yet`);
      }
      if (couponDoc.endDate) {
        const end = new Date(couponDoc.endDate);
        if (
          end.getHours() === 0 &&
          end.getMinutes() === 0 &&
          end.getSeconds() === 0 &&
          end.getMilliseconds() === 0
        ) {
          end.setHours(23, 59, 59, 999);
        }
        if (end < now) {
          throw new AppError(400, `Coupon ${code} has expired`);
        }
      }
      // Validate usage limits (total uses, max unique people, per-user limit)
      const hasUsageLimit = couponDoc.usageLimit != null && couponDoc.usageLimit > 0;
      const hasMaxUsers = (couponDoc as any).maxUsers != null && (couponDoc as any).maxUsers > 0;
      const hasPerUserLimit = couponDoc.perUserLimit != null && couponDoc.perUserLimit > 0;

      if (hasUsageLimit || hasMaxUsers || hasPerUserLimit) {
        const metrics = await getSingleCouponUsageMetrics({
          code: couponDoc.code,
          userId: args.userId,
        });
        const limitErr = evaluateCouponUsageLimits({
          code,
          usageLimit: couponDoc.usageLimit,
          maxUsers: (couponDoc as any).maxUsers ?? null,
          perUserLimit: couponDoc.perUserLimit,
          timesUsed: couponDoc.timesUsed || 0,
          totalOrderUses: metrics.totalOrderUses,
          uniqueUsersCount: metrics.uniqueUsersCount,
          userUsesCount: metrics.userUsesCount,
          hasUserUsedBefore: metrics.hasUserUsedBefore,
          hasUserId: Boolean(args.userId),
        });
        if (limitErr) {
          throw new AppError(400, limitErr);
        }
      }
      // Validate minimum cart value
      if (couponDoc.minCartValue && subtotal < couponDoc.minCartValue) {
        throw new AppError(
          400,
          `Minimum cart value of ₹${couponDoc.minCartValue} required for coupon ${code}`
        );
      }

      // Calculate discount value
      let rawDiscount = 0;
      if (couponDoc.discountType === "percentage") {
        rawDiscount = subtotal * (couponDoc.discountValue / 100);
        if (couponDoc.maxDiscount != null && couponDoc.maxDiscount > 0) {
          rawDiscount = Math.min(rawDiscount, couponDoc.maxDiscount);
        }
      } else {
        rawDiscount = Math.min(couponDoc.discountValue, subtotal);
      }
      couponDiscount = roundOff(rawDiscount);

      appliedCoupon = {
        code: couponDoc.code,
        discountType: couponDoc.discountType,
        discountValue: couponDoc.discountValue,
        discountAmount: couponDiscount,
      };
    } else {
      throw new AppError(400, `Invalid or expired coupon code: ${code}`);
    }
  }

  // 4. Stacking Rules Enforcement
  let totalDiscount = 0;
  if (settings.allowCouponWithSlabDiscount) {
    totalDiscount = roundOff(automaticDiscount + couponDiscount);
  } else {
    // If stacking is disabled, give the customer the higher discount
    if (couponDiscount > automaticDiscount) {
      automaticDiscount = 0;
      totalDiscount = couponDiscount;
    } else {
      couponDiscount = 0;
      appliedCoupon = null;
      totalDiscount = automaticDiscount;
    }
  }

  // 5. Final Payable Amount & GST Extraction
  const finalAmount = Math.max(0, roundOff(subtotal - totalDiscount));

  // GST Calculation: Taxable Value = Final Amount / (1 + GST/100); GST = Final - Taxable
  const taxableValue = roundOff(finalAmount / (1 + effectiveGstRate / 100));
  const gstAmount = Math.max(0, roundOff(finalAmount - taxableValue));

  // 6. Dynamic Cart Upsell Calculation
  let upsell: PricingResult["upsell"] = { available: false };

  const nextSlab = slabs.find((s) => s.minimumCartValue > subtotal);
  if (nextSlab) {
    const nextThreshold = nextSlab.minimumCartValue;
    const amountToUnlock = roundOff(nextThreshold - subtotal);
    const newAutomaticDiscount = roundOff(nextThreshold * (nextSlab.discountPercentage / 100));

    let newTotalDiscount = 0;
    if (settings.allowCouponWithSlabDiscount) {
      newTotalDiscount = roundOff(newAutomaticDiscount + couponDiscount);
    } else {
      newTotalDiscount = Math.max(newAutomaticDiscount, couponDiscount);
    }

    const newPayable = Math.max(0, roundOff(nextThreshold - newTotalDiscount));
    const additionalPayment = roundOff(newPayable - finalAmount);

    upsell = {
      available: true,
      nextThreshold,
      currentCartValue: subtotal,
      amountToUnlock,
      currentDiscountPercentage: activeSlab.discountPercentage,
      nextDiscountPercentage: nextSlab.discountPercentage,
      currentPayable: finalAmount,
      newPayable,
      additionalPayment,
    };
  }

  const freeGiftEnabled = Boolean((settings as any).enableFreeGift);
  const freeGiftThreshold = Number((settings as any).freeGiftThreshold) || 6999;
  const freeGiftName = String((settings as any).freeGiftName || "Free Gift (Worth ₹799)");
  const freeShippingThreshold =
    (settings as any).freeShippingThreshold != null &&
    !isNaN(Number((settings as any).freeShippingThreshold))
      ? Number((settings as any).freeShippingThreshold)
      : 999;
  const shippingFee =
    (settings as any).shippingFee != null && !isNaN(Number((settings as any).shippingFee))
      ? Number((settings as any).shippingFee)
      : 199;
  const shipping = subtotal > 0 && subtotal < freeShippingThreshold ? shippingFee : 0;

  return {
    subtotal,
    automaticDiscount,
    couponDiscount,
    totalDiscount,
    taxableValue,
    gstRate: effectiveGstRate,
    gstAmount,
    finalAmount,
    currency: "INR",
    appliedCoupon,
    discountSlab: activeSlab,
    discountSlabs: slabs.map((s) => ({
      minimumCartValue: s.minimumCartValue,
      discountPercentage: s.discountPercentage,
    })),
    upsell,
    freeGift: {
      enabled: freeGiftEnabled,
      threshold: freeGiftThreshold,
      name: freeGiftName,
      unlocked: freeGiftEnabled && subtotal >= freeGiftThreshold,
    },
    freeShippingThreshold,
    shippingFee,
    shipping,
    items: resolvedItems,
  };
}
