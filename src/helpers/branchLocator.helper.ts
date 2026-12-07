// src/helpers/branchLocator.helper.ts
/**
 * Nearest serving branch resolution — the single source of truth for
 * "which branch of restaurant X delivers to this point?".
 *
 * Used by:
 *   - user restaurant groups (food aggregator listing)
 *   - resolveBranchIdFromAddress (cart / menu / pricing)
 *   - checkout delivery resolution
 *   - order prerequisites
 *
 * Rules — coverage comes ONLY from the restaurant's own delivery zones
 * (restaurant_zone_delivery_fees.custom_coordinates / custom_radius_km).
 * The generic super-admin `zones` geometry and `branches.zone_id` are NOT used.
 *   1. Only active restaurant delivery-zone rows whose polygon / radius contains the point are considered.
 *   2. Row with branchId (branch delivery zone) → that branch (if active) is a candidate.
 *      Row without branchId (restaurant-wide delivery zone) → every active branch of the restaurant is a candidate.
 *   3. The candidate branch closest to the point wins (Haversine on branch lat/lng).
 *      Ties: dedicated (branch-specific) fee row first, then the higher delivery fee
 *      (same convention the checkout used before, so fees do not change for one-branch restaurants).
 */
import { db } from "../models/connection";
import { addresses, branches, restaurantZoneDeliveryFees, users, zones } from "../models/schema";
import { and, eq, inArray } from "drizzle-orm";
import { calculateDistance, isLocationInZone } from "../utils/geo";
import { BadRequest } from "../Errors/BadRequest";
import { NotFound } from "../Errors/NotFound";
// Nearest serving branch = delivery coverage → only branches that offer the "delivery" module.
import { branchOffersModuleSql } from "./branchModules.helper";

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export type GeoPoint = {
    lat: number;
    lng: number;
    /** Generic zone of the saved address (used only as a fallback by isLocationInZone). */
    zoneId?: string | null;
};

export type UserLocation = GeoPoint & {
    addressId: string | null;
    source: "address" | "coordinates" | "saved_location";
};

export type CoverageFeeRow = {
    id: string;
    restaurantId?: string;
    zoneId: string | null;
    branchId: string | null;
    deliveryFee: string | number | null;
    minOrderAmount?: string | number | null;
    coverageType: any;
    customCoordinates: any;
    customRadiusKm: any;
    defaultCoordinates?: any;
    defaultRadiusKm?: any;
    zoneName?: string | null;
    zoneNameAr?: string | null;
};

export type BranchRow = {
    id: string;
    restaurantId?: string;
    zoneId?: string | null;
    lat?: string | null;
    lng?: string | null;
};

export type NearestBranchMatch<F extends CoverageFeeRow = CoverageFeeRow, B extends BranchRow = BranchRow> = {
    branch: B;
    fee: F;
    /** null when the branch has no coordinates saved */
    distanceKm: number | null;
    deliveryFee: number;
    minOrderAmount: number;
};

const toNum = (v: unknown): number => {
    const n = typeof v === "number" ? v : parseFloat(String(v ?? "0"));
    return isNaN(n) ? 0 : n;
};

const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;

/**
 * Some delivery-zone rows store coordinates as a JSON *string* inside the JSON column
 * (double-encoded, e.g. "\"[{\\\"lat\\\":31.2,...}]\""), which isLocationInZone cannot read.
 * Unwrap up to 3 levels of string encoding. Valid arrays/objects pass through unchanged.
 */
export const normalizeCoordinates = (value: unknown): unknown => {
    let v: unknown = value;
    for (let i = 0; i < 3 && typeof v === "string"; i++) {
        try {
            v = JSON.parse(v);
        } catch {
            return value;
        }
    }
    return v;
};

// ─────────────────────────────────────────────
// 1. Resolve the user's location (addressId OR lat/lng)
// ─────────────────────────────────────────────

/** Last aggregator location saved on the user (users.lat / users.lng), or null when not set / invalid. */
export const getSavedUserLocation = async (
    userId: string | null | undefined,
    orderSource: unknown
): Promise<UserLocation | null> => {
    // The saved location belongs to the food aggregator flow ONLY — never read it for any other source.
    if (!userId || !isAggregatorSource(orderSource)) return null;
    const [row] = await db.select({ lat: users.lat, lng: users.lng }).from(users).where(eq(users.id, userId)).limit(1);
    if (!row) return null;

    const lat = parseFloat(row.lat || "");
    const lng = parseFloat(row.lng || "");
    if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

    return { lat, lng, zoneId: null, addressId: null, source: "saved_location" };
};

