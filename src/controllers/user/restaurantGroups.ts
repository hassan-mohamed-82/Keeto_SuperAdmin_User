import { Request, Response } from "express";
import { db } from "../../models/connection";
import {
    restaurantGroups,
    restaurants,
    favorites,
    restaurantBusinessPlans,
    restaurantSettings,
    restaurantSchedules,
    users,
    food,
    categories,
    subcategories,
    discounts,
    discountGroups,
    offers,
    offerFoods,
} from "../../models/schema";
import { eq, and, or, inArray, isNull, isNotNull, lte, gte, sql } from "drizzle-orm";
import { activeFoodCondition } from "../../helpers/foodConditions";
import { formatFoodsList } from "../../services/foodFormat";
import { getUserFavoritesSets } from "../../services/userFavoritesFood";
import { attachDiscountDetails } from "./offers";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors/NotFound";
import { isLocationInZone } from "../../utils/geo";
import {
    resolveUserLocation,
    getSavedUserLocation,
    normalizeCoordinates,
    isAggregatorSource,
    findNearestServingBranches,
    formatServingBranch,
    AGGREGATOR_ORDER_SOURCES,
    type UserLocation,
} from "../../helpers/branchLocator.helper";
import { calculateCurrentStatus } from "./restaurantFeatures";
import { toPlatformType, toSalesChannel } from "../../types/orderSources";

// ==========================================
// Food aggregator channels
// ==========================================
export type AggregatorOrderSource = (typeof AGGREGATOR_ORDER_SOURCES)[number];

/** This flow exists ONLY for food_aggregator / food_aggregator_web — orderSource is required. */
const resolveAggregatorOrderSource = (raw: unknown): AggregatorOrderSource => {
    const value = String(raw ?? "").trim().toLowerCase();
    if (!(AGGREGATOR_ORDER_SOURCES as readonly string[]).includes(value)) {
        throw new BadRequest(`orderSource is required and must be one of: ${AGGREGATOR_ORDER_SOURCES.join(", ")}`);
    }
    return value as AggregatorOrderSource;
};

/** Remembers the last aggregator location on the user (users.lat / users.lng). Never blocks the response. */
const saveUserLocation = async (userId: string | undefined, location: UserLocation) => {
    if (!userId) return;
    try {
        await db
            .update(users)
            .set({ lat: String(location.lat), lng: String(location.lng) })
            .where(eq(users.id, userId));
    } catch (err) {
        console.error("Failed to save user location:", err);
    }
};

const readParam = (req: Request, key: string) => (req.query as any)?.[key] ?? (req.body as any)?.[key];

const restaurantSelect = {
    id: restaurants.id,
    name: restaurants.name,
    nameAr: restaurants.nameAr,
    nameFr: restaurants.nameFr,
    logo: restaurants.logo,
    cover: restaurants.cover,
    address: restaurants.address,
    addressAr: restaurants.addressAr,
    addressFr: restaurants.addressFr,
    callcenterphone: restaurants.callcenterphone,
    minDeliveryTime: restaurants.minDeliveryTime,
    maxDeliveryTime: restaurants.maxDeliveryTime,
    deliveryTimeUnit: restaurants.deliveryTimeUnit,
    status: restaurants.status,
};

/**
 * Builds the restaurant cards for a set of restaurant IDs at a given location:
 *  - restaurant must be active
 *  - restaurant must have an active business plan for the aggregator channel
 *  - restaurant must have a branch that delivers to the location (nearest one is attached)
 * Returns a Map so groups can reuse the same card.
 */
