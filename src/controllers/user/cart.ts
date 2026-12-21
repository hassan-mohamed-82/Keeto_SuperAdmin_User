// src/controllers/user/cart.ts
//
// CHANGES IN THIS FILE (see inline "✅ FIX" comments for exact spots):
//
// 1. getCart(): variations that could no longer be resolved against the DB
//    (deleted/inactive option or variation row) used to be silently dropped
//    via `.filter(Boolean)` while their price stayed baked into the item's
//    total. Now they're returned using the snapshot captured at add-to-cart
//    time, flagged `isAvailable: false`, and they force the whole cart item
//    into the "unavailable" bucket so the client knows to refresh instead of
//    checking out with a mystery price.
//
// 2. getCart(): addons were previously trusted 100% from the stored snapshot
//    with zero live DB check. They're now validated the same way variations
//    are (batch-fetched, checked for existence/active status), for
//    consistency and so a deleted/deactivated addon can't silently ride
//    along in the total.
//
// 3. getCart(): the try/catch around calculateCalculatedPrice() used to
//    swallow errors (e.g. food deleted) and silently fall back to the old
//    stored price as if everything were fine. Now the item is marked
//    unavailable when that lookup fails.
//
// Nothing else in this file (addToCart, updateCartItem, removeCartItem,
// clearCart, validateCartPricing) was changed — their addon/variation
// validation already rejects unknown IDs correctly.

import { Request, Response } from "express";
import { db } from "../../models/connection";
import {
    cartItems,
    food,
    restaurants,
    variationOptions,
    foodVariations,
    addons,
    freeDeliveryOffers,
    branches,
    subcategories,
    branchSubcategories,
    offers,
    offerFoods,
    orders,
    weightRequests,
    restaurantSettings,
} from "../../models/schema";

import { eq, and, inArray, isNull, sql } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors/NotFound";
import { v4 as uuidv4 } from "uuid";
import { formatProductsWithDiscounts } from "../../services/discount.service";
import { validateUserNotBlocked } from "../../utils/userBlockCheck";
import { validateUserPhone } from "../../utils/userPhoneCheck";
import { type BranchInfo, getUnavailableBranchesForFoods } from "../../helpers/food.helper";
import { resolveBranchIdForCart, validateFoodAvailabilityForCart } from "../../helpers/cart.helper";
import {
    resolveBranchIdFromAddress,
    calculateCalculatedPrice,
    type ServiceModule,
} from "../../helpers/pricing.helper";
import { getAddonIds, loadFoodOptionAddons, resolveOptionAddons } from "../../helpers/optionAddons.helper";
import { activeFoodCondition } from "../../helpers/foodConditions";
import { findAutoAcceptedRows, isAutoAccepted } from "../../helpers/weightRequestClosureCart.helper";
import {
    resolveBranchContext,
    readLocationParams,
    isAggregatorSource,
} from "../../helpers/branchLocator.helper";
import { computeWeightedLineTotal, priceCartLine, validateWeightInput, type SelectedWeightOption } from "../../helpers/weightPricing.helper";
import {
    assertCartWriteAllowed,
    ACTIVE_WEIGHT_REQUEST_STATUSES,
    canCheckoutWeightedCart,
    findActiveWeightRequest,
    FROZEN_CART_STATUSES,
    hasUnitPriceChanged,
    isWeighedRow,
    isWeightBoundRow,
    snapshotPricing,
    weightedLineTotal,
} from "../../helpers/weightCart.helper";
import { resolveFirstOrderDiscount } from "../../helpers/firstOrderDiscount.helper";
import { resolveOrderTaxes } from "../../helpers/tax.helper";
import { assertBranchOffersModule } from "../../helpers/branchModules.helper";
import {
    expandAndNormalizeVariationInputs,
    validateFoodVariationsSelection,
} from "../../helpers/cartVariationValidation.helper";

/* =========================================
   Helpers
========================================= */
const normalizeVariations = (variations: any) => {
    const safe = Array.isArray(variations) ? variations : [];
    return safe
        .map(v => {
            const optionId = v?.optionId || v?.option_id || (Array.isArray(v?.options) ? v.options[0] : undefined);
            const variationId = v?.variationId || v?.variation_id || v?.id;
            return optionId ? { ...v, optionId, variationId } : v;
        })
        .filter(v => v?.optionId)
        .sort((a, b) => String(a.optionId).localeCompare(String(b.optionId)));
};

const normalizeAddons = (addonsInput: any) => {
    const safe = Array.isArray(addonsInput) ? addonsInput : [];
    return safe
        .filter(a => a?.addonId)
        .sort((a, b) => String(a.addonId).localeCompare(String(b.addonId)));
};

const deepParseJSON = (data: any): any => {
    if (typeof data === "string") {
        try {
            return deepParseJSON(JSON.parse(data));
        } catch {
            return data;
        }
    }
    return data;
};

const parseCartSnapshot = (raw: any): { variations: any[]; addons: any[] } => {
    const parsed = deepParseJSON(raw);
    if (Array.isArray(parsed)) {
        return { variations: parsed, addons: [] };
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return {
            variations: Array.isArray(parsed.variations) ? parsed.variations : [],
            addons: Array.isArray(parsed.addons) ? parsed.addons : [],
        };
    }
    return { variations: [], addons: [] };
};

/** Cart subtotal from stored line totals (excluding rows marked unavailable by the restaurant). */
const sumStoredCartSubtotal = async (userId: string, restaurantId: string): Promise<number> => {
    const rows = await db
        .select({ totalPrice: cartItems.totalPrice, isUnavailable: cartItems.isUnavailable })
        .from(cartItems)
        .where(and(eq(cartItems.userId, userId), eq(cartItems.restaurantId, restaurantId)));
    return rows
        .filter(r => !r.isUnavailable)
        .reduce((s, r) => s + parseFloat(r.totalPrice as string || "0"), 0);
};

/** Extract all variantOptionIds from a parsed variations snapshot */
const extractOptionIds = (parsedVariations: any[]): string[] =>
    parsedVariations
        .map((v: any) => v.optionId)
        .filter(Boolean);

/* =========================================
   1. ADD TO CART
========================================= */
/**
 * Branch + service module for cart writes.
 *  - Any source other than food_aggregator(_web) → exactly the old behavior (lat/lng ignored).
 *  - food_aggregator(_web) + lat/lng or addressId → nearest branch delivering there;
 *    serviceModule defaults to "delivery".
 */
const resolveCartBranch = async (req: any, restaurantId: string, userId?: string) => {
    const params = readLocationParams(req);
    const ctx = await resolveBranchContext({
        ...params,
        restaurantId,
        userId,
        legacyResolveFromAddress: async (addressId, restId) => {
            try {
                return await resolveBranchIdFromAddress(addressId, restId);
            } catch (err: any) {
                throw new BadRequest(err.message || "Could not resolve delivery branch for this address.");
            }
        },
    });
    const isNearestFlow = isAggregatorSource(params.orderSource);
    // Aggregator: always delivery (delivery-only flow). Others: unchanged.
    const serviceModule = (isNearestFlow ? "delivery" : (params.serviceModule as ServiceModule) || null) as ServiceModule | null;

    // Branch modules: the branch (from branchId, addressId or nearest location) must offer the chosen module.
    await assertBranchOffersModule(ctx.branchId, serviceModule, restaurantId);

    return {
        branchId: ctx.branchId,
        serviceModule,
        resolvedBy: ctx.resolvedBy,
        nearestBranch: ctx.nearestBranch,
    };
};