/**
 * addressId wins when sent. The address must belong to the authenticated user.
 * Otherwise lat + lng are required and validated.
 */
export const resolveUserLocation = async (params: {
    addressId?: string | null;
    lat?: unknown;
    lng?: unknown;
    userId?: string | null;
    /** When neither addressId nor lat/lng is sent, use users.lat / users.lng (aggregator flow only). */
    allowSavedLocation?: boolean;
    /** Required for the saved-location fallback: must be food_aggregator | food_aggregator_web. */
    orderSource?: unknown;
}): Promise<UserLocation> => {
    const { addressId, lat: latRaw, lng: lngRaw, userId } = params;

    if (addressId) {
        if (!userId) {
            throw new BadRequest("Login is required to use a saved address. Send lat and lng instead.");
        }

        const [address] = await db
            .select({ id: addresses.id, lat: addresses.lat, lng: addresses.lng, zoneId: addresses.zoneId })
            .from(addresses)
            .where(and(eq(addresses.id, addressId), eq(addresses.userId, userId)))
            .limit(1);

        if (!address) throw new NotFound("Address not found.");

        const lat = parseFloat(address.lat || "");
        const lng = parseFloat(address.lng || "");
        if (isNaN(lat) || isNaN(lng) || (!lat && !lng)) {
            throw new BadRequest("Selected address has no valid latitude/longitude.");
        }

        return { lat, lng, zoneId: address.zoneId ?? null, addressId: address.id, source: "address" };
    }

    if (latRaw === undefined || latRaw === null || latRaw === "" || lngRaw === undefined || lngRaw === null || lngRaw === "") {
        // Aggregator callers only: fall back to the last location saved on the user by /restaurant-groups/by-location
        if (params.allowSavedLocation && userId) {
            const saved = await getSavedUserLocation(userId, params.orderSource);
            if (saved) return saved;
        }
        throw new BadRequest("Send either addressId or both lat and lng.");
    }

    const lat = typeof latRaw === "number" ? latRaw : parseFloat(String(latRaw));
    const lng = typeof lngRaw === "number" ? lngRaw : parseFloat(String(lngRaw));

    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new BadRequest("Invalid latitude or longitude coordinates.");
    }

    return { lat, lng, zoneId: null, addressId: null, source: "coordinates" };
};

// ─────────────────────────────────────────────
// 2. Pure picker (no DB) — reusable with pre-fetched rows
// ─────────────────────────────────────────────

/**
 * @param fees           active fee rows of ONE restaurant
 * @param activeBranches active branches of the SAME restaurant
 * @param opts.branchId  restrict the result to this branch (validates that it serves the point)
 */
export const pickNearestServingBranch = <F extends CoverageFeeRow, B extends BranchRow>(
    point: GeoPoint,
    fees: F[],
    activeBranches: B[],
    opts: { branchId?: string | null } = {}
): NearestBranchMatch<F, B> | null => {
    const branchById = new Map(activeBranches.map((b) => [b.id, b]));

    type Candidate = NearestBranchMatch<F, B> & { dedicated: boolean };
    const candidates: Candidate[] = [];

    for (const fee of fees) {
        // Restaurant delivery-zone geometry only: strip any generic-zone defaults and
        // pass no zoneId so isLocationInZone cannot fall back to a main-zone id match.
        const restaurantZoneOnly = {
            coverageType: fee.coverageType,
            customCoordinates: normalizeCoordinates(fee.customCoordinates),
            customRadiusKm: fee.customRadiusKm,
        };
        if (!isLocationInZone(point.lat, point.lng, null, restaurantZoneOnly)) continue;

        let pool: B[];
        if (fee.branchId) {
            const b = branchById.get(fee.branchId);
            pool = b ? [b] : [];
        } else {
            pool = activeBranches;
        }

        if (opts.branchId) pool = pool.filter((b) => b.id === opts.branchId);

        for (const branch of pool) {
            const bLat = parseFloat(branch.lat || "");
            const bLng = parseFloat(branch.lng || "");
            const hasCoords = !isNaN(bLat) && !isNaN(bLng) && !(bLat === 0 && bLng === 0);

            candidates.push({
                branch,
                fee,
                distanceKm: hasCoords ? round(calculateDistance(point.lat, point.lng, bLat, bLng)) : null,
                deliveryFee: toNum(fee.deliveryFee),
                minOrderAmount: toNum(fee.minOrderAmount),
                dedicated: Boolean(fee.branchId),
            });
        }
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
        const da = a.distanceKm ?? Number.POSITIVE_INFINITY;
        const dbb = b.distanceKm ?? Number.POSITIVE_INFINITY;
        if (da !== dbb) return da - dbb;
        if (a.dedicated !== b.dedicated) return a.dedicated ? -1 : 1;
        return b.deliveryFee - a.deliveryFee;
    });

    const { dedicated: _ignored, ...best } = candidates[0];
    return best;
};