const buildRestaurantCards = async (
    restaurantIds: string[],
    location: UserLocation,
    orderSource: AggregatorOrderSource,
    userId?: string
): Promise<Map<string, any>> => {
    const cards = new Map<string, any>();
    const ids = [...new Set(restaurantIds.filter(Boolean))];
    if (ids.length === 0) return cards;

    const platformType = toPlatformType(orderSource);

    const [restaurantList, plans, settingsRows, scheduleRows, favRows, nearestMap] = await Promise.all([
        db
            .select(restaurantSelect)
            .from(restaurants)
            .where(and(inArray(restaurants.id, ids), eq(restaurants.status, "active"))),
        db
            .select({
                restaurantId: restaurantBusinessPlans.restaurantId,
                aggregatorStatus: restaurantBusinessPlans.aggregatorStatus,
                serviceFee: restaurantBusinessPlans.serviceFee,
            })
            .from(restaurantBusinessPlans)
            .where(
                and(
                    inArray(restaurantBusinessPlans.restaurantId, ids),
                    eq(restaurantBusinessPlans.platformType, platformType)
                )
            ),
        db.select().from(restaurantSettings).where(inArray(restaurantSettings.restaurantId, ids)),
        db.select().from(restaurantSchedules).where(inArray(restaurantSchedules.restaurantId, ids)),
        userId
            ? db
                .select({ restaurantId: favorites.restaurantId })
                .from(favorites)
                .where(eq(favorites.userId, userId))
            : Promise.resolve([] as { restaurantId: string | null }[]),
        findNearestServingBranches(ids, location),
    ]);

    const planMap = new Map(
        plans
            .filter((p) => (p.aggregatorStatus ?? "active") === "active")
            .map((p) => [p.restaurantId, p])
    );
    const settingsMap = new Map(settingsRows.map((s: any) => [s.restaurantId, s]));
    const schedulesMap = new Map<string, any[]>();
    for (const s of scheduleRows as any[]) {
        if (!schedulesMap.has(s.restaurantId)) schedulesMap.set(s.restaurantId, []);
        schedulesMap.get(s.restaurantId)!.push(s);
    }
    const favSet = new Set(favRows.map((f) => f.restaurantId).filter(Boolean) as string[]);

    for (const r of restaurantList) {
        const plan = planMap.get(r.id);
        if (!plan) continue; // not sold on this aggregator channel

        const match = nearestMap.get(r.id);
        if (!match) continue; // no branch delivers to this location

        const settings = settingsMap.get(r.id);
        const status = calculateCurrentStatus(settings, schedulesMap.get(r.id) || [], Boolean(settings?.isBusy));

        cards.set(r.id, {
            ...r,
            isFavorite: userId ? favSet.has(r.id) : false,
            isOpenNow: status.isOpenNow,
            canDeliveryNow: status.canDeliveryNow,
            statusReason: status.isOpenNow ? null : status.reason,
            serviceFee: parseFloat((plan.serviceFee as string) || "0"),
            isDeliverable: true,
            nearestBranch: formatServingBranch(match),
        });
    }

    return cards;
};

/**
 * Food aggregator: which of `restaurantIds` the user at `location` can order from — the exact
 * /by-location rules: inside an active restaurant group covering the user → restaurant active
 * + aggregator plan active → a branch whose restaurant delivery zone covers the user.
 * Returns restaurantId → card (with nearestBranch). Used by favorites.
 */
export const getAggregatorRestaurantsForLocation = async (
    restaurantIds: string[],
    location: UserLocation,
    orderSource: AggregatorOrderSource,
    userId?: string
): Promise<Map<string, any>> => {
    const wanted = new Set(restaurantIds.filter(Boolean));
    if (wanted.size === 0) return new Map();

    const activeGroups = await db
        .select({
            restaurants: restaurantGroups.restaurants,
            coverageType: restaurantGroups.coverageType,
            customCoordinates: restaurantGroups.customCoordinates,
            customRadiusKm: restaurantGroups.customRadiusKm,
        })
        .from(restaurantGroups)
        .where(eq(restaurantGroups.status, "active"));

    const inUserGroups = new Set<string>();
    for (const g of activeGroups) {
        const covers = isLocationInZone(location.lat, location.lng, null, {
            ...g,
            customCoordinates: normalizeCoordinates(g.customCoordinates),
        });
        if (!covers) continue;
        for (const id of parseJsonArray(g.restaurants)) if (wanted.has(id)) inUserGroups.add(id);
    }

    return buildRestaurantCards([...inUserGroups], location, orderSource, userId);
};

