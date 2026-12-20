import { Request, Response } from "express";
import { db } from "../../models/connection";
import { effectiveLinkPrice, loadOptionAddonLinks } from "../../helpers/optionAddons.helper";
import { cuisines, categories, restaurants, food, favorites, foodVariations, variationOptions, addons, adonescategory, subcategories, branchSubcategories, branches, restaurantSettings } from "../../models/schema";
import { eq, and, like, or, sql, isNull, isNotNull, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, UnauthorizedError } from "../../Errors";
import { getAvailableDiscounts, applyPriorityDiscount } from "../../utils/discount";
import { getUnavailableBranchesForFoods, BranchInfo, isFoodUnavailableForBranch } from "../../helpers/food.helper";
import { formatFoodsList } from "../../services/foodFormat";
import { resolveBranchIdFromAddress, type ServiceModule } from "../../helpers/pricing.helper";
import { resolveBranchContext, readLocationParams, formatBranchContext, isAggregatorSource, resolveUserLocation } from "../../helpers/branchLocator.helper";
import { getAggregatorRestaurantsForLocation, type AggregatorOrderSource } from "./restaurantGroups";
import { restaurantBusinessPlans } from "../../models/schema";
import { ORDER_SOURCES, toPlatformType } from "../../types/orderSources";
import { activeFoodCondition } from "../../helpers/foodConditions";
import { getFoodWeightClosures } from "../../helpers/weightRequestClosure.helper";
import { closedBranchesFor, describeUnavailableBranches, isClosedForBranch } from "../../helpers/weightRequestClosure.rules";

// ==========================================
// 🔥 Helper: تجهيز favorites لو اليوزر عامل login
// ==========================================
const getUserFavoritesSets = async (userId?: string) => {
    const favoriteRestaurantIds = new Set<string>();
    const favoriteFoodIds = new Set<string>();

    if (!userId) return { favoriteRestaurantIds, favoriteFoodIds };

    const userFavorites = await db
        .select()
        .from(favorites)
        .where(eq(favorites.userId, userId));

    userFavorites.forEach(f => {
        if (f.restaurantId) favoriteRestaurantIds.add(f.restaurantId);
        if (f.foodId) favoriteFoodIds.add(f.foodId);
    });

    return { favoriteRestaurantIds, favoriteFoodIds };
};

// ==========================================
// 1. Home Screen
// ==========================================
export const getHomeScreen = async (req: Request, res: Response) => {
    const userId = req.user?.id;
    const { favoriteRestaurantIds } = await getUserFavoritesSets(userId);

    const activeCuisines = await db.select({
        id: cuisines.id,
        name: cuisines.name,
        nameAr: cuisines.nameAr,
        nameFr: cuisines.nameFr,
        image: cuisines.Image
    }).from(cuisines).where(eq(cuisines.status, "active"));

    const activeCategories = await db.select({
        id: categories.id,
        name: categories.name,
        nameAr: categories.nameAr,
        nameFr: categories.nameFr,
        image: categories.Image
    }).from(categories).where(and(eq(categories.status, "active"), eq(categories.isDeleted, false)));

    // Food aggregator: restaurants come from /restaurant-groups/by-location (location-filtered),
    // so the home screen returns no restaurant list. Other sources unchanged.
    if (isAggregatorSource(readLocationParams(req).orderSource)) {
        return SuccessResponse(res, {
            data: {
                cuisines: activeCuisines,
                categories: activeCategories,
                restaurants: [],
            },
        });
    }

    const restaurantsData = await db.select({
        id: restaurants.id,
        name: restaurants.name,
        nameAr: restaurants.nameAr,
        nameFr: restaurants.nameFr,
        cover: restaurants.cover,
        logo: restaurants.logo,
        address: restaurants.address,
        addressAr: restaurants.addressAr,
        addressFr: restaurants.addressFr,
        minDeliveryTime: restaurants.minDeliveryTime,
        callcenterphone: restaurants.callcenterphone,
        isBusy: sql<boolean>`CASE WHEN ${restaurantSettings.isBusy} = true THEN true ELSE false END`.as('isBusy'),
    })
        .from(restaurants)
        .leftJoin(restaurantSettings, eq(restaurantSettings.restaurantId, restaurants.id))
        .where(eq(restaurants.status, "active"));

    const popularRestaurants = restaurantsData.map(r => ({
        ...r,
        isFavorite: userId ? favoriteRestaurantIds.has(r.id) : false
    }));

    return SuccessResponse(res, {
        data: {
            cuisines: activeCuisines,
            categories: activeCategories,
            restaurants: popularRestaurants
        }
    });
};

