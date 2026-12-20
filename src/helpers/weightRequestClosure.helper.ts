// Reads the "close weight requests" switch (branch_weight_request_closures).
import { and, eq, inArray, or } from "drizzle-orm";
import { db } from "../models/connection";
import { branches, branchWeightRequestClosures, food, subcategories } from "../models/schema";
import { buildClosures, type WeightRequestClosure } from "./weightRequestClosure.rules";

const unique = (ids: Array<string | null | undefined>) => [...new Set(ids.filter(Boolean))] as string[];

const loadClosures = async (
    targets: Array<{ id: string; foodId?: string | null; subcategoryId?: string | null; restaurantId?: string | null }>,
    executor: any
): Promise<Map<string, WeightRequestClosure>> => {
    const foodIds = unique(targets.map((t) => t.foodId));
    const subcategoryIds = unique(targets.map((t) => t.subcategoryId));
    const matches = [
        ...(foodIds.length ? [inArray(branchWeightRequestClosures.foodId, foodIds)] : []),
        ...(subcategoryIds.length ? [inArray(branchWeightRequestClosures.subcategoryId, subcategoryIds)] : []),
    ];
    if (matches.length === 0) return new Map();

    const rows = await executor
        .select({
            foodId: branchWeightRequestClosures.foodId,
            subcategoryId: branchWeightRequestClosures.subcategoryId,
            serviceModule: branchWeightRequestClosures.serviceModule,
            branch: { id: branches.id, name: branches.name, nameAr: branches.nameAr, nameFr: branches.nameFr },
        })
        .from(branchWeightRequestClosures)
        .innerJoin(branches, eq(branchWeightRequestClosures.branchId, branches.id))
        .where(or(...matches));
    if (rows.length === 0) return new Map();

    const restaurantIds = unique(targets.map((t) => t.restaurantId));
    const activeBranches: Array<{ id: string; restaurantId: string }> = restaurantIds.length
        ? await executor
            .select({ id: branches.id, restaurantId: branches.restaurantId })
            .from(branches)
            .where(and(inArray(branches.restaurantId, restaurantIds), eq(branches.status, "active")))
        : [];
    const activeByRestaurant = new Map<string, string[]>();
    for (const b of activeBranches) {
        activeByRestaurant.set(b.restaurantId, [...(activeByRestaurant.get(b.restaurantId) ?? []), b.id]);
    }

    return buildClosures(targets, rows, activeByRestaurant);
};

/** foodId → closure. Only foods sold by weight can appear; foods open everywhere are absent. */
export const getFoodWeightClosures = async (
    foodIds: Array<string | null | undefined>,
    executor: any = db
): Promise<Map<string, WeightRequestClosure>> => {
    const ids = unique(foodIds);
    if (ids.length === 0) return new Map();
    const foods = await executor
        .select({ id: food.id, subcategoryId: food.subcategoryid, restaurantId: food.restaurantid })
        .from(food)
        .where(and(inArray(food.id, ids), eq(food.sold_by, "weight")));
    return loadClosures(foods.map((f: any) => ({ ...f, foodId: f.id })), executor);
};

/** subcategoryId → closure (the subcategory's own switch). */
export const getSubcategoryWeightClosures = async (
    subcategoryIds: Array<string | null | undefined>,
    executor: any = db
): Promise<Map<string, WeightRequestClosure>> => {
    const ids = unique(subcategoryIds);
    if (ids.length === 0) return new Map();
    const subs = await executor
        .select({ id: subcategories.id, restaurantId: subcategories.restaurantId })
        .from(subcategories)
        .where(inArray(subcategories.id, ids));
    return loadClosures(subs.map((s: any) => ({ ...s, subcategoryId: s.id })), executor);
};