/** Open-for-delivery first, then nearest branch, then lowest delivery fee. */
const sortRestaurantCards = (list: any[]) =>
    list.sort((a, b) => {
        if (a.canDeliveryNow !== b.canDeliveryNow) return a.canDeliveryNow ? -1 : 1;
        const da = a.nearestBranch?.distanceKm ?? Number.POSITIVE_INFINITY;
        const dbb = b.nearestBranch?.distanceKm ?? Number.POSITIVE_INFINITY;
        if (da !== dbb) return da - dbb;
        return (a.nearestBranch?.deliveryFee ?? 0) - (b.nearestBranch?.deliveryFee ?? 0);
    });

const sortBanners = (banners: unknown) =>
    ((v) => (Array.isArray(v) ? [...v].sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0)) : []))(normalizeCoordinates(banners));

// ==========================================
// 1. Get Restaurant Groups by Location (addressId OR lat/lng)
// ==========================================
/**
 * Body / query:
 *   addressId?   saved address of the logged-in user (wins over lat/lng)
 *   lat?, lng?   raw coordinates (guests / current GPS location)
 *   orderSource  food_aggregator | food_aggregator_web (required)
 *
 * Side effect: the resolved lat/lng is saved on users.lat / users.lng for the logged-in user.
 *
 * Each restaurant in the response carries `nearestBranch` — the closest branch whose
 * delivery zone covers the user. The client must send that `nearestBranch.id` as `branchId`
 * (plus `addressId` and `orderSource`) to the cart and checkout APIs.
 */
export const getRestaurantGroupsByLocation = async (req: Request, res: Response) => {
    const userId = (req as any).user?.id as string | undefined;
    const orderSource = resolveAggregatorOrderSource(readParam(req, "orderSource"));

    const location = await resolveUserLocation({
        addressId: readParam(req, "addressId") || null,
        lat: readParam(req, "lat"),
        lng: readParam(req, "lng"),
        userId,
    });

    const locationInfo = {
        lat: location.lat,
        lng: location.lng,
        addressId: location.addressId,
        source: location.source,
    };

    // 0. Save the location on the user (logged-in / guest users only)
    await saveUserLocation(userId, location);

    // 1. Active groups whose coverage contains the user
    const activeGroups = await db
        .select({
            id: restaurantGroups.id,
            name: restaurantGroups.name,
            nameAr: restaurantGroups.nameAr,
            nameFr: restaurantGroups.nameFr,
            restaurants: restaurantGroups.restaurants,
            coverageType: restaurantGroups.coverageType,
            customCoordinates: restaurantGroups.customCoordinates,
            customRadiusKm: restaurantGroups.customRadiusKm,
            banners: restaurantGroups.banners,
            status: restaurantGroups.status,
        })
        .from(restaurantGroups)
        .where(eq(restaurantGroups.status, "active"));

    const matchedGroups = activeGroups.filter((group) =>
        isLocationInZone(location.lat, location.lng, null, { ...group, customCoordinates: normalizeCoordinates(group.customCoordinates) })
    );

    // 2. Build restaurant cards once for every restaurant in the matched groups
    const allRestaurantIds = matchedGroups.flatMap((g) => parseJsonArray(g.restaurants));
    const cards = await buildRestaurantCards(allRestaurantIds, location, orderSource, userId);

    // 3. Offers of every eligible restaurant — computed once, then split per group below
    const allEligible = sortRestaurantCards([...cards.values()]);
    const { foodOffers: allFoodOffers, bundleOffers: allBundleOffers } = await buildOffersForRestaurants(
        allEligible,
        orderSource,
        userId
    );

    // 4. Keep only restaurants that actually deliver to the user; drop empty groups
    const formattedGroups = matchedGroups
        .map((group) => {
            const restIds = parseJsonArray(group.restaurants);
            const restaurantList = sortRestaurantCards(
                [...new Set(restIds)].map((id) => cards.get(id)).filter(Boolean)
            );
            const groupRestaurantIds = new Set(restaurantList.map((r: any) => r.id));
            const foodOffers = allFoodOffers.filter((o) => groupRestaurantIds.has(o.restaurant?.id));
            const bundleOffers = allBundleOffers.filter((o) => groupRestaurantIds.has(o.restaurant?.id));

            return {
                id: group.id,
                name: group.name,
                nameAr: group.nameAr,
                nameFr: group.nameFr,
                coverageType: group.coverageType,
                banners: sortBanners(group.banners),
                restaurantsCount: restaurantList.length,
                restaurants: restaurantList,
                // Same shape as GET /restaurant-groups/:id/offers
                offers: {
                    foodOffersCount: foodOffers.length,
                    bundleOffersCount: bundleOffers.length,
                    foodOffers,
                    bundleOffers,
                },
            };
        })
        .filter((g) => g.restaurantsCount > 0);

    if (formattedGroups.length === 0) {
        return SuccessResponse(res, {
            message: "No restaurants deliver to your location yet.",
            data: {
                orderSource,
                location: locationInfo,
                requiresSelection: false,
                count: 0,
                groups: [],
            },
        });
    }

    const requiresSelection = formattedGroups.length > 1;

    return SuccessResponse(res, {
        message: requiresSelection
            ? "Your location matches multiple restaurant groups. Please select one to proceed."
            : "Restaurant group retrieved successfully.",
        data: {
            orderSource,
            location: locationInfo,
            requiresSelection,
            count: formattedGroups.length,
            groups: formattedGroups,
        },
    });
};