/**
 * Food aggregator only: restaurants (of `restaurantIds`) the user can order from at their location
 * (lat/lng → addressId → users.lat/lng saved by /restaurant-groups/by-location), same rules as /by-location.
 * Returns null when orderSource is not food_aggregator(_web) → caller keeps its legacy behavior.
 */
const resolveAggregatorRestaurants = async (
    req: Request,
    restaurantIds: string[],
    userId?: string
): Promise<{ allowed: Map<string, any>; location: any; orderSource: string } | null> => {
    const params = readLocationParams(req);
    const orderSource = String(params.orderSource ?? "").trim().toLowerCase();
    if (!isAggregatorSource(orderSource)) return null;

    const location = await resolveUserLocation({
        addressId: params.addressId || null,
        lat: params.lat,
        lng: params.lng,
        userId,
        allowSavedLocation: true,
        orderSource,
    });
    const allowed = await getAggregatorRestaurantsForLocation(
        [...new Set(restaurantIds.filter(Boolean))],
        location,
        orderSource as AggregatorOrderSource,
        userId
    );
    return {
        allowed,
        orderSource,
        location: { lat: location.lat, lng: location.lng, addressId: location.addressId, source: location.source },
    };
};

// ==========================================
// 2. Restaurants by Cuisine
// ==========================================
export const getRestaurantsByCuisine = async (req: Request, res: Response) => {
    const { cuisineId } = req.params;
    const userId = req.user?.id;

    const { favoriteRestaurantIds } = await getUserFavoritesSets(userId);

    const data = await db.select({
        id: restaurants.id,
        name: restaurants.name,
        nameAr: restaurants.nameAr,
        nameFr: restaurants.nameFr,
        cover: restaurants.cover,
        logo: restaurants.logo,
        address: restaurants.address,
        addressAr: restaurants.addressAr,
        addressFr: restaurants.addressFr,
        minDeliveryTime: restaurants.minDeliveryTime,
        callcenterphone: restaurants.callcenterphone,
        isBusy: sql<boolean>`CASE WHEN ${restaurantSettings.isBusy} = true THEN true ELSE false END`.as('isBusy'),
    })
        .from(restaurants)
        .leftJoin(restaurantSettings, eq(restaurantSettings.restaurantId, restaurants.id))
        .where(and(
            eq(restaurants.status, "active"),
            sql`JSON_CONTAINS(${restaurants.cuisineId}, ${JSON.stringify(cuisineId)})`
        ));

    // Food aggregator: only restaurants delivering to the user's location (+ nearestBranch). Others unchanged.
    const aggregator = await resolveAggregatorRestaurants(req, data.map((r) => r.id), userId);
    if (aggregator) {
        const result = data
            .filter((r) => aggregator.allowed.has(r.id))
            .map((r) => {
                const card = aggregator.allowed.get(r.id);
                return {
                    ...r,
                    isFavorite: userId ? favoriteRestaurantIds.has(r.id) : false,
                    isOpenNow: card.isOpenNow,
                    canDeliveryNow: card.canDeliveryNow,
                    nearestBranch: card.nearestBranch,
                };
            })
            .sort((a, b) => {
                if (a.canDeliveryNow !== b.canDeliveryNow) return a.canDeliveryNow ? -1 : 1;
                return (a.nearestBranch?.distanceKm ?? Infinity) - (b.nearestBranch?.distanceKm ?? Infinity);
            });
        return SuccessResponse(res, { data: result });
    }

    const result = data.map(r => ({
        ...r,
        isFavorite: userId ? favoriteRestaurantIds.has(r.id) : false
    }));

    return SuccessResponse(res, { data: result });
};