// ─────────────────────────────────────────────
// 3. DB-backed lookups (batched)
// ─────────────────────────────────────────────

const branchSelect = {
    id: branches.id,
    restaurantId: branches.restaurantId,
    zoneId: branches.zoneId,
    name: branches.name,
    nameAr: branches.nameAr,
    nameFr: branches.nameFr,
    address: branches.address,
    addressAr: branches.addressAr,
    addressFr: branches.addressFr,
    phoneNumber: branches.phoneNumber,
    lat: branches.lat,
    lng: branches.lng,
    cashStatus: branches.cash_status,
    visaStatus: branches.visa_status,
};

const feeSelect = {
    id: restaurantZoneDeliveryFees.id,
    restaurantId: restaurantZoneDeliveryFees.restaurantId,
    zoneId: restaurantZoneDeliveryFees.zoneId,
    branchId: restaurantZoneDeliveryFees.branchId,
    deliveryFee: restaurantZoneDeliveryFees.deliveryFee,
    minOrderAmount: restaurantZoneDeliveryFees.minOrderAmount,
    coverageType: restaurantZoneDeliveryFees.coverageType,
    customCoordinates: restaurantZoneDeliveryFees.customCoordinates,
    customRadiusKm: restaurantZoneDeliveryFees.customRadiusKm,
    // zones join is for display names only — never for coverage
    zoneName: zones.name,
    zoneNameAr: zones.nameAr,
};

type LoadedBranch = {
    id: string;
    restaurantId: string;
    zoneId: string;
    name: string;
    nameAr: string | null;
    nameFr: string | null;
    address: string;
    addressAr: string | null;
    addressFr: string | null;
    phoneNumber: string | null;
    lat: string | null;
    lng: string | null;
    cashStatus: boolean | null;
    visaStatus: boolean | null;
};

type LoadedFee = CoverageFeeRow & { restaurantId: string };

export type ServingBranchMatch = NearestBranchMatch<LoadedFee, LoadedBranch>;

/** One round-trip pair for any number of restaurants. */
export const findNearestServingBranches = async (
    restaurantIds: string[],
    point: GeoPoint
): Promise<Map<string, ServingBranchMatch>> => {
    const result = new Map<string, ServingBranchMatch>();
    const ids = [...new Set(restaurantIds.filter(Boolean))];
    if (ids.length === 0) return result;

    const [feeRows, branchRows] = await Promise.all([
        db
            .select(feeSelect)
            .from(restaurantZoneDeliveryFees)
            .leftJoin(zones, eq(restaurantZoneDeliveryFees.zoneId, zones.id))
            .where(
                and(
                    inArray(restaurantZoneDeliveryFees.restaurantId, ids),
                    eq(restaurantZoneDeliveryFees.status, "active")
                )
            ),
        db
            .select(branchSelect)
            .from(branches)
            .where(and(inArray(branches.restaurantId, ids), eq(branches.status, "active"), branchOffersModuleSql("delivery"))),
    ]);

    const feesByRestaurant = new Map<string, LoadedFee[]>();
    for (const f of feeRows as LoadedFee[]) {
        if (!feesByRestaurant.has(f.restaurantId)) feesByRestaurant.set(f.restaurantId, []);
        feesByRestaurant.get(f.restaurantId)!.push(f);
    }

    const branchesByRestaurant = new Map<string, LoadedBranch[]>();
    for (const b of branchRows as LoadedBranch[]) {
        if (!branchesByRestaurant.has(b.restaurantId)) branchesByRestaurant.set(b.restaurantId, []);
        branchesByRestaurant.get(b.restaurantId)!.push(b);
    }

    for (const id of ids) {
        const match = pickNearestServingBranch(
            point,
            feesByRestaurant.get(id) || [],
            branchesByRestaurant.get(id) || []
        );
        if (match) result.set(id, match);
    }

    return result;
};