// ==========================================
// 2. Get Single Restaurant Group by ID (User Details View)
// ==========================================
/**
 * Query (optional): addressId | lat & lng, orderSource.
 * With a location → same filtering/nearest-branch logic as /by-location.
 * Without a location → plain list (no nearestBranch), kept for backward compatibility.
 */
export const getUserRestaurantGroupById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const userId = (req as any).user?.id as string | undefined;

    const [group] = await db
        .select({
            id: restaurantGroups.id,
            name: restaurantGroups.name,
            nameAr: restaurantGroups.nameAr,
            nameFr: restaurantGroups.nameFr,
            restaurants: restaurantGroups.restaurants,
            coverageType: restaurantGroups.coverageType,
            customCoordinates: restaurantGroups.customCoordinates,
            customRadiusKm: restaurantGroups.customRadiusKm,
            banners: restaurantGroups.banners,
            status: restaurantGroups.status,
        })
        .from(restaurantGroups)
        .where(and(eq(restaurantGroups.id, id), eq(restaurantGroups.status, "active")))
        .limit(1);

    if (!group) {
        throw new NotFound("Restaurant group not found or inactive.");
    }

    const restIds = [...new Set(parseJsonArray(group.restaurants))];
    const sentLocation = Boolean(readParam(req, "addressId") || (readParam(req, "lat") && readParam(req, "lng")));
    // Aggregator source with no location sent → users.lat / users.lng (if saved).
    const savedLocation =
        !sentLocation && isAggregatorSource(readParam(req, "orderSource"))
            ? await getSavedUserLocation(userId, readParam(req, "orderSource"))
            : null;
    const hasLocation = sentLocation || Boolean(savedLocation);

    let restaurantList: any[] = [];
    let locationInfo: any = null;
    let orderSource: AggregatorOrderSource | null = null;

    if (hasLocation) {
        orderSource = resolveAggregatorOrderSource(readParam(req, "orderSource"));
        const location =
            savedLocation ??
            (await resolveUserLocation({
                addressId: readParam(req, "addressId") || null,
                lat: readParam(req, "lat"),
                lng: readParam(req, "lng"),
                userId,
            }));
        locationInfo = { lat: location.lat, lng: location.lng, addressId: location.addressId, source: location.source };

        const cards = await buildRestaurantCards(restIds, location, orderSource, userId);
        restaurantList = sortRestaurantCards(restIds.map((rid) => cards.get(rid)).filter(Boolean));
    } else if (restIds.length > 0) {
        const favoriteRestaurantIds = new Set<string>();
        if (userId) {
            const userFavs = await db
                .select({ restaurantId: favorites.restaurantId })
                .from(favorites)
                .where(eq(favorites.userId, userId));
            userFavs.forEach((f) => {
                if (f.restaurantId) favoriteRestaurantIds.add(f.restaurantId);
            });
        }

        const rawRestaurants = await db
            .select(restaurantSelect)
            .from(restaurants)
            .where(and(inArray(restaurants.id, restIds), eq(restaurants.status, "active")));

        restaurantList = rawRestaurants.map((r) => ({
            ...r,
            isFavorite: userId ? favoriteRestaurantIds.has(r.id) : false,
        }));
    }

    return SuccessResponse(res, {
        message: "Restaurant group details fetched successfully.",
        data: {
            id: group.id,
            name: group.name,
            nameAr: group.nameAr,
            nameFr: group.nameFr,
            coverageType: group.coverageType,
            banners: sortBanners(group.banners),
            orderSource,
            location: locationInfo,
            restaurantsCount: restaurantList.length,
            restaurants: restaurantList,
        },
    });
};