export const addToCart = async (req: Request | any, res: Response) => {
    const userId = req.user?.id;
    const isGuestUser = Boolean(req.user?.isGuest);

    await validateUserPhone(userId, isGuestUser, req.body);

    const {
        foodId,
        offerId,
        quantity: rawQuantity = 1,
        weight,
        variations = [],
        addons: requestAddons = [],
        note,
        branchId,
        addressId,
        serviceModule,
    } = req.body;

    const quantity = rawQuantity != null ? Number(rawQuantity) : 1;
    if (!Number.isInteger(quantity) || quantity < 1) {
        throw new BadRequest("Quantity must be at least 1");
    }

    if (!foodId && !offerId) {
        throw new BadRequest("foodId or offerId is required");
    }

    // ─── If adding a bundle offer ────────────────────────────────────
    if (offerId) {
        const [offer] = await db.select().from(offers).where(eq(offers.id, offerId)).limit(1);
        if (!offer) throw new BadRequest("Offer not found");
        if (offer.status !== "active") throw new BadRequest("This offer is no longer active");
        const now = new Date();
        if (new Date(offer.endDate) < now) throw new BadRequest("This offer has expired");
        if (new Date(offer.startDate) > now) throw new BadRequest("This offer has not started yet");

        await validateUserNotBlocked(userId, offer?.restaurantId || "");

        const bundleFoods = await db.select().from(offerFoods).where(eq(offerFoods.offerId, offerId));
        if (bundleFoods.length === 0) {
            throw new BadRequest("This bundle offer has no foods configured.");
        }
        const representativeFoodId: string = foodId || bundleFoods[0].foodId;

        const offerBranch = await resolveCartBranch(req, offer.restaurantId || "", userId);
        const resolvedBranchId: string | null = offerBranch.branchId;

        if (resolvedBranchId) {
            const [br] = await db
                .select({ id: branches.id })
                .from(branches)
                .where(and(eq(branches.id, resolvedBranchId), eq(branches.restaurantId, offer?.restaurantId || ""), eq(branches.status, "active")))
                .limit(1);
            if (!br) throw new BadRequest("Selected branch not found or inactive.");
        }

        const existingCart = await db.select().from(cartItems)
            .where(eq(cartItems.userId, userId))
            .limit(1);

        if (existingCart.length > 0 && existingCart[0].restaurantId !== offer.restaurantId) {
            return res.status(409).json({
                success: false,
                message: "You have food from another restaurant",
                clearCartRequired: true,
            });
        }

        if (resolvedBranchId && existingCart.length > 0 && existingCart[0].branchId && existingCart[0].branchId !== resolvedBranchId) {
            throw new BadRequest("All cart items must belong to the same branch. Please clear your cart before adding items from a different branch.");
        }

        // Bundle offers are normal (unit) items: allowed during an active weight request,
        // rejected only while the cart is frozen for payment.
        assertCartWriteAllowed({
            kind: "add",
            activeRequest: await findActiveWeightRequest(userId, offer.restaurantId || ""),
            targetIsWeightBound: false,
        });

        const unitPrice = parseFloat(offer.price);
        const resolvedServiceModule = offerBranch.serviceModule;

        const [existingOfferItem] = await db.select().from(cartItems)
            .where(and(eq(cartItems.userId, userId), eq(cartItems.offerId, offerId)))
            .limit(1);

        if (existingOfferItem) {
            const newQty = existingOfferItem.quantity + quantity;
            await db.update(cartItems)
                .set({
                    quantity: newQty,
                    unitPrice: unitPrice.toString(),
                    totalPrice: (unitPrice * newQty).toFixed(2),
                    variations: JSON.stringify({ variations: [] }),
                    addons: JSON.stringify([]),
                    ...(resolvedBranchId ? { branchId: resolvedBranchId } : {}),
                    ...(resolvedServiceModule ? { serviceModule: resolvedServiceModule } : {}),
                    ...(note !== undefined ? { note: note || null } : {}),
                })
                .where(eq(cartItems.id, existingOfferItem.id));
        } else {
            await db.insert(cartItems).values({
                id: uuidv4(),
                userId,
                restaurantId: offer.restaurantId || "",
                foodId: representativeFoodId,
                offerId: offer.id || "",
                quantity,
                unitPrice: unitPrice.toString(),
                totalPrice: (unitPrice * quantity).toFixed(2),
                variations: JSON.stringify({ variations: [] }),
                addons: JSON.stringify([]),
                branchId: resolvedBranchId || undefined,
                serviceModule: resolvedServiceModule || undefined,
                note: note || null,
            });
        }

        return SuccessResponse(res, {
            message: "Offer added to cart successfully",
            data: {
                offerId: offer.id,
                name: offer.name,
                unitPrice,
                totalPrice: unitPrice * quantity,
                resolvedBranchId,
                serviceModule: resolvedServiceModule,
                nearestBranch: offerBranch.nearestBranch,
            },
        });
    }

    const safeVariations = Array.isArray(variations) ? variations : [];
    const safeAddons = Array.isArray(requestAddons) ? requestAddons : [];

    const [itemFood] = await db.select().from(food).where(and(eq(food.id, foodId), activeFoodCondition)).limit(1);
    if (!itemFood) throw new BadRequest("Food not found");

    const isWeightedFood = itemFood.sold_by === "weight";
    // Full weight validation (including weight-group option derivation) runs after the selected
    // options are loaded below (line ~393). Here we only do a quick unit-sold guard: if the food
    // is NOT weight-based, reject any positive weight that was sent so we fail fast.
    const numericWeight = (weight !== undefined && weight !== null && weight !== "") ? Number(weight) : null;
    if (!isWeightedFood && numericWeight !== null && Number.isFinite(numericWeight) && numericWeight > 0) {
        throw new BadRequest("Weight cannot be specified for unit-sold products");
    }
    // Placeholder; will be assigned after full validation below.
    let requestedWeight: number | null = null;

    // 🛡️ Block check
    await validateUserNotBlocked(userId, itemFood.restaurantid);

    if (itemFood.isOutOfStock || itemFood.status === "inactive") {
        throw new BadRequest("This item is currently out of stock.");
    }

    // ─── Resolve branch (branchId | lat+lng → nearest | addressId) ────
    const foodBranch = await resolveCartBranch(req, itemFood.restaurantid, userId);
    const resolvedBranchId: string | null = foodBranch.branchId;

    if (resolvedBranchId && !branchId) {
        const [br] = await db
            .select({ id: branches.id })
            .from(branches)
            .where(and(eq(branches.id, resolvedBranchId), eq(branches.status, "active")))
            .limit(1);
        if (!br) throw new BadRequest("Resolved delivery branch is inactive.");
    }

    if (resolvedBranchId && branchId) {
        const [br] = await db
            .select({ id: branches.id })
            .from(branches)
            .where(and(eq(branches.id, resolvedBranchId), eq(branches.restaurantId, itemFood.restaurantid), eq(branches.status, "active")))
            .limit(1);
        if (!br) throw new BadRequest("Selected branch not found or inactive.");
    }

    // ─── Validate subcategory-branch availability ─────────────────────
    if (resolvedBranchId && itemFood.subcategoryid) {
        const [inactiveSubcat] = await db
            .select({ subcategoryId: branchSubcategories.subcategoryId })
            .from(branchSubcategories)
            .where(and(
                eq(branchSubcategories.branchId, resolvedBranchId),
                eq(branchSubcategories.subcategoryId, itemFood.subcategoryid),
                eq(branchSubcategories.status, "inactive")
            ))
            .limit(1);
        if (inactiveSubcat) {
            throw new BadRequest("This item's category is not available at the selected branch or at your location");
        }
    }

    // ─── Validate food availability at branch (ingredient/menu locks) ─
    await validateFoodAvailabilityForCart(foodId, resolvedBranchId || undefined, undefined, itemFood.restaurantid);

    // 🛡️ Weight-request cart rules: weighted foods cannot be added while a request is active; normal items and
    // weighted foods accepted automatically (weight requests closed) can, except while the cart is frozen for payment.
    assertCartWriteAllowed({
        kind: "add",
        activeRequest: await findActiveWeightRequest(userId, itemFood.restaurantid),
        targetIsWeightBound: isWeightedFood && !(await isAutoAccepted({ foodId }, resolvedBranchId, foodBranch.serviceModule)),
    });

    // ─── Validate restaurant membership ─────────────────────────────
    const existingCart = await db.select().from(cartItems)
        .where(eq(cartItems.userId, userId))
        .limit(1);

    if (existingCart.length > 0 && existingCart[0].restaurantId !== itemFood.restaurantid) {
        return res.status(409).json({
            success: false,
            message: "You have food from another restaurant",
            clearCartRequired: true,
        });
    }

    if (resolvedBranchId && existingCart.length > 0 && existingCart[0].branchId && existingCart[0].branchId !== resolvedBranchId) {
        throw new BadRequest("All cart items must belong to the same branch. Please clear your cart before adding items from a different branch.");
    }

    // ─── Validate variation options ──────────────────────────────────
    const dbVariations = await db
        .select()
        .from(foodVariations)
        .where(eq(foodVariations.foodId, foodId));

    const dbVariationIds = dbVariations.map(v => v.id);
    const dbOptions = dbVariationIds.length > 0
        ? await db
            .select()
            .from(variationOptions)
            .where(inArray(variationOptions.variationId, dbVariationIds))
        : [];

    const normalizedInputVariations = expandAndNormalizeVariationInputs(safeVariations);
    const { normalizedSelections: validatedVariations, selectedWeightOptions } = validateFoodVariationsSelection({
        dbVariations,
        dbOptions,
        selectedVariations: normalizedInputVariations,
    });

    // ⚖️ Full weight validation: weight-group option derivation + allow_custom_weight rules.
    // Returns the normalised weight (or null for unit-sold foods).
    requestedWeight = validateWeightInput(itemFood, weight, selectedWeightOptions);
    const hasWeightOption = selectedWeightOptions.some(o => o.isWeightGroup);

    // ─── Addons validation ───────────────────────────────────────────
    // Addons linked to the selected options: availability, required ones and their price
    const optionAddons = resolveOptionAddons({
        config: (await loadFoodOptionAddons(db, [foodId])).get(foodId),
        selectedOptionIds: validatedVariations.map((v) => v.optionId),
        addonIds: getAddonIds(safeAddons),
    });
    if (optionAddons.error) throw new BadRequest(optionAddons.error);

    let addonSnapshot: { addonId: string; name: string; nameAr: string; price: string }[] = [];
    if (safeAddons.length > 0) {
        const normalizedAddons = safeAddons.map((a: any) => {
            const addonId = a?.addonId || a?.id;
            if (!addonId || typeof addonId !== "string") {
                throw new BadRequest("Each addon must have a valid addonId");
            }
            return { ...a, addonId };
        });
        const allowedAddonIds: string[] = Array.isArray(itemFood.addonsId) ? itemFood.addonsId : [];
        if (allowedAddonIds.length > 0) {
            for (const a of normalizedAddons) {
                if (!allowedAddonIds.includes(a.addonId) && !optionAddons.prices.has(a.addonId)) {
                    throw new BadRequest(`Addon ${a.addonId} is not available for this food item`);
                }
            }
        }
        const requestedAddonIds = [...new Set(normalizedAddons.map((a: any) => a.addonId))];
        const dbAddons = await db.select().from(addons).where(inArray(addons.id, requestedAddonIds));
        for (const a of normalizedAddons) {
            const dbAddon = dbAddons.find(d => d.id === a.addonId);
            if (!dbAddon) throw new BadRequest(`Addon not found: ${a.addonId}`);
            if (dbAddon.restaurantid !== itemFood.restaurantid) {
                throw new BadRequest(`Addon ${a.addonId} does not belong to this restaurant`);
            }
            if (dbAddon.status === "inactive") throw new BadRequest(`Addon "${dbAddon.name}" is currently unavailable`);
            addonSnapshot.push({
                addonId: dbAddon.id,
                name: dbAddon.name,
                nameAr: dbAddon.nameAr,
                price: optionAddons.prices.get(dbAddon.id)?.toFixed(2) ?? dbAddon.price,
            });
        }
    }

    // ─── Calculate unit price via pricing engine ─────────────────────
    const optionIds = validatedVariations.map((v) => v.optionId).filter(Boolean);
    const resolvedServiceModule = foodBranch.serviceModule;

    // let unitPrice: number;
    // if (resolvedBranchId && resolvedServiceModule) {
    const priceResult = await calculateCalculatedPrice(
        foodId,
        optionIds,
        resolvedBranchId || null,
        resolvedServiceModule || undefined
    );
    if (!priceResult.isAvailable) {
        throw new BadRequest("This item or one of its options is currently unavailable on this channel.");
    }
    const addonTotal = addonSnapshot.reduce((sum, a) => sum + Number(a.price || 0), 0);
    const unitPrice = priceResult.totalUnitPrice + addonTotal;
// }else {
//                 const basePrice = Number(itemFood.price);
//                 let totalExtra = 0;
//                 for (const selected of safeVariations) {
//                     const [opt] = await db.select({ additionalPrice: variationOptions.additionalPrice }).from(variationOptions).where(eq(variationOptions.id, selected.optionId)).limit(1);
//                     totalExtra += Number(opt?.additionalPrice || 0);
//                 }
//                 const addonTotal = addonSnapshot.reduce((sum, a) => sum + Number(a.price || 0), 0);
//                 unitPrice = basePrice + totalExtra + addonTotal;
//             }
    // ─── Build full variation snapshot with names from DB ───────────
    const variationSnapshotList: any[] = [];
    if (validatedVariations.length > 0) {
        const allOptionIds = validatedVariations.map((v) => v.optionId).filter(Boolean);
        const dbOptionsWithParent = allOptionIds.length > 0
            ? await db
                .select({
                    optionId: variationOptions.id,
                    optionName: variationOptions.optionName,
                    optionNameAr: variationOptions.optionNameAr,
                    optionNameFr: variationOptions.optionNameFr,
                    additionalPrice: variationOptions.additionalPrice,
                    priceMode: variationOptions.priceMode,
                    variationId: foodVariations.id,
                    variationName: foodVariations.name,
                    variationNameAr: foodVariations.nameAr,
                    variationNameFr: foodVariations.nameFr,
                    isWeightGroup: foodVariations.isWeightGroup,
                })
                .from(variationOptions)
                .leftJoin(foodVariations, eq(variationOptions.variationId, foodVariations.id))
                .where(inArray(variationOptions.id, allOptionIds))
            : [];

        const optionDetailsMap = new Map(dbOptionsWithParent.map(o => [o.optionId, o]));
        // Channel/branch-resolved option prices (same source as checkout), not the raw additionalPrice.
        const resolvedOptionMap = new Map(priceResult.variants.map(r => [r.variantOptionId, r]));

        for (const v of validatedVariations) {
            const details = optionDetailsMap.get(v.optionId);
            const resolved = resolvedOptionMap.get(v.optionId);
            const optionPrice = Number(resolved?.price ?? details?.additionalPrice ?? v.additionalPrice ?? 0).toFixed(2);
            variationSnapshotList.push({
                variationId: details?.variationId ?? v.variationId ?? null,
                variationName: details?.variationName ?? v.variationName ?? null,
                variationNameAr: details?.variationNameAr ?? v.variationNameAr ?? null,
                variationNameFr: details?.variationNameFr ?? v.variationNameFr ?? null,
                optionId: details?.optionId ?? v.optionId ?? null,
                optionName: details?.optionName ?? v.optionName ?? null,
                optionNameAr: details?.optionNameAr ?? v.optionNameAr ?? null,
                optionNameFr: details?.optionNameFr ?? v.optionNameFr ?? null,
                additionalPrice: optionPrice,
                price: optionPrice,
                priceMode: (details?.priceMode ?? v.priceMode ?? "fixed") as "fixed" | "per_weight",
                isWeightGroup: Boolean(details?.isWeightGroup ?? v.isWeightGroup),
            });
        }
    }

    for (const v of variationSnapshotList) {
        if (!isWeightedFood && v.priceMode === "per_weight") {
            throw new BadRequest("per_weight price_mode is only allowed on weight-based products");
        }
    }

    // ─── Dedup existing cart item ────────────────────────────────────
    const normalizedVariationsList = normalizeVariations(variationSnapshotList);
    const normalizedAddonsList = normalizeAddons(addonSnapshot);

    const makeDedupeKey = (vars: any[], addonsList: any[]) => JSON.stringify({
        variations: vars.map(v => v.optionId).sort(),
        addons: addonsList.map(a => a.addonId).sort(),
    });
    const key = makeDedupeKey(normalizedVariationsList, normalizedAddonsList);
    const snapshot = { variations: variationSnapshotList };

    // Only unlocked customer rows can be merged into (a locked row belongs to a weight request).
    const existingItems = await db.select().from(cartItems)
        .where(and(
            eq(cartItems.userId, userId),
            eq(cartItems.foodId, foodId),
            isNull(cartItems.weightRequestId),
            eq(cartItems.addedBy, "customer"),
            isNull(cartItems.offerId)
        ));

    // A preset weight option merges by incrementing quantity; custom weight merges by summing weights.
    const existingSame = existingItems.find(item => {
        const { variations: dbVars } = parseCartSnapshot(item.variations);
        const dbAddonsParsed = deepParseJSON(item.addons);
        const dbAddonsList = Array.isArray(dbAddonsParsed) ? dbAddonsParsed : [];
        return makeDedupeKey(normalizeVariations(dbVars), normalizeAddons(dbAddonsList)) === key;
    });

    const unitPriceNumber = unitPrice;
    const unitPriceStr = isWeightedFood ? priceResult.basePrice.toFixed(2) : unitPriceNumber.toFixed(2);
    const weightedOptionExtras = [
        ...variationSnapshotList.map(v => ({ price: v.price || v.additionalPrice, priceMode: v.priceMode })),
        ...addonSnapshot.map(a => ({ price: a.price, priceMode: "fixed" })),
    ];

    let lineTotalStr: string;
    if (existingSame) {
        if (isWeightedFood) {
            if (hasWeightOption) {
                // If weight-group option selected (e.g. 1/4 kg), keep weight as option weight and increment quantity
                const addQty = Math.max(1, Number(quantity) || 1);
                const newQty = existingSame.quantity + addQty;
                const newTotalPriceStr = computeWeightedLineTotal(requestedWeight!, unitPriceStr, weightedOptionExtras, newQty);
                lineTotalStr = newTotalPriceStr;
                await db.update(cartItems)
                    .set({
                        quantity: newQty,
                        weight: requestedWeight!.toFixed(3),
                        weightUnit: itemFood.weight_unit,
                        unitPrice: unitPriceStr,
                        totalPrice: newTotalPriceStr,
                        variations: JSON.stringify(snapshot),
                        addons: JSON.stringify(addonSnapshot),
                        ...(resolvedBranchId ? { branchId: resolvedBranchId } : {}),
                        ...(resolvedServiceModule ? { serviceModule: resolvedServiceModule } : {}),
                        ...(note !== undefined ? { note: note || null } : {}),
                    })
                    .where(eq(cartItems.id, existingSame.id));
            } else {
                // Custom weight: Sum in thousandths to avoid float drift, then re-validate (sane maximum applies to the sum).
                const summed = (Math.round(Number(existingSame.weight || 0) * 1000) + Math.round(requestedWeight! * 1000)) / 1000;
                const newWeight = validateWeightInput(itemFood, summed, selectedWeightOptions)!;
                const newTotalPriceStr = computeWeightedLineTotal(newWeight, unitPriceStr, weightedOptionExtras, 1);
                lineTotalStr = newTotalPriceStr;
                await db.update(cartItems)
                    .set({
                        quantity: 1,
                        weight: newWeight.toFixed(3),
                        weightUnit: itemFood.weight_unit,
                        unitPrice: unitPriceStr,
                        totalPrice: newTotalPriceStr,
                        variations: JSON.stringify(snapshot),
                        addons: JSON.stringify(addonSnapshot),
                        ...(resolvedBranchId ? { branchId: resolvedBranchId } : {}),
                        ...(resolvedServiceModule ? { serviceModule: resolvedServiceModule } : {}),
                        ...(note !== undefined ? { note: note || null } : {}),
                    })
                    .where(eq(cartItems.id, existingSame.id));
            }
        } else {
            const newQty = existingSame.quantity + quantity;
            const priceCents = Math.round(unitPriceNumber * 100);
            const newTotalPriceStr = ((priceCents * newQty) / 100).toFixed(2);
            lineTotalStr = newTotalPriceStr;
            await db.update(cartItems)
                .set({
                    quantity: newQty,
                    unitPrice: unitPriceStr,
                    totalPrice: newTotalPriceStr,
                    variations: JSON.stringify(snapshot),
                    addons: JSON.stringify(addonSnapshot),
                    ...(resolvedBranchId ? { branchId: resolvedBranchId } : {}),
                    ...(resolvedServiceModule ? { serviceModule: resolvedServiceModule } : {}),
                    ...(note !== undefined ? { note: note || null } : {}),
                })
                .where(eq(cartItems.id, existingSame.id));
        }
    } else {
        const itemQty = (isWeightedFood && !hasWeightOption) ? 1 : Math.max(1, Number(quantity) || 1);
        let itemTotalPriceStr: string;
        if (isWeightedFood) {
            itemTotalPriceStr = computeWeightedLineTotal(requestedWeight!, unitPriceStr, weightedOptionExtras, itemQty);
        } else {
            const priceCents = Math.round(unitPriceNumber * 100);
            itemTotalPriceStr = ((priceCents * itemQty) / 100).toFixed(2);
        }
        lineTotalStr = itemTotalPriceStr;
        await db.insert(cartItems).values({
            id: uuidv4(),
            userId,
            restaurantId: itemFood.restaurantid,
            foodId,
            quantity: itemQty,
            weight: isWeightedFood ? requestedWeight!.toFixed(3) : null,
            weightUnit: isWeightedFood ? itemFood.weight_unit : null,
            finalWeight: null,
            isUnavailable: false,
            weightRequestId: null,
            unitPrice: unitPriceStr,
            totalPrice: itemTotalPriceStr,
            variations: JSON.stringify(snapshot),
            addons: JSON.stringify(addonSnapshot),
            branchId: resolvedBranchId || undefined,
            serviceModule: resolvedServiceModule || undefined,
            note: note || null,
        });
    }

    // ─── First-order discount preview (registered users only) ────────
    let firstOrderDiscount: any = null;
    if (!isGuestUser && itemFood?.restaurantid) {
        // Whole-cart subtotal from the stored line totals (weighted rows store the weighted
        // line total), excluding rows the restaurant marked unavailable.
        const orderSource = (req.body?.orderSource || req.query?.orderSource) as string | undefined;
        const cartSubtotalForFod = await sumStoredCartSubtotal(userId, itemFood.restaurantid);
        const fodResult = await resolveFirstOrderDiscount(userId, itemFood.restaurantid, cartSubtotalForFod, orderSource);
        if (fodResult) {
            firstOrderDiscount = {
                discountId: fodResult.discount.id,
                name: fodResult.discount.name,
                nameAr: fodResult.discount.nameAr,
                nameFr: fodResult.discount.nameFr,
                discountType: fodResult.discount.discountType,
                discountValue: parseFloat(fodResult.discount.discountValue as string),
                discountAmount: fodResult.discountAmount,
                maxDiscountAmount: fodResult.discount.maxDiscountAmount
                    ? parseFloat(fodResult.discount.maxDiscountAmount as string)
                    : null,
                firstOrderCount: fodResult.discount.firstOrderCount,
            };
        }
    }

    return SuccessResponse(res, {
        message: "Added to cart successfully",
        data: {
            unitPrice,
            totalPrice: parseFloat(lineTotalStr),
            weight: isWeightedFood ? requestedWeight : null,
            resolvedBranchId,
            serviceModule: resolvedServiceModule,
            nearestBranch: foodBranch.nearestBranch,
            firstOrderDiscount,
        },
    });
};