// ==========================================
// 3. Foods by Category
// ==========================================
export const getFoodsByCategory = async (req: Request, res: Response) => {
    const { categoryId } = req.params;
    const userId = req.user?.id;

    const { favoriteFoodIds } = await getUserFavoritesSets(userId);

    const data = await db.select({
        foodId: food.id,
        foodName: food.name,
        foodNameAr: food.nameAr,
        foodNameFr: food.nameFr,
        foodHiddenprice: food.hiddenprice,
        foodImage: food.image,
        description: food.description,
        descriptionAr: food.descriptionAr,
        descriptionFr: food.descriptionFr,
        price: food.price,
        discountId: food.discountId,
        discountType: food.discount_type,
        discountValue: food.discount_value,
        isOutOfStock: food.isOutOfStock,
        points: food.points,
        addonsId: food.addonsId,
        sold_by: food.sold_by,
        weight_unit: food.weight_unit,
        allow_custom_weight: food.allow_custom_weight,
        foodOrderLevel: food.order_level,

        categoryId: categories.id,
        categoryName: categories.name,
        categoryNameAr: categories.nameAr,
        categoryNameFr: categories.nameFr,

        subcategoryId: subcategories.id,
        subcategoryName: subcategories.name,
        subcategoryNameAr: subcategories.nameAr,
        subcategoryNameFr: subcategories.nameFr,
        subcategoryImage: subcategories.image,
        subcategoryHiddenprice: subcategories.hiddenprice,
        order_level: subcategories.order_Level,

        restaurantId: restaurants.id,
        restaurantName: restaurants.name,
        restaurantNameAr: restaurants.nameAr,
        restaurantNameFr: restaurants.nameFr,
        restaurantLogo: restaurants.logo,
        callcenterphone: restaurants.callcenterphone,
    })
        .from(food)
        .leftJoin(restaurants, eq(food.restaurantid, restaurants.id))
        .leftJoin(categories, eq(food.categoryid, categories.id))
        .leftJoin(subcategories, eq(food.subcategoryid, subcategories.id))
        .where(and(
            eq(food.categoryid, categoryId),
            eq(food.status, "active"),
            eq(restaurants.status, "active"),
            activeFoodCondition
        ));

    if (data.length === 0) {
        return SuccessResponse(res, { data: [] });
    }

    const foodsByRestaurant = new Map<string, any[]>();
    const restaurantMetaMap = new Map<string, any>();

    for (const row of data) {
        if (!row.restaurantId) continue;
        if (!foodsByRestaurant.has(row.restaurantId)) {
            foodsByRestaurant.set(row.restaurantId, []);
        }
        foodsByRestaurant.get(row.restaurantId)!.push(row);
        restaurantMetaMap.set(row.foodId, {
            restaurantId: row.restaurantId,
            restaurantName: row.restaurantName,
            restaurantNameAr: row.restaurantNameAr,
            restaurantNameFr: row.restaurantNameFr,
            restaurantLogo: row.restaurantLogo,
            callcenterphone: row.callcenterphone,
        });
    }

    // Food aggregator: only foods of restaurants delivering to the user's location,
    // priced at the nearest branch (delivery). Others unchanged.
    const aggregator = await resolveAggregatorRestaurants(req, [...foodsByRestaurant.keys()], userId);

    const result: any[] = [];
    for (const [rId, rFoods] of foodsByRestaurant.entries()) {
        const card = aggregator ? aggregator.allowed.get(rId) : null;
        if (aggregator && !card) continue;

        const formatted = aggregator
            ? await formatFoodsList(rFoods, rId, userId, favoriteFoodIds, card.nearestBranch.id, "delivery")
            : await formatFoodsList(
                rFoods,
                rId,
                userId,
                favoriteFoodIds
            );
        for (const item of formatted) {
            const rest = restaurantMetaMap.get(item.id);
            result.push({
                foodId: item.id,
                foodName: item.name,
                foodNameAr: item.nameAr,
                foodNameFr: item.nameFr,
                foodImage: item.image,
                price: Number(item.price),
                hiddenprice: item.hiddenprice,
                subcategoryHiddenprice: item.subcategory?.hiddenprice ?? null,
                discountPrice: item.discountPrice,
                discountNote: item.discountNote,
                restaurantId: rest?.restaurantId,
                restaurantName: rest?.restaurantName,
                restaurantNameAr: rest?.restaurantNameAr,
                restaurantNameFr: rest?.restaurantNameFr,
                restaurantLogo: rest?.restaurantLogo,
                callcenterphone: rest?.callcenterphone,
                isOutOfStock: item.isOutOfStock,
                isFavorite: item.isFavorite,
                unavailableBranches: item.unavailableBranches,
                sold_by: item.sold_by,
                weight_unit: item.weight_unit,
                autoAcceptWeight: item.autoAcceptWeight,
                autoAcceptBranches: item.autoAcceptBranches,
                subcategory: item.subcategory,
                variations: item.variations,
                addons: item.addons,
                ...(card ? { nearestBranch: card.nearestBranch, canDeliveryNow: card.canDeliveryNow } : {}),
            });
        }
    }

    return SuccessResponse(res, { data: result });
};
// ==========================================
// 4. Restaurant Details + Menu
// ==========================================
export const getRestaurantDetails = async (req: Request, res: Response) => {
    const { restaurantId } = req.params;
    const userId = (req as any).user?.id;
    // Resolve the target branch and serviceModule for this restaurant
    // (branchId | lat+lng → nearest | addressId — see helpers/branchLocator.helper.ts)
    const branchContext = await resolveBranchContext({
        ...readLocationParams(req),
        restaurantId,
        userId,
        legacyResolveFromAddress: resolveBranchIdFromAddress,
    });
    const targetBranchId: string | null = branchContext.branchId;
    const serviceModule: ServiceModule | undefined = branchContext.serviceModule;

    // 1. Fetch User Favorites
    const { favoriteFoodIds, favoriteRestaurantIds } = await getUserFavoritesSets(userId);

    // 2. Fetch Restaurant Info
    const [restaurantInfo] = await db
        .select({
            id: restaurants.id,
            name: restaurants.name,
            nameAr: restaurants.nameAr,
            nameFr: restaurants.nameFr,
            minDeliveryTime: restaurants.minDeliveryTime,
            maxDeliveryTime: restaurants.maxDeliveryTime,
            deliveryTimeUnit: restaurants.deliveryTimeUnit,
            logo: restaurants.logo,
            cover: restaurants.cover,
            iosApp: restaurants.iosApp,
            androidApp: restaurants.androidApp,
            callcenterphone: restaurants.callcenterphone,
        })
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId));

    if (!restaurantInfo) {
        throw new Error("Restaurant not found");
    }

    const [settings] = await db
        .select({ isBusy: restaurantSettings.isBusy })
        .from(restaurantSettings)
        .where(eq(restaurantSettings.restaurantId, restaurantId))
        .limit(1);

    const isBusy = Boolean(settings?.isBusy);
    const restaurantWithFav = {
        ...restaurantInfo,
        isFavorite: userId ? favoriteRestaurantIds.has(restaurantId) : false,
        isBusy,
        busyStatus: isBusy ? "busy" : "available",
    };

    // 3. Fetch Active Foods and Categories
    const rawMenu = await db
        .select({
            foodId: food.id,
            foodName: food.name,
            foodNameAr: food.nameAr,
            foodNameFr: food.nameFr,
            foodHiddenprice: food.hiddenprice,
            description: food.description,
            descriptionAr: food.descriptionAr,
            descriptionFr: food.descriptionFr,
            price: food.price,
            discountId: food.discountId,
            discountType: food.discount_type,
            discountValue: food.discount_value,
            isOutOfStock: food.isOutOfStock,
            image: food.image,
            points: food.points,
            addonsId: food.addonsId,
            sold_by: food.sold_by,
            weight_unit: food.weight_unit,
            allow_custom_weight: food.allow_custom_weight,
            foodOrderLevel: food.order_level,

            categoryId: categories.id,
            categoryName: categories.name,
            categoryNameAr: categories.nameAr,
            categoryNameFr: categories.nameFr,

            subcategoryId: subcategories.id,
            subcategoryName: subcategories.name,
            subcategoryNameAr: subcategories.nameAr,
            subcategoryNameFr: subcategories.nameFr,
            subcategoryImage: subcategories.image,
            subcategoryHiddenprice: subcategories.hiddenprice,
            order_level: subcategories.order_Level,
        })
        .from(food)
        .leftJoin(categories, eq(food.categoryid, categories.id))
        .leftJoin(subcategories, eq(food.subcategoryid, subcategories.id))
        .where(
            and(
                eq(food.restaurantid, restaurantId),
                eq(food.status, "active"),
                activeFoodCondition,
                or(isNull(categories.id), eq(categories.status, "active")),
                or(isNull(subcategories.id), eq(subcategories.status, "active"))
            )
        );

    // 4. Fetch Restaurant General Addons
    const rawAddons = await db
        .select({
            addonId: addons.id,
            addonName: addons.name,
            addonNameAr: addons.nameAr,
            addonNameFr: addons.nameFr,
            addonPrice: addons.price,
            addonStockType: addons.stock_type,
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

    // Grouping Addons by Category
    const addonsCategoryMap = new Map<string, any>();
    for (const addon of rawAddons) {
        const catId = addon.categoryId || "uncategorized";
        if (!addonsCategoryMap.has(catId)) {
            addonsCategoryMap.set(catId, {
                id: catId === "uncategorized" ? null : catId,
                name: addon.categoryName || "Other",
                nameAr: addon.categoryNameAr || "أخرى",
                nameFr: addon.categoryNameFr || "Autre",
                addons: []
            });
        }
        addonsCategoryMap.get(catId).addons.push({
            id: addon.addonId,
            name: addon.addonName,
            nameAr: addon.addonNameAr,
            nameFr: addon.addonNameFr,
            price: Number(addon.addonPrice),
            stockType: addon.addonStockType
        });
    }

    if (rawMenu.length === 0) {
        return SuccessResponse(res, {
            data: {
                restaurant: restaurantWithFav,
                branchContext: formatBranchContext(branchContext),
                menu: [],
                addons: Array.from(addonsCategoryMap.values())
            }
        });
    }

    // 5. Format All Foods using formatFoodsList Service
    const formattedFoods = await formatFoodsList(
        rawMenu,
        restaurantId,
        userId,
        favoriteFoodIds,
        targetBranchId,  // ← filter foods unavailable at this branch
        serviceModule    // ← apply channel/branch pricing overrides (takeaway/delivery)
    );

    // 6. Group Formatted Foods by Category
    const categoriesMap = new Map<string, any>();

    for (const foodItem of formattedFoods) {
        const catId = foodItem.category?.id || "uncategorized";

        if (!categoriesMap.has(catId)) {
            categoriesMap.set(catId, {
                id: catId === "uncategorized" ? null : catId,
                name: foodItem.category?.name || "Other",
                nameAr: foodItem.category?.nameAr || "أخرى",
                nameFr: foodItem.category?.nameFr || "Autre",
                foods: []
            });
        }

        categoriesMap.get(catId).foods.push(foodItem);
    }

    return SuccessResponse(res, {
        data: {
            restaurant: restaurantWithFav,
            branchContext: formatBranchContext(branchContext),
            menu: Array.from(categoriesMap.values()),
            addons: Array.from(addonsCategoryMap.values())
        }
    });
};

// ==========================================
// 5. Toggle Favorite
// ==========================================
export const toggleFavorite = async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");

    const userId = req.user.id;
    const { restaurantId, foodId } = req.body;

    if (!restaurantId && !foodId)
        throw new BadRequest("Restaurant ID or Food ID is required");

    if (restaurantId && foodId)
        throw new BadRequest("Send only one");

    const condition = restaurantId
        ? and(eq(favorites.userId, userId), eq(favorites.restaurantId, restaurantId))
        : and(eq(favorites.userId, userId), eq(favorites.foodId, foodId));

    const [existingFav] = await db.select().from(favorites).where(condition);

    if (existingFav) {
        await db.delete(favorites).where(eq(favorites.id, existingFav.id));
        return SuccessResponse(res, { isFavorite: false });
    }

    await db.insert(favorites).values({
        userId,
        restaurantId: restaurantId || null,
        foodId: foodId || null
    });

    return SuccessResponse(res, { isFavorite: true });
};