/** Single restaurant; `branchId` restricts the answer to that branch (null if it does not serve the point). */
export const findNearestServingBranch = async (
    restaurantId: string,
    point: GeoPoint,
    opts: { branchId?: string | null } = {}
): Promise<ServingBranchMatch | null> => {
    if (!restaurantId) return null;

    const [feeRows, branchRows] = await Promise.all([
        db
            .select(feeSelect)
            .from(restaurantZoneDeliveryFees)
            .leftJoin(zones, eq(restaurantZoneDeliveryFees.zoneId, zones.id))
            .where(
                and(
                    eq(restaurantZoneDeliveryFees.restaurantId, restaurantId),
                    eq(restaurantZoneDeliveryFees.status, "active")
                )
            ),
        db
            .select(branchSelect)
            .from(branches)
            .where(and(eq(branches.restaurantId, restaurantId), eq(branches.status, "active"), branchOffersModuleSql("delivery"))),
    ]);

    return pickNearestServingBranch(point, feeRows as LoadedFee[], branchRows as LoadedBranch[], opts);
};

// ─────────────────────────────────────────────
// 4. Request branch context (home / food / offers / cart)
// ─────────────────────────────────────────────

export const AGGREGATOR_ORDER_SOURCES = ["food_aggregator", "food_aggregator_web"] as const;

export const isAggregatorSource = (orderSource?: unknown): boolean =>
    (AGGREGATOR_ORDER_SOURCES as readonly string[]).includes(String(orderSource ?? "").trim().toLowerCase());

const hasValue = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== "";

/** Reads a param from query first, then body (GET and POST/PUT friendly). */
export const readLocationParams = (req: any) => {
    const pick = (key: string) => req?.query?.[key] ?? req?.body?.[key];
    return {
        branchId: (pick("branchId") || pick("branchid") || undefined) as string | undefined,
        addressId: (pick("addressId") || pick("addressid") || undefined) as string | undefined,
        lat: pick("lat"),
        lng: pick("lng"),
        serviceModule: (pick("serviceModule") || undefined) as "takeaway" | "dine_in" | "delivery" | undefined,
        orderSource: (pick("orderSource") || pick("ordersource") || undefined) as string | undefined,
    };
};

export type BranchContext = {
    branchId: string | null;
    serviceModule: "takeaway" | "dine_in" | "delivery" | undefined;
    /** How the branch was chosen — useful for the client and for debugging. */
    resolvedBy: "branchId" | "nearest_location" | "nearest_address" | "nearest_saved_location" | "address" | null;
    nearestBranch: ReturnType<typeof formatServingBranch> | null;
};

/**
 * Resolves the branch used for pricing / availability.
 *
 *   1. branchId sent                 → used as-is (default module: delivery for aggregator, takeaway otherwise — unchanged)
 *   2. aggregator + lat/lng          → NEAREST branch whose delivery zone covers the point
 *   3. aggregator + addressId        → NEAREST branch for the address coordinates
 *   3b. aggregator + nothing sent    → NEAREST branch for users.lat / users.lng (saved by /restaurant-groups/by-location)
 *   4. any other source + addressId  → `legacyResolveFromAddress` (existing behavior, untouched; lat/lng ignored)
 * "aggregator" = orderSource is food_aggregator or food_aggregator_web.
 *
 * Throws BadRequest when lat/lng (or an aggregator address) is outside every delivery zone of the restaurant.
 */