/* =========================================
   2. GET CART (Optimized & Fixed)
========================================= */
export const getCart = async (req: Request | any, res: Response) => {
    const userId = req.user?.id;
    const queryRestaurantId = req.query.restaurantId as string | undefined;
    const branchId = req.query.branchId as string | undefined;
    const addressId = req.query.addressId as string | undefined;
    const orderSource = (req.query.orderSource || req.query.ordersource) as string | undefined;
    // Aggregator is delivery-only → price the cart as delivery. Other sources unchanged.
    const serviceModule = (isAggregatorSource(orderSource) ? "delivery" : req.query.serviceModule) as
        | ServiceModule
        | undefined;

    const conditions = [eq(cartItems.userId, userId)];
    if (queryRestaurantId) {
        conditions.push(eq(cartItems.restaurantId, queryRestaurantId));
    }

    const items = await db
        .select({
            cartId: cartItems.id,
            foodId: food.id,
            name: food.name,
            nameAr: food.nameAr,
            nameFr: food.nameFr,
            description: food.description,
            descriptionAr: food.descriptionAr,
            descriptionFr: food.descriptionFr,
            image: food.image,
            price: food.price,
            discountId: food.discountId,
            discountType: food.discount_type,
            discountValue: food.discount_value,
            isOutOfStock: food.isOutOfStock,
            status: food.status,
            restaurantId: restaurants.id,
            restaurantName: restaurants.name,
            quantity: cartItems.quantity,
            unitPrice: cartItems.unitPrice,
            totalPrice: cartItems.totalPrice,
            variations: cartItems.variations,
            addons: cartItems.addons,
            note: cartItems.note,
            storedBranchId: cartItems.branchId,
            storedServiceModule: cartItems.serviceModule,
            subcategoryId: food.subcategoryid,
            offerId: cartItems.offerId,
            weight: cartItems.weight,
            finalWeight: cartItems.finalWeight,
            weightUnit: cartItems.weightUnit,
            isUnavailable: cartItems.isUnavailable,
            weightRequestId: cartItems.weightRequestId,
            addedBy: cartItems.addedBy,
            addedByAdminId: cartItems.addedByAdminId,
            sold_by: food.sold_by,
            foodWeightUnit: food.weight_unit,
            allow_custom_weight: food.allow_custom_weight,
        })
        .from(cartItems)
        .leftJoin(food, and(eq(cartItems.foodId, food.id), activeFoodCondition))
        .leftJoin(restaurants, eq(cartItems.restaurantId, restaurants.id))
        .where(and(...conditions));

    if (items.length === 0) {
        return SuccessResponse(res, {
            data: {
                items: [],
                unavailableItems: [],
                hasUnavailableItems: false,
                hasPriceChanges: false,
                totalSummary: {
                    subtotal: 0,
                    originalSubtotal: 0,
                    totalDiscount: 0,
                }
            }
        });
    }

    const restaurantId = items[0].restaurantId;

    // ─── Resolve active branch for this request ──────────────────────
    let targetBranchId: string | undefined = undefined;
    const locationParams = readLocationParams(req);
    // Nearest-branch flow only for food_aggregator / food_aggregator_web.
    const sentLocation =
        (locationParams.lat !== undefined && locationParams.lng !== undefined) || Boolean(addressId);
    // Nothing sent → users.lat/lng, but only when the cart has no stored branch
    // (the stored branch is what checkout uses, so the cart must not be repriced against another one).
    const useSavedLocation = !sentLocation && Boolean(userId) && !items.some((i: any) => i.storedBranchId);
    const useNearestFlow =
        !branchId &&
        Boolean(restaurantId) &&
        isAggregatorSource(orderSource) &&
        (sentLocation || useSavedLocation);

    if (useNearestFlow) {
        // lat+lng (or aggregator address) → nearest branch delivering there; cart stays readable if none.
        try {
            const ctx = await resolveBranchContext({ ...locationParams, restaurantId, userId });
            targetBranchId = ctx.branchId || undefined;
        } catch {
            targetBranchId = undefined;
        }
    } else if (branchId || addressId) {
        targetBranchId = (await resolveBranchIdForCart(branchId, addressId, restaurantId || undefined)) || undefined;
    }

    // ─── Fetch Active Restaurant Branches (For Multi-branch Price Checks) ───
    let activeRestaurantBranches: Array<{ id: string; name: string; nameAr?: string | null }> = [];
    if (!targetBranchId && restaurantId) {
        activeRestaurantBranches = await db
            .select({
                id: branches.id,
                name: branches.name,
                nameAr: branches.nameAr,
            })
            .from(branches)
            .where(and(eq(branches.restaurantId, restaurantId), eq(branches.status, "active")));
    }

    // ─── Separate offer items and regular food items ───────────────────
    const normalItems = items.filter(i => !i.offerId);
    const offerCartItems = items.filter(i => i.offerId);

    // ─── Fetch Offer Data for Bundle Offer Items in Cart ──────────────
    const offerIds = [...new Set(offerCartItems.map(i => i.offerId!))];
    const dbOffers = offerIds.length > 0
        ? await db.select().from(offers).where(inArray(offers.id, offerIds))
        : [];
    const offersMap = new Map(dbOffers.map(o => [o.id, o]));

    const dbOfferFoods = offerIds.length > 0
        ? await db
            .select({
                offerId: offerFoods.offerId,
                foodId: offerFoods.foodId,
                quantity: offerFoods.quantity,
                variations: offerFoods.variations,
                foodName: food.name,
                foodNameAr: food.nameAr,
                foodImage: food.image,
                foodPrice: food.price,
            })
            .from(offerFoods)
            .innerJoin(food, eq(offerFoods.foodId, food.id))
            .where(and(inArray(offerFoods.offerId, offerIds), activeFoodCondition))
        : [];

    const offerFoodsGroupMap = new Map<string, any[]>();
    for (const ofRow of dbOfferFoods) {
        if (!offerFoodsGroupMap.has(ofRow.offerId)) {
            offerFoodsGroupMap.set(ofRow.offerId, []);
        }
        offerFoodsGroupMap.get(ofRow.offerId)!.push({
            foodId: ofRow.foodId,
            name: ofRow.foodName,
            nameAr: ofRow.foodNameAr,
            image: ofRow.foodImage,
            price: parseFloat(ofRow.foodPrice || "0"),
            quantity: ofRow.quantity,
            variations: ofRow.variations ?? [],
        });
    }

    const nowForOffers = new Date();
    const formattedOfferAvailableItems: any[] = [];
    let unavailableCartItemsData: Array<typeof items[number] & { unavailableReason: string }> = [];

    for (const item of offerCartItems) {
        const offer = offersMap.get(item.offerId!);
        const isOfferActive = !!offer && offer.status === "active" && new Date(offer.endDate) >= nowForOffers && new Date(offer.startDate) <= nowForOffers;

        if (!isOfferActive) {
            unavailableCartItemsData.push({
                ...item,
                name: offer?.name || item.name || "Offer Bundle",
                unavailableReason: !offer ? "Offer not found" : "Offer has expired or is inactive",
            });
        } else {
            const unitPrice = parseFloat(offer.price);
            const totalPrice = unitPrice * item.quantity;
            formattedOfferAvailableItems.push({
                cartId: item.cartId,
                foodId: item.foodId,
                offerId: item.offerId,
                isOffer: true,
                name: offer.name,
                nameAr: offer.name,
                nameFr: offer.name,
                description: null,
                descriptionAr: null,
                descriptionFr: null,
                discountType: null,
                discountValue: null,
                image: offer.image || item.image,
                restaurantId: item.restaurantId,
                restaurantName: item.restaurantName,
                quantity: item.quantity,
                price: offer.price,
                unitPrice,
                originalUnitPrice: unitPrice,
                totalPrice,
                originalTotalPrice: totalPrice,
                discountAmountPerUnit: 0,
                totalDiscountAmount: 0,
                appliedDiscountDetails: null,
                bundleFoods: offerFoodsGroupMap.get(offer.id) || [],
                variations: [],
                addons: [],
                note: item.note || null,
                isAvailable: true,
                sold_by: "unit",
                allowCustomWeight: true,
                locked: Boolean(item.weightRequestId),
                requiresWeighing: false,
                addedBy: item.addedBy || "customer",
                priceChanged: false,
                resolvedBranchId: targetBranchId || item.storedBranchId || null,
                serviceModule: (serviceModule || item.storedServiceModule) || null,
            });
        }
    }

    // ─── Availability checks for Regular Food Items ────────────────────
    const allFoodIds = normalItems.map(i => i.foodId).filter((id): id is string => id !== null && id !== undefined);
    const unavailableMap = allFoodIds.length > 0
        ? await getUnavailableBranchesForFoods(allFoodIds)
        : new Map<string, BranchInfo[]>();

    const inactiveSubcategoryIds = new Set<string>();
    if (targetBranchId) {
        const inactiveRows = await db
            .select({ subcategoryId: branchSubcategories.subcategoryId })
            .from(branchSubcategories)
            .where(and(
                eq(branchSubcategories.branchId, targetBranchId),
                eq(branchSubcategories.status, "inactive")
            ));
        for (const row of inactiveRows) {
            inactiveSubcategoryIds.add(row.subcategoryId);
        }
    }

    // Weighted items whose weight requests are closed at the branch: ordered directly, no weighing
    const autoAcceptedCartIds = new Set(
        (await findAutoAcceptedRows(
            normalItems.map((i) => ({ ...i, branchId: i.storedBranchId, serviceModule: i.storedServiceModule })),
            targetBranchId,
            serviceModule
        )).map((i) => i.cartId)
    );

    let availableCartItems: typeof items = [];

    for (const item of normalItems) {
        // no foodId = the food was deleted after it was added to the cart
        const isGeneralUnavailable = !item.foodId || Boolean(item.isOutOfStock) || item.status === "inactive";
        const unavailableBranches = item.foodId ? (unavailableMap.get(item.foodId) || []) : [];
        const isBranchUnavailable = Boolean(targetBranchId && unavailableBranches.some(b => b.id === targetBranchId));
        const isSubcategoryInactive = Boolean(
            targetBranchId &&
            item.subcategoryId &&
            inactiveSubcategoryIds.has(item.subcategoryId)
        );

        if (isGeneralUnavailable || isBranchUnavailable || isSubcategoryInactive) {
            const reason = isGeneralUnavailable
                ? "Out of stock or inactive"
                : isSubcategoryInactive
                    ? "This item's category is not available at the selected branch"
                    : "Not available at the selected branch";
            unavailableCartItemsData.push({ ...item, unavailableReason: reason });
        } else {
            availableCartItems.push(item);
        }
    }

    // ─── Optimization: Fetch Variations, Options & Addons in Batch ──────
    const allVariationIds = new Set<string>();
    const allOptionIds = new Set<string>();
    const allAddonIds = new Set<string>(); // ✅ FIX: batch-validate addons too

    const parsedItemsData = availableCartItems.map(item => {
        const { variations: parsedVariations } = parseCartSnapshot(item.variations);
        const parsedAddons = Array.isArray(deepParseJSON(item.addons)) ? deepParseJSON(item.addons) : [];

        parsedVariations.forEach((v: any) => {
            if (v.variationId) allVariationIds.add(v.variationId);
            if (v.optionId) allOptionIds.add(v.optionId);
        });
        parsedAddons.forEach((a: any) => {
            const addonId = a.addonId || a.id;
            if (addonId) allAddonIds.add(addonId);
        });

        return { item, parsedVariations, parsedAddons };
    });

    const variationsMap = new Map();
    if (allVariationIds.size > 0) {
        const varList = await db.select().from(foodVariations).where(inArray(foodVariations.id, Array.from(allVariationIds)));
        varList.forEach(v => variationsMap.set(v.id, v));
    }

    const availableFoodIds = availableCartItems.map(i => i.foodId).filter((id): id is string => Boolean(id));
    const requiredVariationsByFoodId = new Map<string, Array<{ id: string }>>();
    if (availableFoodIds.length > 0) {
        const reqVars = await db
            .select({ id: foodVariations.id, foodId: foodVariations.foodId })
            .from(foodVariations)
            .where(and(
                inArray(foodVariations.foodId, availableFoodIds),
                eq(foodVariations.isRequired, true),
                eq(foodVariations.status, true)
            ));
        for (const rv of reqVars) {
            const list = requiredVariationsByFoodId.get(rv.foodId) ?? [];
            list.push({ id: rv.id });
            requiredVariationsByFoodId.set(rv.foodId, list);
        }
    }

    const optionsMap = new Map();
    if (allOptionIds.size > 0) {
        const optList = await db.select().from(variationOptions).where(inArray(variationOptions.id, Array.from(allOptionIds)));
        optList.forEach(o => optionsMap.set(o.id, o));
    }

    // ✅ FIX: live addon lookup, same rigor as variations
    const addonsDbMap = new Map();
    if (allAddonIds.size > 0) {
        const addonList = await db.select().from(addons).where(inArray(addons.id, Array.from(allAddonIds)));
        addonList.forEach(a => addonsDbMap.set(a.id, a));
    }

    const optionAddonsByFood = await loadFoodOptionAddons(db, availableFoodIds);

    // ─── Calculate Live Prices with Branch & Channel Strategies ──────
    const itemsPrepped = await Promise.all(parsedItemsData.map(async (data) => {
        const { item, parsedVariations, parsedAddons } = data;
        const originalBasePrice = parseFloat(item.price as string || "0");
        const dbUnitPrice = parseFloat(item.unitPrice as string || "0");
        const fallbackVarPrice = Math.max(0, dbUnitPrice - originalBasePrice);

        // Weighted rows store the base price PER WEIGHT UNIT in unit_price (not base+variants+addons).
        const isWeightedRow = isWeighedRow(item, item.sold_by);
        // Rows locked to a weight request are priced from their snapshot, exactly like checkout.
        const snapshot = item.weightRequestId && isWeightBoundRow(item, item.sold_by)
            ? snapshotPricing(item, isWeightedRow)
            : null;
        // Live addon prices (same source as checkout), falling back to the stored snapshot.
        const optionAddons = resolveOptionAddons({
            config: item.foodId && !snapshot ? optionAddonsByFood.get(item.foodId) : undefined,
            selectedOptionIds: extractOptionIds(parsedVariations),
            addonIds: getAddonIds(parsedAddons),
        });
        const liveAddonPrice = (a: any) => {
            const addonId = a.addonId || a.id;
            const dbAddon = addonsDbMap.get(addonId);
            return Number(optionAddons.prices.get(addonId) ?? dbAddon?.price ?? a.price ?? 0);
        };
        let liveVariantMap = new Map<string, { price: number; priceMode?: string }>();

        // Resolve branch to use for pricing:
        // 1. targetBranchId (from query branchId or addressId)
        // 2. storedBranchId (from when item was added to cart)
        // 3. If restaurant has only 1 active branch, use it
        let effectiveBranchId = targetBranchId || item.storedBranchId || undefined;
        if (!effectiveBranchId && activeRestaurantBranches.length === 1) {
            effectiveBranchId = activeRestaurantBranches[0].id;
        }

        const effectiveServiceModule = (serviceModule || item.storedServiceModule) as ServiceModule | undefined;

        let liveUnitPrice: number | null = null;
        let resolvedBasePrice = originalBasePrice;
        let resolvedVarPrice = fallbackVarPrice;
        let priceChanged = false;
        let channelAvailable = true;
        const branchPrices: Array<{ branchId: string; branchName: string; branchNameAr: string; unitPrice: number }> = [];

        if (item.foodId) {
            const optionIds = extractOptionIds(parsedVariations);
            const addonTotal = parsedAddons.reduce((s: number, a: any) => s + liveAddonPrice(a), 0);

            // Determine pricing branch: effective branch, or first branch if multiple exist, or null (for general/channel overrides)
            const pricingBranch = effectiveBranchId || (activeRestaurantBranches.length > 0 ? activeRestaurantBranches[0].id : null);

            try {
                const livePrice = await calculateCalculatedPrice(
                    item.foodId,
                    optionIds,
                    pricingBranch,
                    effectiveServiceModule
                );

                resolvedBasePrice = livePrice.basePrice;
                resolvedVarPrice = livePrice.variants.reduce((s, v) => s + Number(v.price || 0), 0) + addonTotal;
                liveVariantMap = new Map(livePrice.variants.map(v => [v.variantOptionId, { price: v.price, priceMode: v.priceMode }]));
                const computedLivePrice = livePrice.totalUnitPrice + addonTotal;

                liveUnitPrice = computedLivePrice;
                channelAvailable = livePrice.isAvailable;
                // Weighted rows: compare the per-weight-unit base price only.
                priceChanged = hasUnitPriceChanged({
                    isWeighted: isWeightedRow,
                    liveBasePrice: livePrice.basePrice,
                    liveTotalUnitPrice: computedLivePrice,
                    storedUnitPrice: dbUnitPrice,
                });
            } catch {
                liveUnitPrice = null;
                channelAvailable = false;
            }

            // Cross-Branch Price Comparison (when multiple branches exist; not for snapshot-priced rows)
            if (!snapshot && activeRestaurantBranches.length > 1) {
                const branchPriceResults = await Promise.allSettled(
                    activeRestaurantBranches.map(async (b) => {
                        const bPrice = await calculateCalculatedPrice(
                            item.foodId!,
                            optionIds,
                            b.id,
                            effectiveServiceModule
                        );
                        return { branch: b, bPrice };
                    })
                );

                for (const result of branchPriceResults) {
                    if (result.status === "fulfilled") {
                        const { branch: b, bPrice } = result.value;
                        const bComputedUnitPrice = isWeightedRow ? bPrice.basePrice : bPrice.totalUnitPrice + addonTotal;

                        if (Math.abs(bComputedUnitPrice - dbUnitPrice) > 0.001) {
                            priceChanged = true;
                            branchPrices.push({
                                branchId: b.id,
                                branchName: b.name,
                                branchNameAr: b.nameAr || b.name,
                                unitPrice: bComputedUnitPrice
                            });
                        }
                    }
                }
            }
        }

        // Snapshot rows (locked to a weight request) are charged at their snapshot price at checkout.
        if (snapshot) {
            resolvedBasePrice = snapshot.basePrice;
            resolvedVarPrice = snapshot.varSum + snapshot.addonSum;
            priceChanged = false;
        }

        // Option extras for weighted rows: snapshot, or the live channel-resolved option prices.
        const weightedExtras = snapshot
            ? [...snapshot.variationExtras, ...snapshot.addonExtras]
            : [
                ...parsedVariations.map((v: any) => {
                    const live = liveVariantMap.get(v.optionId);
                    return {
                        price: live?.price ?? Number(v.price ?? v.additionalPrice ?? 0),
                        priceMode: (live?.priceMode ?? v.priceMode ?? "fixed") as string,
                    };
                }),
                ...parsedAddons.map((a: any) => ({ price: liveAddonPrice(a), priceMode: "fixed" })),
            ];
        const optionDisplayPrice = (v: any, fallback: any) =>
            snapshot ? (v.price ?? v.additionalPrice ?? fallback) : (liveVariantMap.get(v.optionId)?.price ?? fallback);

        const currentBasePrice = resolvedBasePrice;
        const varPrice = resolvedVarPrice;

        return {
            ...data,
            optionAddons,
            isWeightedRow,
            weightedExtras,
            optionDisplayPrice,
            liveAddonPrice: (a: any) => (snapshot ? Number(a.price ?? 0) : liveAddonPrice(a)),
            originalBasePrice,
            varPrice,
            currentBasePrice,
            liveUnitPrice,
            priceChanged,
            channelAvailable,
            branchPrices,
            effectiveBranchId,
            effectiveServiceModule
        };
    }));

    // ─── Discount Calculations ───────────────────────────────────────
    const resolvedCartItems = await formatProductsWithDiscounts(
        itemsPrepped.map(data => ({
            ...data.item,
            id: data.item.foodId ?? undefined,
            price: data.currentBasePrice,
            discountId: data.item.discountId,
            discountType: data.item.discountType,
            discountValue: data.item.discountValue,
        })),
        restaurantId!,
    );
    const resolvedByCartId = new Map(resolvedCartItems.map((item, index) => [itemsPrepped[index].item.cartId, item]));

    let finalSubtotal = 0;
    let totalOriginalSubtotal = 0;
    let totalDiscountAmount = 0;

    const formattedAvailableItems = itemsPrepped.map(data => {
        const {
            item, varPrice, currentBasePrice,
            priceChanged, channelAvailable, branchPrices, effectiveBranchId, effectiveServiceModule,
            parsedVariations, parsedAddons, isWeightedRow, weightedExtras, optionDisplayPrice, liveAddonPrice,
            optionAddons
        } = data;

        // ✅ FIX: don't silently drop a variation whose option/variation row was
        // deleted after being added to the cart. Fall back to the snapshot taken
        // at add-time (so the name is still shown), flag it `isAvailable:false`,
        // and note that it makes the whole item unavailable below.
        let hasUnresolvedVariation = false;
        const variationDetails = parsedVariations.map((v: any) => {
            const variation = variationsMap.get(v.variationId);
            const option = optionsMap.get(v.optionId);

            if (!variation || !option) {
                hasUnresolvedVariation = true;
                return {
                    variationId: v.variationId ?? null,
                    variationName: v.variationName ?? null,
                    variationNameAr: v.variationNameAr ?? null,
                    optionId: v.optionId ?? null,
                    optionName: v.optionName ?? null,
                    optionNameAr: v.optionNameAr ?? null,
                    additionalPrice: v.additionalPrice ?? "0.00",
                    priceMode: v.priceMode || "fixed",
                    isWeightGroup: Boolean(v.isWeightGroup),
                    isAvailable: false,
                };
            }

            return {
                variationId: variation.id,
                variationName: variation.name,
                variationNameAr: variation.nameAr,
                optionId: option.id,
                optionName: option.optionName,
                optionNameAr: option.optionNameAr,
                additionalPrice: Number(optionDisplayPrice(v, option.additionalPrice) ?? 0).toFixed(2),
                priceMode: v.priceMode || (option as any).priceMode || "fixed",
                isWeightGroup: Boolean(variation.isWeightGroup ?? v.isWeightGroup),
                isAvailable: option.status !== false && variation.status !== false,
            };
        });
        if (variationDetails.some(v => v.isAvailable === false)) hasUnresolvedVariation = true;

        // ✅ FIX: validate addons live instead of trusting the stored snapshot blindly.
        let hasUnresolvedAddon = false;
        const addonDetails = parsedAddons.map((a: any) => {
            const addonId = a.addonId || a.id;
            const dbAddon = addonId ? addonsDbMap.get(addonId) : null;

            if (!dbAddon || dbAddon.status === "inactive") {
                hasUnresolvedAddon = true;
                return {
                    addonId: addonId ?? null,
                    name: a.name ?? null,
                    nameAr: a.nameAr ?? null,
                    price: a.price ?? "0.00",
                    isAvailable: false,
                };
            }

            return {
                addonId: dbAddon.id,
                name: dbAddon.name,
                nameAr: dbAddon.nameAr,
                price: liveAddonPrice(a).toFixed(2),
                isAvailable: !optionAddons.invalidAddonIds.has(dbAddon.id),
            };
        });

        const requiredVarsForFood = item.foodId ? (requiredVariationsByFoodId.get(item.foodId) ?? []) : [];
        const selectedVarIds = new Set(parsedVariations.map((v: any) => v.variationId).filter(Boolean));
        const hasMissingRequiredVariation = !item.weightRequestId && requiredVarsForFood.some(rv => !selectedVarIds.has(rv.id));

        const itemIsAvailable = channelAvailable && !hasUnresolvedVariation && !hasUnresolvedAddon && !hasMissingRequiredVariation && !optionAddons.error;

        // Apply Priority Discount on current base price
        const resolvedPrice = resolvedByCartId.get(item.cartId);
        const discountedBasePrice = resolvedPrice?.finalPrice ?? currentBasePrice;
        const appliedDiscount = resolvedPrice?.appliedDiscountId
            ? { id: resolvedPrice.appliedDiscountId }
            : null;

        const originalUnitPrice = currentBasePrice + varPrice;
        const finalUnitPrice = discountedBasePrice + varPrice;

        // The shared line-price formula (also used by both weight-request detail screens).
        const linePrice = priceCartLine({
            isWeighted: isWeightedRow,
            effectiveWeight: item.finalWeight ? Number(item.finalWeight) : Number(item.weight || 0),
            quantity: item.quantity,
            basePrice: currentBasePrice,
            discountedBasePrice,
            extras: weightedExtras,
            unitExtras: varPrice,
        });
        const unitDiscountAmount = linePrice.discountPerUnit;
        const itemTotalDiscount = linePrice.discountTotal;
        const itemOriginalTotalPrice = linePrice.originalTotal;
        const finalTotalPrice = linePrice.finalTotal;

        // Rows the restaurant marked unavailable are not ordered, so they don't count in the totals.
        if (!item.isUnavailable) {
            finalSubtotal += finalTotalPrice;
            totalOriginalSubtotal += itemOriginalTotalPrice;
            totalDiscountAmount += itemTotalDiscount;
        }

        return {
            cartId: item.cartId,
            foodId: item.foodId,
            name: item.name,
            nameAr: item.nameAr,
            nameFr: item.nameFr,
            description: item.description,
            descriptionAr: item.descriptionAr,
            descriptionFr: item.descriptionFr,
            discountType: item.discountType,
            discountValue: item.discountValue,
            image: item.image,
            restaurantId: item.restaurantId,
            restaurantName: item.restaurantName,
            quantity: item.quantity,
            price: originalUnitPrice.toString(),
            unitPrice: finalUnitPrice,
            originalUnitPrice,
            totalPrice: finalTotalPrice,
            originalTotalPrice: itemOriginalTotalPrice,
            discountAmountPerUnit: unitDiscountAmount,
            totalDiscountAmount: itemTotalDiscount,
            appliedDiscountDetails: appliedDiscount || null,
            variations: variationDetails,
            addons: addonDetails,
            note: item.note || null,
            isAvailable: itemIsAvailable && !item.isUnavailable,
            sold_by: item.sold_by || "unit",
            allowCustomWeight: Boolean(item.allow_custom_weight ?? true),
            weight: item.weight ? item.weight.toString() : null,
            finalWeight: item.finalWeight ? item.finalWeight.toString() : null,
            weightUnit: item.weightUnit || item.foodWeightUnit || null,
            isUnavailable: Boolean(item.isUnavailable),
            weightRequestId: item.weightRequestId || null,
            locked: Boolean(item.weightRequestId),
            requiresWeighing: isWeightedRow && !autoAcceptedCartIds.has(item.cartId),
            autoAcceptWeight: autoAcceptedCartIds.has(item.cartId),
            addedBy: item.addedBy || "customer",
            addedByAdminId: item.addedByAdminId || null,
            priceChanged,
            branchPrices: branchPrices.length > 0 ? branchPrices : undefined,
            resolvedBranchId: effectiveBranchId || null,
            serviceModule: effectiveServiceModule || null,
        };
    });

    const formattedUnavailableItems = unavailableCartItemsData.map(item => {
        const { variations: parsedVariations } = parseCartSnapshot(item.variations);
        const parsedAddonsParsed = Array.isArray(deepParseJSON(item.addons)) ? deepParseJSON(item.addons) : [];
        return {
            cartId: item.cartId,
            foodId: item.foodId,
            offerId: item.offerId || null,
            isOffer: Boolean(item.offerId),
            name: item.name,
            nameAr: item.nameAr,
            image: item.image,
            quantity: item.quantity,
            variations: parsedVariations,
            addons: parsedAddonsParsed,
            isAvailable: false,
            reason: item.unavailableReason,
        };
    });

    // ─── Add Offer Totals to Final Subtotals ───────────────────────────
    for (const offerItem of formattedOfferAvailableItems) {
        finalSubtotal += offerItem.totalPrice;
        totalOriginalSubtotal += offerItem.originalTotalPrice;
    }
    const allAvailableCartItems = [...formattedAvailableItems, ...formattedOfferAvailableItems];

    // ─── Free Delivery Offer Check ────────────────────────────────────
    const now = new Date();
    const [freeDeliveryOffer] = await db
        .select()
        .from(freeDeliveryOffers)
        .where(and(eq(freeDeliveryOffers.restaurantId, restaurantId!), eq(freeDeliveryOffers.status, "active")))
        .limit(1);

    let freeDeliveryInfo: { isEligible: boolean; minOrderAmount: number; remainingAmount: number } | null = null;
    if (freeDeliveryOffer) {
        const startOk = !freeDeliveryOffer.startDate || new Date(freeDeliveryOffer.startDate) <= now;
        const endOk = !freeDeliveryOffer.endDate || new Date(freeDeliveryOffer.endDate) >= now;

        // Check Branch Eligibility:
        // An empty branchIds array means the offer applies to ALL branches.
        // If branchIds has items, the resolved cart branch must be in the list.
        let offerBranchIds: string[] = [];
        const rawBranchIds = freeDeliveryOffer.branchIds;
        if (Array.isArray(rawBranchIds)) {
            offerBranchIds = rawBranchIds.map(String).filter(Boolean);
        } else if (typeof rawBranchIds === "string") {
            try {
                const parsed = JSON.parse(rawBranchIds);
                if (Array.isArray(parsed)) offerBranchIds = parsed.map(String).filter(Boolean);
            } catch {
                offerBranchIds = [];
            }
        }

        let branchOk = true;
        if (offerBranchIds.length > 0) {
            let effectiveCartBranchId = targetBranchId;
            if (!effectiveCartBranchId) {
                const itemWithBranch = items.find((i) => i.storedBranchId);
                if (itemWithBranch?.storedBranchId) {
                    effectiveCartBranchId = itemWithBranch.storedBranchId;
                } else if (activeRestaurantBranches.length === 1) {
                    effectiveCartBranchId = activeRestaurantBranches[0].id;
                }
            }
            branchOk = Boolean(effectiveCartBranchId && offerBranchIds.includes(effectiveCartBranchId));
        }

        if (startOk && endOk && branchOk) {
            let userLimitOk = true;
            if (userId && freeDeliveryOffer.maxOrdersPerUser && freeDeliveryOffer.maxOrdersPerUser > 0) {
                const [userOrdersRow] = await db
                    .select({ cnt: sql<number>`count(*)` })
                    .from(orders)
                    .where(
                        and(
                            eq(orders.userId, userId),
                            eq(orders.restaurantId, restaurantId!),
                            sql`${orders.status} NOT IN ('cancelled', 'failed')`
                        )
                    );
                const userOrderCount = Number(userOrdersRow?.cnt ?? 0);
                if (userOrderCount >= freeDeliveryOffer.maxOrdersPerUser) {
                    userLimitOk = false;
                }
            }

            if (userLimitOk) {
                const minAmount = parseFloat(freeDeliveryOffer.minOrderAmount as string || "0");
                const isEligible = finalSubtotal >= minAmount;
                freeDeliveryInfo = {
                    isEligible,
                    minOrderAmount: minAmount,
                    remainingAmount: isEligible ? 0 : parseFloat((minAmount - finalSubtotal).toFixed(2)),
                };
            }
        }
    }

    // ─── First-order discount preview (registered users only) ────────────
    const isGuestUser = Boolean(req.user?.isGuest);
    let firstOrderDiscount: any = null;
    if (!isGuestUser && restaurantId) {
        const fodResult = await resolveFirstOrderDiscount(userId, restaurantId, finalSubtotal, orderSource);
        if (fodResult) {
            firstOrderDiscount = {
                discountId: fodResult.discount.id,
                name: fodResult.discount.name,
                nameAr: fodResult.discount.nameAr,
                nameFr: fodResult.discount.nameFr,
                discountType: fodResult.discount.discountType,
                discountValue: parseFloat(fodResult.discount.discountValue as string),
                discountAmount: fodResult.discountAmount,
                maxDiscountAmount: fodResult.discount.maxDiscountAmount
                    ? parseFloat(fodResult.discount.maxDiscountAmount as string)
                    : null,
                firstOrderCount: fodResult.discount.firstOrderCount,
                summary: {
                    subtotal: parseFloat(finalSubtotal.toFixed(2)),
                    discountAmount: fodResult.discountAmount,
                    finalSubtotal: parseFloat(Math.max(0, finalSubtotal - fodResult.discountAmount).toFixed(2)),
                },
            };
            // Reflect first-order discount in the main totals
            totalDiscountAmount = parseFloat((totalDiscountAmount + fodResult.discountAmount).toFixed(2));
            finalSubtotal = parseFloat(Math.max(0, finalSubtotal - fodResult.discountAmount).toFixed(2));
        }
    }

    // ─── Taxes preview (ACTIVE taxes only) ───────────────────────────────
    // exclude → added to the total, include → already inside the prices (display only)
    const taxPreview = restaurantId
        ? await resolveOrderTaxes({
            restaurantId,
            branchId: targetBranchId || null,
            orderSource: orderSource || null,
            items: allAvailableCartItems
                .filter((i: any) => i.isAvailable !== false)
                .map((i: any) => ({ foodId: i.foodId, totalPrice: i.totalPrice })),
        })
        : { taxAmount: 0, includedTaxAmount: 0, taxes: [] };

    let activeWeightRequest: any = null;
    if (restaurantId) {
        const [activeReq] = await db
            .select({
                id: weightRequests.id,
                status: weightRequests.status,
                expiresAt: weightRequests.expiresAt,
                weighedAt: weightRequests.weighedAt,
            })
            .from(weightRequests)
            .where(
                and(
                    eq(weightRequests.userId, userId),
                    eq(weightRequests.restaurantId, restaurantId),
                    inArray(weightRequests.status, [...ACTIVE_WEIGHT_REQUEST_STATUSES, ...FROZEN_CART_STATUSES] as any)
                )
            )
            .limit(1);
        if (activeReq) {
            activeWeightRequest = activeReq;
        }
    }

    const gateRows = items.map((i) => ({
        ...i, id: i.cartId, foodSoldBy: i.sold_by, autoAccepted: autoAcceptedCartIds.has(i.cartId),
    }));
    const requiresWeighing = gateRows.some((i) => !i.autoAccepted && isWeighedRow(i, i.sold_by));
    const hasWeightBoundRows = gateRows.some((i) => isWeightBoundRow(i, i.sold_by));
    const isWeightExpired = activeWeightRequest ? new Date(activeWeightRequest.expiresAt) <= new Date() : false;
    const isEstimatedTotal = requiresWeighing && activeWeightRequest?.status !== "awaiting_customer_approval";
    // Normal rule: nothing unavailable among the rows that will actually be ordered.
    const normalRowsOk = !formattedUnavailableItems.length &&
        !allAvailableCartItems.some((i: any) => !i.isAvailable && !i.isUnavailable);
    // Weighted carts: same gate as checkout (approved request, not expired, every weighted /
    // restaurant-added row tagged with that request).
    const canCheckout = hasWeightBoundRows
        ? normalRowsOk && canCheckoutWeightedCart(
            gateRows,
            activeWeightRequest
        )
        : (!formattedUnavailableItems.length && !allAvailableCartItems.some((i) => !i.isAvailable));

    const weightRequestResponse = activeWeightRequest
        ? {
            id: activeWeightRequest.id,
            status: activeWeightRequest.status,
            expiresAt: activeWeightRequest.expiresAt,
            weighedAt: activeWeightRequest.weighedAt,
            isExpired: isWeightExpired,
        }
        : null;

    return SuccessResponse(res, {
        message: "Cart fetched successfully",
        data: {
            items: allAvailableCartItems,
            unavailableItems: formattedUnavailableItems,
            hasUnavailableItems: formattedUnavailableItems.length > 0 || allAvailableCartItems.some(i => !i.isAvailable),
            hasPriceChanges: allAvailableCartItems.some(i => i.priceChanged),
            requiresWeighing,
            canCheckout,
            isEstimatedTotal,
            weightRequest: weightRequestResponse,
            totalSummary: {
                originalSubtotal: totalOriginalSubtotal,
                totalDiscount: totalDiscountAmount,
                subtotal: finalSubtotal,
                isEstimated: isEstimatedTotal,
                freeDelivery: freeDeliveryInfo,
                firstOrderDiscount,
                taxAmount: taxPreview.taxAmount,
                includedTaxAmount: taxPreview.includedTaxAmount,
                taxes: taxPreview.taxes,
                totalWithTax: parseFloat((finalSubtotal + taxPreview.taxAmount).toFixed(2)),
            },
            activeWeightRequest,
        },
    });
};