// ==========================================
// 6. جلب قائمة المفضلة ليوزر معين (Wishlist)
// ==========================================
export const getUserFavorites = async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");
    const userId = req.user.id;
    const restaurantId = req.query.restaurantId as string | undefined;

    // Alias to get the restaurant that OWNS the favorited food
    const foodRestaurant = alias(restaurants, "foodRestaurant");

    const conditions: any[] = [eq(favorites.userId, userId)];

    if (restaurantId) {
        // Filter favorited foods belonging to the specific restaurant ID
        conditions.push(isNotNull(favorites.foodId));
        conditions.push(eq(food.restaurantid, restaurantId));
    }

    let favs = await db.select({
        favoriteId: favorites.id,
        restaurant: {
            id: restaurants.id,
            name: restaurants.name,
            nameAr: restaurants.nameAr,
            nameFr: restaurants.nameFr,
            cover: restaurants.cover,
            logo: restaurants.logo,
            address: restaurants.address,
            addressAr: restaurants.addressAr,
            addressFr: restaurants.addressFr,
        },
        food: {
            id: food.id,
            restaurantId: food.restaurantid,
            restaurantName: foodRestaurant.name,
            restaurantNameAr: foodRestaurant.nameAr,
            name: food.name,
            nameAr: food.nameAr,
            nameFr: food.nameFr,
            price: food.price,
            hiddenprice: food.hiddenprice,
            image: food.image,
            isOutOfStock: food.isOutOfStock,
            sold_by: food.sold_by,
            weight_unit: food.weight_unit,
            discountType: food.discount_type,
            discountValue: food.discount_value,
        }
    })
        .from(favorites)
        .leftJoin(restaurants, eq(favorites.restaurantId, restaurants.id))
        .leftJoin(food, and(eq(favorites.foodId, food.id), activeFoodCondition))
        .leftJoin(foodRestaurant, eq(food.restaurantid, foodRestaurant.id))
        .where(and(...conditions));

    // ── Optional orderSource filter (not sent → everything exactly as before) ──
    //   food_aggregator(_web): only restaurants the user can order from at their location
    //     (lat/lng | addressId | users.lat/lng saved by /restaurant-groups/by-location),
    //     same rules as /by-location; each item gets `nearestBranch`.
    //   any other source: only restaurants sold on that platform (business plan).
    const locationParams = readLocationParams(req);
    const rawOrderSource = locationParams.orderSource ? String(locationParams.orderSource).trim().toLowerCase() : "";
    let allowedRestaurants: Map<string, any> | null = null;
    let favoritesLocation: any = null;

    if (rawOrderSource) {
        const favRestaurantIds = [
            ...new Set(favs.map((f) => f.food?.restaurantId || f.restaurant?.id).filter(Boolean) as string[]),
        ];

        if (isAggregatorSource(rawOrderSource)) {
            const location = await resolveUserLocation({
                addressId: locationParams.addressId || null,
                lat: locationParams.lat,
                lng: locationParams.lng,
                userId,
                allowSavedLocation: true,
                orderSource: rawOrderSource,
            });
            favoritesLocation = { lat: location.lat, lng: location.lng, addressId: location.addressId, source: location.source };
            allowedRestaurants = await getAggregatorRestaurantsForLocation(
                favRestaurantIds,
                location,
                rawOrderSource as AggregatorOrderSource,
                userId
            );
        } else {
            const normalized = rawOrderSource === "mykeeto" ? "my_keeto" : rawOrderSource;
            if (!(ORDER_SOURCES as readonly string[]).includes(normalized)) {
                throw new BadRequest(`Invalid orderSource. Allowed: ${ORDER_SOURCES.join(", ")}`);
            }
            const platformType = toPlatformType(normalized);
            const plans = favRestaurantIds.length
                ? await db
                    .select({ restaurantId: restaurantBusinessPlans.restaurantId, mykeetoStatus: restaurantBusinessPlans.mykeetoStatus })
                    .from(restaurantBusinessPlans)
                    .where(and(inArray(restaurantBusinessPlans.restaurantId, favRestaurantIds), eq(restaurantBusinessPlans.platformType, platformType)))
                : [];
            const isMykeeto = platformType === "mykeeto" || platformType === "mykeeto_web";
            allowedRestaurants = new Map(
                plans
                    .filter((p) => !isMykeeto || (p.mykeetoStatus ?? "active") === "active")
                    .map((p) => [p.restaurantId, null])
            );
        }

        const allowed = allowedRestaurants;
        favs = favs.filter((f) => {
            const rId = f.food?.id ? f.food.restaurantId : f.restaurant?.id;
            return Boolean(rId && allowed.has(rId));
        });
    }

    // Get unique restaurant IDs from both restaurant favorites and favorited foods
    const uniqueRestaurants = [
        ...new Set(
            favs
                .map(f => f.food?.restaurantId || f.restaurant?.id)
                .filter(Boolean)
        )
    ];

    const discountsByRestaurant = new Map();
    for (const rId of uniqueRestaurants) {
        discountsByRestaurant.set(rId, await getAvailableDiscounts(rId as string));
    }

    // Aggregator only: nearest delivering branch per restaurant (send its id as branchId to menu / cart / checkout)
    const isAggregatorFavorites = Boolean(favoritesLocation);
    const nearestBranchOf = (rId?: string | null) =>
        isAggregatorFavorites && rId ? allowedRestaurants?.get(rId)?.nearestBranch ?? null : undefined;

    const favoriteFoods = favs.map((f) => f.food?.id).filter(Boolean) as string[];
    const [weightClosures, favoriteUnavailableBranches] = await Promise.all([
        getFoodWeightClosures(favoriteFoods),
        favoriteFoods.length ? getUnavailableBranchesForFoods(favoriteFoods) : new Map<string, BranchInfo[]>(),
    ]);

    const result: any = {
        restaurants: favs.filter(f => f.restaurant?.id != null).map(f =>
            isAggregatorFavorites
                ? {
                    ...f.restaurant,
                    nearestBranch: nearestBranchOf(f.restaurant?.id),
                    isOpenNow: allowedRestaurants?.get(f.restaurant!.id!)?.isOpenNow ?? null,
                    canDeliveryNow: allowedRestaurants?.get(f.restaurant!.id!)?.canDeliveryNow ?? null,
                }
                : f.restaurant
        ),
        foods: favs.filter(f => f.food?.id != null).map(f => {
            const foodObj = f.food as any;
            const restId = foodObj.restaurantId || f.restaurant?.id || null;
            const availableDiscounts = restId ? discountsByRestaurant.get(restId) : [];
            const discountState = { remainingMaxDiscounts: new Map<string, number>(), appliedDiscounts: new Set<string>() };

            const { price: finalDiscountPrice, discountNote } = applyPriorityDiscount(
                { id: foodObj.id, discountType: foodObj.discountType, discountValue: foodObj.discountValue },
                Number(foodObj.price),
                0,
                availableDiscounts || [],
                discountState,
                false
            );

            return {
                ...foodObj,
                discountPrice: finalDiscountPrice,
                discountNote,
                discountType: foodObj.discountType,
                discountValue: foodObj.discountValue,
                autoAcceptWeight: isClosedForBranch(weightClosures.get(foodObj.id), nearestBranchOf(restId)?.id, isAggregatorFavorites ? "delivery" : null),
                autoAcceptBranches: closedBranchesFor(weightClosures.get(foodObj.id), isAggregatorFavorites ? "delivery" : null),
                unavailableBranches: describeUnavailableBranches(
                    foodObj.isOutOfStock ? null : favoriteUnavailableBranches.get(foodObj.id) ?? []
                ),
                ...(isAggregatorFavorites ? { nearestBranch: nearestBranchOf(restId) } : {}),
            };
        })
    };

    if (isAggregatorFavorites) {
        result.orderSource = rawOrderSource;
        result.location = favoritesLocation;
    }

    return SuccessResponse(res, { data: result });
};