export const resolveBranchContext = async (params: {
    restaurantId?: string | null;
    branchId?: string;
    addressId?: string;
    lat?: unknown;
    lng?: unknown;
    serviceModule?: "takeaway" | "dine_in" | "delivery";
    orderSource?: string;
    userId?: string | null;
    legacyResolveFromAddress?: (addressId: string, restaurantId: string) => Promise<string>;
}): Promise<BranchContext> => {
    const { restaurantId, branchId, addressId, lat, lng, orderSource, userId, legacyResolveFromAddress } = params;
    const aggregator = isAggregatorSource(orderSource);
    // Food aggregator is delivery-only → always price as delivery. Other sources keep whatever was sent.
    const serviceModule = aggregator ? "delivery" : params.serviceModule;

    if (branchId) {
        return {
            branchId,
            serviceModule: serviceModule ?? (aggregator ? "delivery" : "takeaway"),
            resolvedBy: "branchId",
            nearestBranch: null,
        };
    }

    // Nearest-branch flow is ONLY for food_aggregator / food_aggregator_web.
    // Any other source (or no source) keeps the legacy behavior; lat/lng are ignored.
    const useCoordinates = aggregator && hasValue(lat) && hasValue(lng);
    const useAggregatorAddress = aggregator && !useCoordinates && Boolean(addressId);

    if (restaurantId && (useCoordinates || useAggregatorAddress)) {
        const location = await resolveUserLocation({
            addressId: useAggregatorAddress ? addressId : null,
            lat,
            lng,
            userId,
        });
        const match = await findNearestServingBranch(restaurantId, location);
        if (!match) {
            throw new BadRequest(
                "This restaurant does not deliver to your location. Please choose another restaurant or location."
            );
        }
        return {
            branchId: match.branch.id,
            serviceModule: serviceModule ?? "delivery",
            resolvedBy: useCoordinates ? "nearest_location" : "nearest_address",
            nearestBranch: formatServingBranch(match),
        };
    }

    // Aggregator with nothing sent → last location saved on the user (users.lat / users.lng).
    // No saved location → no branch (same as before); saved location not served → same error as lat/lng.
    if (aggregator && restaurantId && !addressId && !useCoordinates && userId) {
        const saved = await getSavedUserLocation(userId, orderSource);
        if (saved) {
            const match = await findNearestServingBranch(restaurantId, saved);
            if (!match) {
                throw new BadRequest(
                    "This restaurant does not deliver to your location. Please choose another restaurant or location."
                );
            }
            return {
                branchId: match.branch.id,
                serviceModule: serviceModule ?? "delivery",
                resolvedBy: "nearest_saved_location",
                nearestBranch: formatServingBranch(match),
            };
        }
    }

    if (addressId && restaurantId && legacyResolveFromAddress) {
        return {
            branchId: await legacyResolveFromAddress(addressId, restaurantId),
            serviceModule: serviceModule ?? "delivery",
            resolvedBy: "address",
            nearestBranch: null,
        };
    }

    return { branchId: null, serviceModule, resolvedBy: null, nearestBranch: null };
};

/** Client-facing summary of how the menu / cart was priced. The client should keep `branchId` for cart & checkout. */
export const formatBranchContext = (ctx: BranchContext) => ({
    branchId: ctx.branchId,
    serviceModule: ctx.serviceModule ?? null,
    resolvedBy: ctx.resolvedBy,
    nearestBranch: ctx.nearestBranch,
});

/** Public shape returned to clients. */
export const formatServingBranch = (match: ServingBranchMatch) => ({
    id: match.branch.id,
    name: match.branch.name,
    nameAr: match.branch.nameAr,
    nameFr: match.branch.nameFr,
    address: match.branch.address,
    addressAr: match.branch.addressAr,
    addressFr: match.branch.addressFr,
    phoneNumber: match.branch.phoneNumber,
    lat: match.branch.lat,
    lng: match.branch.lng,
    cashStatus: match.branch.cashStatus ?? true,
    visaStatus: match.branch.visaStatus ?? true,
    distanceKm: match.distanceKm,
    deliveryFee: match.deliveryFee,
    minOrderAmount: match.minOrderAmount,
    restaurantDeliveryZoneId: match.fee.id,
    zoneId: match.fee.zoneId,
    zoneName: match.fee.zoneName ?? null,
    zoneNameAr: match.fee.zoneNameAr ?? null,
});