/* =========================================
   3. UPDATE CART ITEM
========================================= */
export const updateCartItem = async (req: Request | any, res: Response) => {
    const userId = req.user?.id;
    const isGuestUser = Boolean(req.user?.isGuest);

    await validateUserPhone(userId, isGuestUser, req.body);

    const { cartItemId } = req.params;
    const { quantity, weight, variations, addons: requestAddons, note, branchId, addressId, serviceModule } = req.body;

    const [cartItem] = await db
        .select()
        .from(cartItems)
        .where(and(eq(cartItems.id, cartItemId), eq(cartItems.userId, userId)))
        .limit(1);

    if (!cartItem) throw new BadRequest("Cart item not found");

    // 🛡️ Weight-request cart rules (locked rows, weighted rows during an active request, frozen cart)
    const [rowFood] = await db.select({ sold_by: food.sold_by }).from(food).where(eq(food.id, cartItem.foodId)).limit(1);
    assertCartWriteAllowed({
        kind: "update",
        activeRequest: await findActiveWeightRequest(userId, cartItem.restaurantId),
        targetIsWeightBound: !cartItem.offerId &&
            isWeightBoundRow({
                ...cartItem,
                autoAccepted: await isAutoAccepted(
                    cartItem,
                    // branchId | addressId (delivery zone) | lat+lng → nearest, otherwise the row's own branch
                    (branchId || addressId) ? (await resolveCartBranch(req, cartItem.restaurantId, userId)).branchId : cartItem.branchId,
                    serviceModule || cartItem.serviceModule
                ),
            }, rowFood?.sold_by),
        rowWeightRequestId: cartItem.weightRequestId,
    });
    if (cartItem.addedBy === "restaurant") {
        throw new BadRequest("Items added by the restaurant cannot be edited.");
    }

    // 🛡️ Block check
    await validateUserNotBlocked(userId, cartItem.restaurantId);

    if (quantity !== undefined && quantity !== null) {
        const parsedQty = Number(quantity);
        if (!Number.isInteger(parsedQty) || parsedQty < 1) {
            throw new BadRequest("Quantity must be at least 1");
        }
    }

    // ─── If cart item is an offer ────────────────────────────────────
    if (cartItem.offerId) {
        const [offer] = await db.select().from(offers).where(eq(offers.id, cartItem.offerId)).limit(1);
        if (!offer) throw new BadRequest("Offer not found");
        if (offer.status !== "active") throw new BadRequest("Offer is no longer active");
        // Branch modules: branch (sent or stored) must offer the module (sent or stored)
        await assertBranchOffersModule(
            branchId || cartItem.branchId,
            serviceModule || cartItem.serviceModule,
            cartItem.restaurantId
        );
        const newQty = quantity != null ? Number(quantity) : cartItem.quantity;
        const unitPrice = parseFloat(offer.price);
        const priceCents = Math.round(unitPrice * 100);
        const totalPriceStr = ((priceCents * newQty) / 100).toFixed(2);
        await db.update(cartItems)
            .set({
                quantity: newQty,
                unitPrice: unitPrice.toFixed(2),
                totalPrice: totalPriceStr,
                ...(note !== undefined ? { note: note || null } : {}),
                ...(branchId ? { branchId } : {}),
                ...(serviceModule ? { serviceModule } : {}),
            })
            .where(eq(cartItems.id, cartItemId));
        return SuccessResponse(res, {
            message: "Cart item updated successfully",
            data: {
                cartItemId,
                quantity: newQty,
                unitPrice,
                totalPrice: parseFloat(totalPriceStr),
            },
        });
    }

    const [itemFood] = await db.select().from(food).where(and(eq(food.id, cartItem.foodId), activeFoodCondition)).limit(1);
    if (!itemFood) throw new BadRequest("Food item not found");

    if (itemFood.isOutOfStock || itemFood.status === "inactive") {
        throw new BadRequest("This item is currently out of stock.");
    }

    const isWeightedFood = itemFood.sold_by === "weight";
    let newWeight: number | null = null;
    let newQty: number = 1;

    const numericWeight = (weight !== undefined && weight !== null && weight !== "") ? Number(weight) : null;
    if (!isWeightedFood && numericWeight !== null && Number.isFinite(numericWeight) && numericWeight > 0) {
        throw new BadRequest("Weight cannot be specified for unit-sold products");
    }

    // ─── Resolve branch ──────────────────────────────────────────────
    let resolvedBranchId: string | null = branchId || cartItem.branchId || null;
    if (!resolvedBranchId) {
        // addressId (old behavior) or lat+lng / aggregator address → nearest branch
        resolvedBranchId = (await resolveCartBranch(req, itemFood.restaurantid, userId)).branchId;
    }

    // Branch modules: branch (branchId / stored / from addressId) must offer the module (sent or stored)
    await assertBranchOffersModule(resolvedBranchId, serviceModule || cartItem.serviceModule, itemFood.restaurantid);

    // ─── Validate subcategory-branch availability ─────────────────────
    if (resolvedBranchId && itemFood.subcategoryid) {
        const [inactiveSubcat] = await db
            .select({ subcategoryId: branchSubcategories.subcategoryId })
            .from(branchSubcategories)
            .where(and(
                eq(branchSubcategories.branchId, resolvedBranchId),
                eq(branchSubcategories.subcategoryId, itemFood.subcategoryid),
                eq(branchSubcategories.status, "inactive")
            ))
            .limit(1);
        if (inactiveSubcat) {
            throw new BadRequest("This item's category is not available at the selected branch or at your location.");
        }
    }

    await validateFoodAvailabilityForCart(cartItem.foodId, resolvedBranchId || undefined, undefined, itemFood.restaurantid);

    // ─── Resolve variations ──────────────────────────────────────────
    let rawInputVariations: any;
    if (variations !== undefined) {
        rawInputVariations = variations ?? [];
    } else {
        const { variations: existingVars } = parseCartSnapshot(cartItem.variations);
        rawInputVariations = existingVars;
    }

    const dbVariations = await db.select().from(foodVariations).where(eq(foodVariations.foodId, itemFood.id));
    const dbVariationIds = dbVariations.map(v => v.id);
    const dbOptions = dbVariationIds.length > 0
        ? await db
            .select()
            .from(variationOptions)
            .where(inArray(variationOptions.variationId, dbVariationIds))
        : [];

    const normalizedInputVariations = expandAndNormalizeVariationInputs(rawInputVariations);
    const { normalizedSelections: safeVariations, selectedWeightOptions } = validateFoodVariationsSelection({
        dbVariations,
        dbOptions,
        selectedVariations: normalizedInputVariations,
    });

    // ⚖️ Weight groups / allow_custom_weight (same rule as addToCart).
    const hasWeightOption = selectedWeightOptions.some(o => o.isWeightGroup);
    if (isWeightedFood) {
        const hasExplicitWeight = weight !== undefined && weight !== null && weight !== "" && Number(weight) > 0;
        // If a weight option is selected and no explicit weight was provided in this update request,
        // use null so validateWeightInput derives it directly from the selected option instead of
        // keeping an outdated cartItem.weight from a previous option.
        const inputWeight = hasExplicitWeight ? weight : (hasWeightOption ? null : cartItem.weight);
        newWeight = validateWeightInput(itemFood, inputWeight, selectedWeightOptions);
        if (hasWeightOption) {
            newQty = quantity != null ? Math.max(1, Number(quantity)) : cartItem.quantity;
        } else {
            newQty = 1;
        }
    } else {
        newQty = quantity != null ? Number(quantity) : cartItem.quantity;
    }

    // ─── Resolve addons ──────────────────────────────────────────────
    let safeAddons: any[] = [];
    if (requestAddons !== undefined) {
        safeAddons = Array.isArray(requestAddons) ? requestAddons : [];
    } else {
        const existingAddons = deepParseJSON(cartItem.addons);
        safeAddons = Array.isArray(existingAddons) ? existingAddons : [];
    }

    // Addons linked to the selected options: availability, required ones and their price
    const optionAddons = resolveOptionAddons({
        config: (await loadFoodOptionAddons(db, [itemFood.id])).get(itemFood.id),
        selectedOptionIds: safeVariations.map((v) => v.optionId),
        addonIds: getAddonIds(safeAddons),
    });
    if (optionAddons.error) throw new BadRequest(optionAddons.error);

    let addonSnapshot: { addonId: string; name: string; nameAr: string; price: string }[] = [];
    if (safeAddons.length > 0) {
        const normalizedAddons = safeAddons.map((a: any) => {
            const addonId = a?.addonId || a?.id;
            if (!addonId || typeof addonId !== "string") {
                throw new BadRequest("Each addon must have a valid addonId");
            }
            return { ...a, addonId };
        });
        const allowedAddonIds: string[] = Array.isArray(itemFood.addonsId) ? itemFood.addonsId : [];
        if (allowedAddonIds.length > 0) {
            for (const a of normalizedAddons) {
                if (!allowedAddonIds.includes(a.addonId) && !optionAddons.prices.has(a.addonId)) throw new BadRequest(`Addon ${a.addonId} is not available for this food item`);
            }
        }
        const requestedAddonIds = [...new Set(normalizedAddons.map((a: any) => a.addonId))];
        const dbAddons = await db.select().from(addons).where(inArray(addons.id, requestedAddonIds));
        for (const a of normalizedAddons) {
            const dbAddon = dbAddons.find(d => d.id === a.addonId);
            if (!dbAddon) throw new BadRequest(`Addon not found: ${a.addonId}`);
            if (dbAddon.restaurantid !== itemFood.restaurantid) {
                throw new BadRequest(`Addon ${a.addonId} does not belong to this restaurant`);
            }
            if (dbAddon.status === "inactive") throw new BadRequest(`Addon "${dbAddon.name}" is currently unavailable`);
            addonSnapshot.push({
                addonId: dbAddon.id,
                name: dbAddon.name,
                nameAr: dbAddon.nameAr,
                price: optionAddons.prices.get(dbAddon.id)?.toFixed(2) ?? dbAddon.price,
            });
        }
    } else if (requestAddons === undefined) {
        const existingAddonSnapshot = deepParseJSON(cartItem.addons);
        const addonsList = Array.isArray(existingAddonSnapshot) ? existingAddonSnapshot : [];
        addonSnapshot = addonsList.map((a: any) => ({ addonId: a.addonId, name: a.name, nameAr: a.nameAr, price: a.price }));
    }

    // ─── Calculate unit price via pricing engine ─────────────────────
    const optionIds = safeVariations.map((v: any) => v.optionId).filter(Boolean);
    const resolvedServiceModule = (serviceModule || cartItem.serviceModule) as ServiceModule | undefined;
    
    // let unitPrice: number;
    // if (resolvedBranchId && resolvedServiceModule) {
    const priceResult = await calculateCalculatedPrice(
        cartItem.foodId,
        optionIds,
        resolvedBranchId || null,
        resolvedServiceModule || undefined
    );
    if (!priceResult.isAvailable) {
        throw new BadRequest("This item or one of its options is currently unavailable on this channel.");
    }
    const addonTotal = addonSnapshot.reduce((sum, a) => sum + Number(a.price || 0), 0);
    const unitPrice = priceResult.totalUnitPrice + addonTotal;
// }else {
//         let totalExtra = 0;
//         for (const selected of safeVariations) {
//             const [opt] = await db.select({ additionalPrice: variationOptions.additionalPrice }).from(variationOptions).where(eq(variationOptions.id, selected.optionId)).limit(1);
//             totalExtra += Number(opt?.additionalPrice || 0);
//         }
//         const addonTotal = addonSnapshot.reduce((sum, a) => sum + Number(a.price || 0), 0);
//         unitPrice = Number(itemFood.price) + totalExtra + addonTotal;
//     }
    // ─── Build full variation snapshot with names from DB ───────────
    let variationSnapshotList: any[] = safeVariations;
    if (variations !== undefined && safeVariations.length > 0) {
        const allOptionIds = safeVariations.map((v: any) => v.optionId).filter(Boolean);
        const dbOptionsWithParent = allOptionIds.length > 0
            ? await db
                .select({
                    optionId: variationOptions.id,
                    optionName: variationOptions.optionName,
                    optionNameAr: variationOptions.optionNameAr,
                    optionNameFr: variationOptions.optionNameFr,
                    additionalPrice: variationOptions.additionalPrice,
                    priceMode: variationOptions.priceMode,
                    variationId: foodVariations.id,
                    variationName: foodVariations.name,
                    variationNameAr: foodVariations.nameAr,
                    variationNameFr: foodVariations.nameFr,
                    isWeightGroup: foodVariations.isWeightGroup,
                })
                .from(variationOptions)
                .leftJoin(foodVariations, eq(variationOptions.variationId, foodVariations.id))
                .where(inArray(variationOptions.id, allOptionIds))
            : [];

        const optionDetailsMap = new Map(dbOptionsWithParent.map(o => [o.optionId, o]));

        variationSnapshotList = safeVariations.map((v: any) => {
            const details = optionDetailsMap.get(v.optionId);
            return {
                variationId: details?.variationId ?? v.variationId ?? null,
                variationName: details?.variationName ?? v.variationName ?? null,
                variationNameAr: details?.variationNameAr ?? v.variationNameAr ?? null,
                variationNameFr: details?.variationNameFr ?? v.variationNameFr ?? null,
                optionId: details?.optionId ?? v.optionId ?? null,
                optionName: details?.optionName ?? v.optionName ?? null,
                optionNameAr: details?.optionNameAr ?? v.optionNameAr ?? null,
                optionNameFr: details?.optionNameFr ?? v.optionNameFr ?? null,
                additionalPrice: Number(details?.additionalPrice ?? v.additionalPrice ?? v.price ?? 0).toFixed(2),
                price: Number(details?.additionalPrice ?? v.additionalPrice ?? v.price ?? 0).toFixed(2),
                priceMode: (details?.priceMode ?? v.priceMode ?? "fixed") as "fixed" | "per_weight",
                isWeightGroup: Boolean(details?.isWeightGroup ?? v.isWeightGroup),
            };
        });
    } else if (variations === undefined) {
        const { variations: existingVars } = parseCartSnapshot(cartItem.variations);
        variationSnapshotList = existingVars;
    }

    // Refresh option prices with the channel/branch-resolved prices (same source as checkout).
    const resolvedOptionMap = new Map(priceResult.variants.map(r => [r.variantOptionId, r]));
    variationSnapshotList = variationSnapshotList.map((v: any) => {
        const resolved = resolvedOptionMap.get(v.optionId);
        if (!resolved) return v;
        const p = Number(resolved.price).toFixed(2);
        return { ...v, price: p, additionalPrice: p, priceMode: resolved.priceMode ?? v.priceMode ?? "fixed" };
    });

    for (const v of variationSnapshotList) {
        if (!isWeightedFood && v.priceMode === "per_weight") {
            throw new BadRequest("per_weight price_mode is only allowed on weight-based products");
        }
    }

    const unitPriceNumber = unitPrice;
    const unitPriceStr = isWeightedFood ? priceResult.basePrice.toFixed(2) : unitPriceNumber.toFixed(2);
    const weightedOptionExtras = [
        ...variationSnapshotList.map(v => ({ price: v.price || v.additionalPrice, priceMode: v.priceMode })),
        ...addonSnapshot.map(a => ({ price: a.price, priceMode: "fixed" })),
    ];
    let totalPriceStr: string;

    if (isWeightedFood) {
        totalPriceStr = computeWeightedLineTotal(newWeight!, unitPriceStr, weightedOptionExtras, newQty);
    } else {
        const priceCents = Math.round(unitPriceNumber * 100);
        totalPriceStr = ((priceCents * newQty) / 100).toFixed(2);
    }

    await db.update(cartItems)
        .set({
            quantity: newQty,
            weight: isWeightedFood ? newWeight!.toFixed(3) : null,
            weightUnit: isWeightedFood ? itemFood.weight_unit : null,
            unitPrice: unitPriceStr,
            totalPrice: totalPriceStr,
            variations: JSON.stringify({ variations: variationSnapshotList }),
            addons: JSON.stringify(addonSnapshot),
            ...(resolvedBranchId ? { branchId: resolvedBranchId } : {}),
            ...(resolvedServiceModule ? { serviceModule: resolvedServiceModule } : {}),
            ...(note !== undefined ? { note: note || null } : {}),
        })
        .where(and(eq(cartItems.id, cartItemId), eq(cartItems.userId, userId)));

    // ─── First-order discount preview (registered users only) ────────
    const isGuestUserUpdate = Boolean(req.user?.isGuest);
    let firstOrderDiscountUpdate: any = null;
    if (!isGuestUserUpdate && cartItem.restaurantId) {
        // Recompute cart subtotal across all items for this restaurant
        const orderSource = (req.body?.orderSource || req.query?.orderSource) as string | undefined;
        const cartSubtotalForFod = await sumStoredCartSubtotal(userId, cartItem.restaurantId);
        const fodResult = await resolveFirstOrderDiscount(userId, cartItem.restaurantId, cartSubtotalForFod, orderSource);
        if (fodResult) {
            firstOrderDiscountUpdate = {
                discountId: fodResult.discount.id,
                name: fodResult.discount.name,
                nameAr: fodResult.discount.nameAr,
                nameFr: fodResult.discount.nameFr,
                discountType: fodResult.discount.discountType,
                discountValue: parseFloat(fodResult.discount.discountValue as string),
                discountAmount: fodResult.discountAmount,
                maxDiscountAmount: fodResult.discount.maxDiscountAmount
                    ? parseFloat(fodResult.discount.maxDiscountAmount as string)
                    : null,
                firstOrderCount: fodResult.discount.firstOrderCount,
            };
        }
    }

    return SuccessResponse(res, {
        message: "Cart updated successfully",
        data: {
            unitPrice,
            totalPrice: parseFloat(totalPriceStr),
            resolvedBranchId,
            serviceModule: resolvedServiceModule,
            firstOrderDiscount: firstOrderDiscountUpdate,
        },
    });
};

