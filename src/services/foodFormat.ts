import { db } from "../models/connection";
import {
    foodVariations,
    variationOptions,
    addons,
    adonescategory,
    branchSubcategories,
    branches,
    foodPricingOverrides,
    variantPricingOverrides
} from "../models/schema";
import { eq, and, inArray, or, isNull } from "drizzle-orm";

import { formatProductsWithDiscounts } from "./discount.service";
import { getUnavailableBranchesForFoods, isFoodUnavailableForBranch, type BranchInfo } from "../helpers/food.helper";
import { effectiveLinkPrice, loadOptionAddonLinks } from "../helpers/optionAddons.helper";
import { getFoodWeightClosures, getSubcategoryWeightClosures } from "../helpers/weightRequestClosure.helper";
import { isClosedForBranch, mergeUnavailableBranches } from "../helpers/weightRequestClosure.rules";
import { pickBestOverride, parsePrice, cascadeOverrideCondition, type ServiceModule } from "../helpers/pricing.overrides";



export const formatFoodsList = async (
    rawMenu: any[],
    restaurantId: string,
    userId?: string,
    favoriteFoodIds: Set<string> = new Set(),
    targetBranchId?: string | null,
    serviceModule?: ServiceModule
) => {
    if (!rawMenu || rawMenu.length === 0) return [];

    const foodIds = rawMenu.map(r => r.foodId || r.id);

    // 1. Fetch Variations & Options
    const variationsList = foodIds.length > 0
        ? await db
            .select({
                variationId: foodVariations.id,
                foodId: foodVariations.foodId,
                variationName: foodVariations.name,
                variationNameAr: foodVariations.nameAr,
                variationNameFr: foodVariations.nameFr,
                isRequired: foodVariations.isRequired,
                selectionType: foodVariations.selectionType,
                isWeightGroup: foodVariations.isWeightGroup,
                min: foodVariations.min,
                max: foodVariations.max,
                optionId: variationOptions.id,
                optionName: variationOptions.optionName,
                optionNameAr: variationOptions.optionNameAr,
                optionNameFr: variationOptions.optionNameFr,
                additionalPrice: variationOptions.additionalPrice,
                priceMode: variationOptions.priceMode,
                weightValue: variationOptions.weightValue,
            })
            .from(foodVariations)
            .leftJoin(
                variationOptions,
                and(
                    eq(foodVariations.id, variationOptions.variationId),
                    eq(variationOptions.status, true)
                )
            )
            .where(inArray(foodVariations.foodId, foodIds))
        : [];

    // 1b. Fetch Food & Variant Pricing Overrides (Branch & Channel Pricing)
    const foodOverridesMap = new Map<string, any[]>();
    const variantOverridesMap = new Map<string, any[]>();

    if (foodIds.length > 0) {
        const foodCond = cascadeOverrideCondition(foodPricingOverrides, targetBranchId, serviceModule);
        const conditions: any[] = [
            inArray(foodPricingOverrides.foodId, foodIds),
            eq(foodPricingOverrides.status, "active"),
        ];
        if (foodCond) {
            conditions.push(foodCond);
        }

        const overrides = await db
            .select({
                foodId: foodPricingOverrides.foodId,
                branchId: foodPricingOverrides.branchId,
                serviceModule: foodPricingOverrides.serviceModule,
                price: foodPricingOverrides.price,
                status: foodPricingOverrides.status,
            })
            .from(foodPricingOverrides)
            .where(and(...conditions));

        for (const ov of overrides) {
            if (!foodOverridesMap.has(ov.foodId)) {
                foodOverridesMap.set(ov.foodId, []);
            }
            foodOverridesMap.get(ov.foodId)!.push(ov);
        }

        const allOptionIds = variationsList
            .map((v) => v.optionId)
            .filter(Boolean) as string[];

        if (allOptionIds.length > 0) {
            const varCond = cascadeOverrideCondition(variantPricingOverrides, targetBranchId, serviceModule);
            const varConditions: any[] = [
                inArray(variantPricingOverrides.variantId, allOptionIds),
                eq(variantPricingOverrides.status, "active"),
            ];
            if (varCond) {
                varConditions.push(varCond);
            }

            const varOverrides = await db
                .select({
                    variantId: variantPricingOverrides.variantId,
                    branchId: variantPricingOverrides.branchId,
                    serviceModule: variantPricingOverrides.serviceModule,
                    price: variantPricingOverrides.price,
                    status: variantPricingOverrides.status,
                })
                .from(variantPricingOverrides)
                .where(and(...varConditions));

            for (const ov of varOverrides) {
                if (!variantOverridesMap.has(ov.variantId)) {
                    variantOverridesMap.set(ov.variantId, []);
                }
                variantOverridesMap.get(ov.variantId)!.push(ov);
            }
        }
    }

    const foodVariationsMap = new Map<string, any[]>();
    for (const v of variationsList) {
        if (!v.foodId) continue;
        if (!foodVariationsMap.has(v.foodId)) foodVariationsMap.set(v.foodId, []);

        const currentVars = foodVariationsMap.get(v.foodId)!;
        let existingVar = currentVars.find(x => x.id === v.variationId);

        if (!existingVar) {
            existingVar = {
                id: v.variationId,
                name: v.variationName,
                nameAr: v.variationNameAr,
                nameFr: v.variationNameFr,
                isRequired: v.isRequired,
                selectionType: v.selectionType,
                min: v.min,
                max: v.max,
                // the weight choices of a weighted food; its options carry weight_value
                is_weight_group: Boolean(v.isWeightGroup),
                options: []
            };
            currentVars.push(existingVar);
        }

        if (v.optionId) {
            let optionPrice = Number(v.additionalPrice);
            if (variantOverridesMap.has(v.optionId)) {
                const bestVarOverride = pickBestOverride(variantOverridesMap.get(v.optionId)!);
                if (bestVarOverride) {
                    optionPrice = parsePrice(bestVarOverride.price);
                }
            }

            existingVar.options.push({
                id: v.optionId,
                name: v.optionName,
                nameAr: v.optionNameAr,
                nameFr: v.optionNameFr,
                additionalPrice: optionPrice,
                price_mode: v.priceMode || "fixed",
                // weight-group options: the weight to send as `weight` (additionalPrice is an optional extra fee)
                weight_value: v.weightValue ?? null,
                // addons offered only when this option is selected (filled below)
                addons: [],
            });
        }
    }

    // 2. Fetch Active Addons
    const rawAddons = await db
        .select({
            addonId: addons.id,
            addonName: addons.name,
            addonNameAr: addons.nameAr,
            addonNameFr: addons.nameFr,
            addonPrice: addons.price,
            addonStockType: addons.stock_type,
            addonStatus: addons.status,
            addonRestaurantId: addons.restaurantid,
            addonCreatedAt: addons.createdAt,
            addonUpdatedAt: addons.updatedAt,
            categoryId: adonescategory.id,
            categoryName: adonescategory.name,
            categoryNameAr: adonescategory.nameAr,
            categoryNameFr: adonescategory.nameFr,
        })
        .from(addons)
        .leftJoin(adonescategory, eq(addons.adonescategoryid, adonescategory.id))
        .where(
            and(
                eq(addons.restaurantid, restaurantId),
                eq(addons.status, "active")
            )
        );

    const addonsMap = new Map<string, any>();
    for (const a of rawAddons) {
        addonsMap.set(a.addonId, {
            id: a.addonId,
            name: a.addonName,
            nameAr: a.addonNameAr,
            nameFr: a.addonNameFr,
            price: Number(a.addonPrice),
            status: a.addonStatus,
            stockType: a.addonStockType,
            restaurantId: a.addonRestaurantId,
            createdAt: a.addonCreatedAt,
            updatedAt: a.addonUpdatedAt,
            category: a.categoryId ? {
                id: a.categoryId,
                name: a.categoryName,
                nameAr: a.categoryNameAr,
                nameFr: a.categoryNameFr
            } : null
        });
    }

    // 2b. Addons linked to variation options (active only, with the price for that option)
    const optionsById = new Map<string, any>();
    for (const vars of foodVariationsMap.values()) {
        for (const v of vars) for (const o of v.options) optionsById.set(o.id, o);
    }
    for (const link of await loadOptionAddonLinks(db, [...optionsById.keys()])) {
        const addon = addonsMap.get(link.addonId);
        if (!addon) continue;
        optionsById.get(link.optionId).addons.push({
            ...addon,
            price: effectiveLinkPrice(link),
            isRequired: link.isRequired,
        });
    }

    // 3. Branch Unavailability Logic
    const activeFoodIds = rawMenu.filter(f => !f.isOutOfStock).map(f => f.foodId || f.id);
    const menuUnavailableBranchesMap = activeFoodIds.length > 0
        ? await getUnavailableBranchesForFoods(activeFoodIds)
        : new Map<string, BranchInfo[]>();

    const activeSubcategoryIds = [...new Set(
        rawMenu
            .filter(f => f.subcategoryId)
            .map(f => f.subcategoryId!)
    )];

    const subcategoryUnavailableBranchesMap = new Map<string, BranchInfo[]>();
    if (activeSubcategoryIds.length > 0) {
        const inactiveSubcats = await db
            .select({
                subcategoryId: branchSubcategories.subcategoryId,
                branchId: branches.id,
                branchName: branches.name,
                branchNameAr: branches.nameAr,
                branchNameFr: branches.nameFr,
            })
            .from(branchSubcategories)
            .leftJoin(branches, eq(branchSubcategories.branchId, branches.id))
            .where(
                and(
                    inArray(branchSubcategories.subcategoryId, activeSubcategoryIds),
                    eq(branchSubcategories.status, "inactive")
                )
            );

        for (const row of inactiveSubcats) {
            if (!row.branchId) continue;
            if (!subcategoryUnavailableBranchesMap.has(row.subcategoryId)) {
                subcategoryUnavailableBranchesMap.set(row.subcategoryId, []);
            }
            subcategoryUnavailableBranchesMap.get(row.subcategoryId)!.push({
                id: row.branchId,
                name: row.branchName || "",
                nameAr: row.branchNameAr,
                nameFr: row.branchNameFr,
            });
        }
    }

    // 4. Apply Food Pricing Overrides (Branch & Channel Pricing) before calculating discounts
    // so discounts are applied to the effective price rather than the original un-overridden food price.
    const menuWithEffectivePrices = rawMenu.map((row) => {
        const foodId = row.foodId || row.id;
        let effectiveFoodPrice = Number(row.price);
        if (foodOverridesMap.has(foodId)) {
            const bestFoodOverride = pickBestOverride(foodOverridesMap.get(foodId)!);
            if (bestFoodOverride) {
                effectiveFoodPrice = parsePrice(bestFoodOverride.price);
            }
        }
        return {
            ...row,
            price: effectiveFoodPrice,
        };
    });

    // 5. Weight-request switch: closed foods stay in the menu, flagged for the app
    const [foodWeightClosures, subcategoryWeightClosures] = await Promise.all([
        getFoodWeightClosures(foodIds),
        getSubcategoryWeightClosures(rawMenu.map((f) => f.subcategoryId)),
    ]);

    const productsWithDiscounts = await formatProductsWithDiscounts(menuWithEffectivePrices, restaurantId);

    return productsWithDiscounts.map((row) => {
        const foodId = row.foodId || row.id;
        const effectiveFoodPrice = Number(row.price);

        const calculatedDiscountPrice = row.finalPrice;
        const discountNote = row.discountNote;

        // Parse Addons IDs
        let foodAddonIds: string[] = [];
        if (Array.isArray(row.addonsId)) {
            foodAddonIds = row.addonsId;
        } else if (row.addonsId) {
            const rawAddonsId = row.addonsId as any;
            if (typeof rawAddonsId === 'string') {
                try {
                    const parsed = JSON.parse(rawAddonsId);
                    foodAddonIds = Array.isArray(parsed) ? parsed : [parsed];
                } catch {
                    foodAddonIds = rawAddonsId.split(',').map((s: string) => s.trim());
                }
            }
        }

        const foodAddons = foodAddonIds
            .map(id => addonsMap.get(String(id).trim()))
            .filter(Boolean);

        // Branch Unavailability
        let unavailableBranches: BranchInfo[] | null = [];
        if (row.isOutOfStock) {
            unavailableBranches = null;
        } else {
            const foodUnavailable = menuUnavailableBranchesMap.get(foodId) || [];
            const subcatUnavailable = row.subcategoryId
                ? (subcategoryUnavailableBranchesMap.get(row.subcategoryId) || [])
                : [];

            const combinedBranches = new Map<string, BranchInfo>();
            [...foodUnavailable, ...subcatUnavailable].forEach(b => combinedBranches.set(b.id, b));
            unavailableBranches = Array.from(combinedBranches.values());
        }

        // If a specific branch was requested, skip foods that are unavailable there
        if (targetBranchId && isFoodUnavailableForBranch(unavailableBranches, targetBranchId)) {
            return null; // will be filtered out below
        }

        return {
            id: foodId,
            name: row.foodName || row.name,
            nameAr: row.foodNameAr || row.nameAr,
            nameFr: row.foodNameFr || row.nameFr,
            description: row.description,
            descriptionAr: row.descriptionAr,
            descriptionFr: row.descriptionFr,
            price: effectiveFoodPrice,
            // display flag for the app; prices are always returned
            hiddenprice: (row as any).foodHiddenprice ?? false,
            originalPrice: row.originalPrice,
            finalPrice: row.finalPrice,
            discountAmount: row.discountAmount,
            appliedDiscountId: row.appliedDiscountId,
            discountSource: row.discountSource,
            discountType: row.discountDetails?.type ?? null,
            discountValue: row.discountDetails?.value ?? null,
            discountPrice: calculatedDiscountPrice,
            discountNote,
            discountDetails: row.discountDetails,
            image: row.image,
            isOutOfStock: row.isOutOfStock,
            points: userId ? (row.points ?? 0) : null,
            isFavorite: userId ? favoriteFoodIds.has(foodId) : false,
            variations: foodVariationsMap.get(foodId) || [],
            addons: foodAddons,
            sold_by: (row as any).sold_by ?? "unit",
            weight_unit: (row as any).weight_unit ?? null,
            allow_custom_weight: (row as any).allow_custom_weight ?? false,
            // includes branches whose weight requests are closed (reason: "weight_request_closed")
            unavailableBranches: mergeUnavailableBranches(unavailableBranches, foodWeightClosures.get(foodId), serviceModule),
            // true = no weight requests at the requested branch / module (not sent: closed in every branch / for every module)
            isWeightRequestClosed: isClosedForBranch(foodWeightClosures.get(foodId), targetBranchId, serviceModule),
            category: row.categoryId ? {
                id: row.categoryId,
                name: row.categoryName,
                nameAr: row.categoryNameAr,
                nameFr: row.categoryNameFr,
            } : null,
            order_level: (row as any).foodOrderLevel ?? null,
            subcategory: row.subcategoryId ? {
                id: row.subcategoryId,
                name: row.subcategoryName,
                nameAr: row.subcategoryNameAr,
                nameFr: row.subcategoryNameFr,
                image: row.subcategoryImage || row.subcategoryimage || row.subcategory_image || null,
                order_level: row.order_level,
                hiddenprice: row.subcategoryHiddenprice ?? false,
                isWeightRequestClosed: isClosedForBranch(subcategoryWeightClosures.get(row.subcategoryId), targetBranchId, serviceModule),
                unavailableBranches: mergeUnavailableBranches(
                    subcategoryUnavailableBranchesMap.get(row.subcategoryId) ?? [],
                    subcategoryWeightClosures.get(row.subcategoryId),
                    serviceModule
                ),
            } : null,
        };
    }).filter(Boolean) as any[];
};