// ==========================================
// 3. Get all offers of a Restaurant Group (same filters as /by-location)
// ==========================================
const parseJsonArray = (raw: unknown): string[] => {
    // MariaDB returns JSON columns as LONGTEXT strings (sometimes double-encoded) — unwrap first.
    const v = normalizeCoordinates(raw);
    if (Array.isArray(v)) return v.map(String);
    if (typeof v === "string") {
        try {
            const parsed = JSON.parse(v);
            return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch {
            return [];
        }
    }
    return [];
};

/**
 * POST|GET /restaurant-groups/:id/offers
 * Body / query: addressId | lat & lng, orderSource (food_aggregator | food_aggregator_web — required)
 *
 * Applies exactly the same filters as /by-location:
 *   group active + covers the location → restaurant active + aggregator plan active
 *   → restaurant has a branch delivering to the location (nearest branch).
 * Then returns, for those restaurants only:
 *   - foodOffers:   discounted foods (campaign / global / product discount), priced at the nearest branch
 *   - bundleOffers: active bundle offers for the aggregator channel (app / web) available at the nearest branch
 * Every item carries `restaurant.nearestBranch` → send its id as branchId to cart & checkout.
 */
export const getRestaurantGroupOffers = async (req: Request, res: Response) => {
    const { id } = req.params;
    const userId = (req as any).user?.id as string | undefined;
    const orderSource = resolveAggregatorOrderSource(readParam(req, "orderSource"));

    const location = await resolveUserLocation({
        addressId: readParam(req, "addressId") || null,
        lat: readParam(req, "lat"),
        lng: readParam(req, "lng"),
        userId,
        // nothing sent → users.lat / users.lng saved by /by-location
        allowSavedLocation: true,
        orderSource, // already validated as food_aggregator | food_aggregator_web above
    });
    const locationInfo = { lat: location.lat, lng: location.lng, addressId: location.addressId, source: location.source };

    const [group] = await db
        .select({
            id: restaurantGroups.id,
            name: restaurantGroups.name,
            nameAr: restaurantGroups.nameAr,
            nameFr: restaurantGroups.nameFr,
            restaurants: restaurantGroups.restaurants,
            coverageType: restaurantGroups.coverageType,
            customCoordinates: restaurantGroups.customCoordinates,
            customRadiusKm: restaurantGroups.customRadiusKm,
        })
        .from(restaurantGroups)
        .where(and(eq(restaurantGroups.id, id), eq(restaurantGroups.status, "active")))
        .limit(1);

    if (!group) throw new NotFound("Restaurant group not found or inactive.");

    const groupInfo = { id: group.id, name: group.name, nameAr: group.nameAr, nameFr: group.nameFr };
    const emptyResponse = (message: string) =>
        SuccessResponse(res, {
            message,
            data: {
                orderSource,
                location: locationInfo,
                group: groupInfo,
                restaurantsCount: 0,
                foodOffersCount: 0,
                bundleOffersCount: 0,
                foodOffers: [],
                bundleOffers: [],
            },
        });

    // 1. Same filters as /by-location
    if (!isLocationInZone(location.lat, location.lng, null, { ...group, customCoordinates: normalizeCoordinates(group.customCoordinates) })) {
        return emptyResponse("This restaurant group does not cover your location.");
    }

    const restIds = [...new Set(parseJsonArray(group.restaurants))];
    const cards = await buildRestaurantCards(restIds, location, orderSource, userId);
    const eligible = sortRestaurantCards(restIds.map((rid) => cards.get(rid)).filter(Boolean));

    if (eligible.length === 0) {
        return emptyResponse("No restaurants in this group deliver to your location yet.");
    }

    const { foodOffers, bundleOffers } = await buildOffersForRestaurants(eligible, orderSource, userId);

    return SuccessResponse(res, {
        message: "Restaurant group offers retrieved successfully.",
        data: {
            orderSource,
            location: locationInfo,
            group: groupInfo,
            restaurantsCount: eligible.length,
            foodOffersCount: foodOffers.length,
            bundleOffersCount: bundleOffers.length,
            foodOffers,
            bundleOffers,
        },
    });
};

/**
 * Offers of already-filtered restaurant cards (output of buildRestaurantCards → eligible only):
 *   - foodOffers:   discounted foods (campaign / global / product discount), priced at each card's nearest branch (delivery)
 *   - bundleOffers: active bundles for the aggregator channel (app / web) available at that nearest branch
 * Every item carries `restaurant` (summary + nearestBranch). Order follows the `eligible` order.
 */
const buildOffersForRestaurants = async (
    eligible: any[],
    orderSource: AggregatorOrderSource,
    userId?: string
): Promise<{ foodOffers: any[]; bundleOffers: any[] }> => {
    if (eligible.length === 0) return { foodOffers: [], bundleOffers: [] };

    const eligibleIds: string[] = eligible.map((r: any) => r.id);
    const cardById = new Map<string, any>(eligible.map((c: any) => [c.id, c]));
    const restaurantSummary = (r: any) => ({
        id: r.id,
        name: r.name,
        nameAr: r.nameAr,
        nameFr: r.nameFr,
        logo: r.logo,
        cover: r.cover,
        minDeliveryTime: r.minDeliveryTime,
        maxDeliveryTime: r.maxDeliveryTime,
        deliveryTimeUnit: r.deliveryTimeUnit,
        isOpenNow: r.isOpenNow,
        canDeliveryNow: r.canDeliveryNow,
        nearestBranch: r.nearestBranch,
    });

    const now = new Date();

    // 2. Food offers (campaign / global / direct product discounts)
    const offerRows = await db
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
            foodDiscountType: food.discount_type,
            foodDiscountValue: food.discount_value,
            image: food.image,
            points: food.points,
            isOutOfStock: food.isOutOfStock,
            addonsId: food.addonsId,
            foodOrderLevel: food.order_level,
            restaurantId: food.restaurantid,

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
        .leftJoin(discountGroups, eq(food.discountId, discountGroups.id))
        .leftJoin(discounts, eq(discountGroups.discountId, discounts.id))
        .leftJoin(categories, eq(food.categoryid, categories.id))
        .leftJoin(subcategories, eq(food.subcategoryid, subcategories.id))
        .where(
            and(
                inArray(food.restaurantid, eligibleIds),
                eq(food.status, "active"),
                activeFoodCondition,
                or(isNull(categories.id), eq(categories.status, "active")),
                or(isNull(subcategories.id), eq(subcategories.status, "active")),
                or(
                    and(
                        isNotNull(food.discountId),
                        eq(discounts.isActive, true),
                        or(isNull(discounts.startDate), lte(discounts.startDate, now)),
                        or(isNull(discounts.endDate), gte(discounts.endDate, now)),
                        or(isNull(discounts.usageLimit), sql`${discounts.usedCount} < ${discounts.usageLimit}`)
                    ),
                    and(
                        isNotNull(food.discount_type),
                        isNotNull(food.discount_value),
                        sql`CAST(${food.discount_value} AS DECIMAL(10,2)) > 0`
                    )
                )
            )
        );

    const rowsByRestaurant = new Map<string, any[]>();
    for (const row of offerRows) {
        if (!rowsByRestaurant.has(row.restaurantId)) rowsByRestaurant.set(row.restaurantId, []);
        rowsByRestaurant.get(row.restaurantId)!.push(row);
    }

    const { favoriteFoodIds } = await getUserFavoritesSets(userId);
    const foodOffers: any[] = [];

    for (const card of eligible) {
        const rows = rowsByRestaurant.get(card.id);
        if (!rows || rows.length === 0) continue;

        // Priced & availability-checked at the nearest branch, delivery channel
        const formatted = await formatFoodsList(rows, card.id, userId, favoriteFoodIds, card.nearestBranch.id, "delivery");

        for (const item of formatted) {
            if (!(item.discountAmount > 0)) continue;
            foodOffers.push({ ...attachDiscountDetails(item), restaurant: restaurantSummary(card) });
        }
    }

    // 3. Bundle offers for the aggregator channel (app / web), available at the nearest branch
    const channel = toSalesChannel(orderSource);

    const bundleRows = await db
        .select()
        .from(offers)
        .where(
            and(
                inArray(offers.restaurantId, eligibleIds),
                eq(offers.status, "active"),
                lte(offers.startDate, now),
                gte(offers.endDate, now)
            )
        );

    const availableBundles = bundleRows.filter((o) => {
        const card = cardById.get(o.restaurantId || "");
        if (!card || !channel) return false;
        if (!parseJsonArray(o.module).includes(channel)) return false;
        const branchIds = parseJsonArray(o.branchIds);
        return branchIds.length === 0 || branchIds.includes(card.nearestBranch.id);
    });

    const bundleFoodRows = availableBundles.length
        ? await db
            .select({
                offerId: offerFoods.offerId,
                foodId: food.id,
                name: food.name,
                nameAr: food.nameAr,
                nameFr: food.nameFr,
                image: food.image,
                quantity: offerFoods.quantity,
            })
            .from(offerFoods)
            .innerJoin(food, eq(offerFoods.foodId, food.id))
            .where(and(inArray(offerFoods.offerId, availableBundles.map((o) => o.id)), activeFoodCondition))
        : [];

    const foodsByOffer = new Map<string, any[]>();
    for (const { offerId, ...rest } of bundleFoodRows) {
        if (!foodsByOffer.has(offerId)) foodsByOffer.set(offerId, []);
        foodsByOffer.get(offerId)!.push(rest);
    }

    const restaurantOrder = new Map(eligibleIds.map((rid, i) => [rid, i]));
    const bundleOffers = availableBundles
        .sort(
            (a, b) =>
                (restaurantOrder.get(a.restaurantId || "") ?? 0) - (restaurantOrder.get(b.restaurantId || "") ?? 0)
        )
        .map((o) => ({
            id: o.id,
            name: o.name,
            nameAr: o.nameAr,
            nameFr: o.nameFr,
            image: o.image,
            price: parseFloat(o.price as string),
            startDate: o.startDate,
            endDate: o.endDate,
            foods: foodsByOffer.get(o.id) || [],
            restaurant: restaurantSummary(cardById.get(o.restaurantId || "")),
        }));

    return { foodOffers, bundleOffers };
};