/* =========================================
   4. REMOVE ITEM
========================================= */
export const removeCartItem = async (req: Request | any, res: Response) => {
    const userId = req.user?.id;
    const { cartItemId } = req.params;

    const [item] = await db
        .select({
            id: cartItems.id,
            restaurantId: cartItems.restaurantId,
            weightRequestId: cartItems.weightRequestId,
            weight: cartItems.weight,
            addedBy: cartItems.addedBy,
            offerId: cartItems.offerId,
            foodId: cartItems.foodId,
            branchId: cartItems.branchId,
            serviceModule: cartItems.serviceModule,
            soldBy: food.sold_by,
        })
        .from(cartItems)
        .leftJoin(food, eq(cartItems.foodId, food.id))
        .where(and(eq(cartItems.id, cartItemId), eq(cartItems.userId, userId)))
        .limit(1);

    if (!item) {
        throw new NotFound("Cart item not found");
    }

    // 🛡️ Weight-request cart rules (locked rows, weighted rows during an active request, frozen cart)
    assertCartWriteAllowed({
        kind: "remove",
        activeRequest: await findActiveWeightRequest(userId, item.restaurantId),
        targetIsWeightBound: !item.offerId && isWeightBoundRow({ ...item, autoAccepted: await isAutoAccepted(item) }, item.soldBy),
        rowWeightRequestId: item.weightRequestId,
    });

    await db.delete(cartItems)
        .where(and(eq(cartItems.id, cartItemId), eq(cartItems.userId, userId)));

    return SuccessResponse(res, {
        message: "The item has been removed from the cart",
    });
};