// ==========================================
// 7. Search Restaurant With Menu (البحث الذكي الصارم عن المطعم والمنيو)
// ==========================================
export const searchRestaurantWithMenu = async (req: Request, res: Response) => {
    const { query } = req.query;

    if (!query || typeof query !== "string") {
        throw new BadRequest("please enter your search term");
    }

    const cleanQuery = query.trim().toLowerCase();
    const normalizedQuery = cleanQuery.replace(/[-\s'&_]/g, "");
    const searchTerm = `%${cleanQuery}%`;
    const normalizedSearchTerm = `%${normalizedQuery}%`;

    const restaurantConditions = [
        and(sql`${restaurants.name} != ''`, like(restaurants.name, searchTerm)),
        and(sql`${restaurants.nameAr} != ''`, like(restaurants.nameAr, searchTerm)),
        and(sql`${restaurants.nameFr} != ''`, like(restaurants.nameFr, searchTerm)),
        sql`REPLACE(REPLACE(REPLACE(REPLACE(LOWER(${restaurants.name}), '-', ''), ' ', ''), "'", ''), '&', '') = ${normalizedQuery}`,
        sql`REPLACE(REPLACE(REPLACE(REPLACE(LOWER(${restaurants.nameFr}), '-', ''), ' ', ''), "'", ''), '&', '') = ${normalizedQuery}`,
        sql`REPLACE(REPLACE(REPLACE(REPLACE(${restaurants.nameAr}, '-', ''), ' ', ''), "'", ''), '&', '') = ${normalizedQuery}`,
        sql`REPLACE(REPLACE(REPLACE(REPLACE(LOWER(${restaurants.name}), '-', ''), ' ', ''), "'", ''), '&', '') LIKE ${normalizedSearchTerm}`
    ];

    const flatResults = await db
        .select({
            restaurant: restaurants,
            food: food,
            variation: foodVariations,
            option: variationOptions
        })
        .from(restaurants)
        .leftJoin(
            food,
            and(
                eq(restaurants.id, food.restaurantid),
                eq(food.status, "active"),
                activeFoodCondition
            )
        )
        .leftJoin(foodVariations, eq(food.id, foodVariations.foodId))
        .leftJoin(
            variationOptions,
            and(
                eq(foodVariations.id, variationOptions.variationId),
                eq(variationOptions.status, true)
            )
        )
        .where(
            and(
                eq(restaurants.status, "active"),
                or(...restaurantConditions)
            )
        );

    const restaurantsMap = new Map();

    for (const row of flatResults) {
        const r = row.restaurant;
        const f = row.food;
        const v = row.variation;
        const o = row.option;

        if (!r || !r.id) continue;

        if (!restaurantsMap.has(r.id)) {
            restaurantsMap.set(r.id, {
                ...r,
                food: new Map()
            });
        }

        const currentRestaurant = restaurantsMap.get(r.id);

        if (f && f.id) {
            if (!currentRestaurant.food.has(f.id)) {
                currentRestaurant.food.set(f.id, {
                    ...f,
                    variations: new Map()
                });
            }

            const currentFood = currentRestaurant.food.get(f.id);

            if (v && v.id) {
                if (!currentFood.variations.has(v.id)) {
                    currentFood.variations.set(v.id, {
                        ...v,
                        options: []
                    });
                }

                const currentVariation = currentFood.variations.get(v.id);

                if (o && o.id) {
                    const exists = currentVariation.options.some(
                        (opt: any) => opt.id === o.id
                    );

                    if (!exists) {
                        currentVariation.options.push({ ...o, addons: [] });
                    }
                }
            }
        }
    }

    // Addons offered only with a given option (active only, with the price for that option)
    const searchOptionsById = new Map<string, any>();
    for (const r of restaurantsMap.values()) {
        for (const f of r.food.values()) {
            for (const v of f.variations.values()) {
                for (const o of v.options) searchOptionsById.set(o.id, o);
            }
        }
    }
    for (const link of await loadOptionAddonLinks(db, [...searchOptionsById.keys()])) {
        if (link.status === "inactive") continue;
        searchOptionsById.get(link.optionId).addons.push({
            id: link.addonId,
            name: link.name,
            nameAr: link.nameAr,
            nameFr: link.nameFr,
            price: effectiveLinkPrice(link),
            isRequired: link.isRequired,
        });
    }

    const allRestaurants = Array.from(restaurantsMap.keys());
    const discountsByRestaurant = new Map();
    for (const rId of allRestaurants) {
        discountsByRestaurant.set(rId, await getAvailableDiscounts(rId));
    }

    // ==========================================
    // حساب الفروع غير المتاحة لكل وجبة في نتائج البحث
    // ==========================================
    const allSearchFoods = Array.from(restaurantsMap.values()).flatMap(
        (r: any) => Array.from(r.food.values()) as any[]
    );

    const searchActiveFoodIds = allSearchFoods
        .filter((f: any) => f.status === "active" && !f.isOutOfStock)
        .map((f: any) => f.id)
        .filter(Boolean) as string[];

    const searchUnavailableBranchesMap = searchActiveFoodIds.length > 0
        ? await getUnavailableBranchesForFoods(searchActiveFoodIds)
        : new Map<string, BranchInfo[]>();

    const searchWeightClosures = await getFoodWeightClosures(allSearchFoods.map((f: any) => f.id));

    const formattedData = Array.from(restaurantsMap.values()).map((restaurant: any) => {
        const availableDiscounts = discountsByRestaurant.get(restaurant.id) || [];

        return {
            ...restaurant,
            food: Array.from(restaurant.food.values()).map((foodItem: any) => {
                const discountState = { remainingMaxDiscounts: new Map<string, number>(), appliedDiscounts: new Set<string>() };

                const { price: finalDiscountPrice, discountNote } = applyPriorityDiscount(
                    { id: foodItem.id, discountType: foodItem.discount_type, discountValue: foodItem.discount_value },
                    Number(foodItem.price),
                    0,
                    availableDiscounts,
                    discountState,
                    false
                );

                // إذا كانت الوجبة isOutOfStock أو غير active → غير متاحة في جميع الفروع
                const isGloballyUnavailable = foodItem.status !== "active" || foodItem.isOutOfStock;
                const unavailableBranches: BranchInfo[] | null = isGloballyUnavailable
                    ? null
                    : (searchUnavailableBranchesMap.get(foodItem.id) ?? []);

                return {
                    ...foodItem,
                    discountPrice: finalDiscountPrice,
                    discountNote,
                    variations: Array.from(foodItem.variations.values()),
                    unavailableBranches: describeUnavailableBranches(unavailableBranches),
                    autoAcceptWeight: isClosedForBranch(searchWeightClosures.get(foodItem.id)),
                    autoAcceptBranches: closedBranchesFor(searchWeightClosures.get(foodItem.id)),
                };
            })
        };
    });

    return SuccessResponse(res, {
        message: "Fetched restaurant and menu data successfully",
        data: formattedData
    });
};