/* =========================================
   5. CLEAR CART
========================================= */
export const clearCart = async (req: Request | any, res: Response) => {
    const userId = req.user?.id;

    const cartRows = await db
        .select({ restaurantId: cartItems.restaurantId, weightRequestId: cartItems.weightRequestId })
        .from(cartItems)
        .where(eq(cartItems.userId, userId));

    // 🛡️ Rejected while locked rows exist or a weight request is active / frozen.
    // (A cart only ever holds one restaurant, so the first row's restaurant is enough.)
    assertCartWriteAllowed({
        kind: "clear",
        activeRequest: cartRows.length ? await findActiveWeightRequest(userId, cartRows[0].restaurantId) : null,
        targetIsWeightBound: false,
        lockedRowRequestId: cartRows.find(r => r.weightRequestId)?.weightRequestId ?? null,
    });

    await db.delete(cartItems)
        .where(eq(cartItems.userId, userId));

    return SuccessResponse(res, {
        message: "The cart has been cleared successfully",
    });
};

/* =========================================
   6. VALIDATE CART PRICING
   POST /api/cart/validate-pricing
========================================= */
export const validateCartPricing = async (req: Request | any, res: Response) => {
    const userId = req.user?.id;
    const {
        restaurantId,
        serviceModule,
        branchId,
        addressId,
    } = req.body;

    if (!userId) throw new BadRequest("User authentication required.");
    if (!restaurantId) throw new BadRequest("restaurantId is required.");
    if (!serviceModule || !["takeaway", "dine_in", "delivery"].includes(serviceModule)) {
        throw new BadRequest("serviceModule must be one of: takeaway, dine_in, delivery.");
    }
    if (!branchId && !addressId) {
        throw new BadRequest("Either branchId or addressId is required.");
    }
    if (serviceModule === "delivery" && !branchId && !addressId) {
        throw new BadRequest("addressId or branchId is required for delivery orders.");
    }

    const userCartItems = await db
        .select()
        .from(cartItems)
        .where(
            and(
                eq(cartItems.userId, userId),
                eq(cartItems.restaurantId, restaurantId)
            )
        );

    if (userCartItems.length === 0) {
        throw new BadRequest("Cart is empty for this restaurant.");
    }

    let resolvedBranchId: string;

    if (branchId) {
        const [br] = await db
            .select({ id: branches.id })
            .from(branches)
            .where(and(eq(branches.id, branchId), eq(branches.restaurantId, restaurantId), eq(branches.status, "active")))
            .limit(1);
        if (!br) throw new BadRequest("Provided branchId is invalid or inactive.");
        resolvedBranchId = br.id;
    } else {
        resolvedBranchId = await resolveBranchIdFromAddress(addressId, restaurantId);
    }

    // Branch modules: the branch must offer the chosen serviceModule (delivery / takeaway / dine_in)
    await assertBranchOffersModule(resolvedBranchId, serviceModule, restaurantId);

    let oldSubtotal = 0;
    let newSubtotal = 0;
    let isPriceChanged = false;
    let hasUnavailableItems = false;

    const itemResults: any[] = [];
    const autoAcceptedIds = new Set((await findAutoAcceptedRows(userCartItems, resolvedBranchId, serviceModule)).map((i) => i.id));
    const optionAddonsByFood = await loadFoodOptionAddons(db, userCartItems.map((item) => item.foodId));

    for (const item of userCartItems) {
        if (item.offerId) {
            const [offer] = await db.select().from(offers).where(eq(offers.id, item.offerId)).limit(1);
            const now = new Date();
            const isAvailable = !!offer && offer.status === "active" && new Date(offer.startDate) <= now && new Date(offer.endDate) >= now;
            const currentOfferPrice = offer ? parseFloat(offer.price) : Number(item.unitPrice || 0);
            const storedUnitPrice = Number(item.unitPrice || 0);
            const priceChanged = Math.abs(currentOfferPrice - storedUnitPrice) > 0.001;
            if (priceChanged) isPriceChanged = true;
            if (!isAvailable) hasUnavailableItems = true;

            const oldTotal = storedUnitPrice * item.quantity;
            const newTotal = currentOfferPrice * item.quantity;
            oldSubtotal += oldTotal;
            newSubtotal += newTotal;

            itemResults.push({
                cartItemId: item.id,
                foodId: item.foodId,
                offerId: item.offerId,
                quantity: item.quantity,
                isAvailable,
                priceChanged,
                oldUnitPrice: storedUnitPrice,
                newUnitPrice: currentOfferPrice,
                totalItemPrice: newTotal,
            });
            continue;
        }

        const foodId = item.foodId;
        const quantity = item.quantity;
        const storedUnitPrice = Number(item.unitPrice || 0);

        const { variations: parsedVariations } = parseCartSnapshot(item.variations);
        const parsedAddons = Array.isArray(deepParseJSON(item.addons)) ? deepParseJSON(item.addons) : [];

        const optionIds = extractOptionIds(parsedVariations);
        const optionAddons = resolveOptionAddons({
            config: item.weightRequestId && isWeightBoundRow(item) ? undefined : optionAddonsByFood.get(foodId),
            selectedOptionIds: optionIds,
            addonIds: getAddonIds(parsedAddons),
        });
        const addonPrice = (a: any) => Number(optionAddons.prices.get(a.addonId || a.id) ?? a.price ?? 0);
        const addonTotal = parsedAddons.reduce((s: number, a: any) => s + addonPrice(a), 0);

        const priceResult = await calculateCalculatedPrice(
            foodId,
            optionIds,
            resolvedBranchId,
            serviceModule as ServiceModule
        );

        // Weighted rows: unit_price is the base price per weight unit, and the line total
        // depends on the weight (+ fixed / per_weight extras).
        const isWeightedRow = item.weight != null;
        const newCalculatedUnitPrice = isWeightedRow ? priceResult.basePrice : priceResult.totalUnitPrice + addonTotal;
        const basePriceChanged = Math.abs(newCalculatedUnitPrice - storedUnitPrice) > 0.001;
        const itemIsAvailable = priceResult.isAvailable && !optionAddons.error;

        if (basePriceChanged) isPriceChanged = true;
        if (!itemIsAvailable) hasUnavailableItems = true;

        let oldTotal = storedUnitPrice * quantity;
        let newTotal = newCalculatedUnitPrice * quantity;
        if (isWeightedRow) {
            const w = item.finalWeight ?? item.weight!;
            const extras = [
                ...parsedVariations.map((v: any) => {
                    const r = priceResult.variants.find(x => x.variantOptionId === v.optionId);
                    return { price: r?.price ?? Number(v.price ?? v.additionalPrice ?? 0), priceMode: r?.priceMode ?? v.priceMode ?? "fixed" };
                }),
                ...parsedAddons.map((a: any) => ({ price: addonPrice(a), priceMode: "fixed" })),
            ];
            oldTotal = parseFloat(item.totalPrice as string || "0");
            newTotal = weightedLineTotal(w, newCalculatedUnitPrice, extras, [], quantity);
        }
        if (item.isUnavailable) {
            oldTotal = 0;
            newTotal = 0;
        }

        oldSubtotal += oldTotal;
        newSubtotal += newTotal;

        itemResults.push({
            cartItemId: item.id,
            foodId,
            quantity,
            isAvailable: itemIsAvailable,
            autoAcceptWeight: autoAcceptedIds.has(item.id),
            priceChanged: basePriceChanged,
            oldUnitPrice: storedUnitPrice,
            newUnitPrice: newCalculatedUnitPrice,
            totalItemPrice: newTotal,
        });
    }

    return res.status(200).json({
        success: true,
        message: "Cart pricing and availability validated successfully",
        data: {
            resolvedBranchId,
            isPriceChanged,
            hasUnavailableItems,
            summary: {
                oldSubtotal: parseFloat(oldSubtotal.toFixed(2)),
                newSubtotal: parseFloat(newSubtotal.toFixed(2)),
                currency: "EGP",
            },
            items: itemResults,
        },
    });
};



