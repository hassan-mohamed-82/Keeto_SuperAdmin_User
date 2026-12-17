// Addons linked to variation options (variation_option_addons).
// The same file exists in Keeto_SuperAdmin_User and Keeto_Restaurant_User: keep both in sync.
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../models/connection";
import { BadRequest } from "../Errors/BadRequest";
import { addons, food, foodVariations, variationOptions, variationOptionAddons } from "../models/schema";

/** `db` or an open transaction. */
type Executor = Pick<typeof db, "select" | "insert" | "delete">;

export interface OptionAddonInput {
    addonId: string;
    /** null = the addon's main price. */
    price: string | null;
    isRequired: boolean;
}

export interface OptionAddonLink {
    optionId: string;
    optionName: string;
    addonId: string;
    name: string;
    nameAr: string | null;
    nameFr: string | null;
    status: string | null;
    /** The addon's own price. */
    mainPrice: string;
    /** Price set on the link; null = mainPrice. */
    price: string | null;
    isRequired: boolean;
}

export interface FoodOptionAddons {
    links: OptionAddonLink[];
    /** Addons attached to the food itself: offered with every option. */
    directAddonIds: string[];
}

export const effectiveLinkPrice = (link: Pick<OptionAddonLink, "price" | "mainPrice">): number =>
    Number(link.price ?? link.mainPrice ?? 0);

export const getAddonIds = (list: any): string[] =>
    (Array.isArray(list) ? list : []).map((a: any) => a?.addonId || a?.id).filter(Boolean);

const parseIdArray = (raw: unknown): string[] => {
    let value: any = raw;
    if (typeof value === "string") {
        try { value = JSON.parse(value); } catch { value = value.split(","); }
    }
    return Array.isArray(value) ? value.map((id) => String(id).trim()).filter(Boolean) : [];
};

// ─── Reading ─────────────────────────────────────────────────────────────

/** All links of the given options. */
export const loadOptionAddonLinks = async (executor: Executor, optionIds: string[]): Promise<OptionAddonLink[]> => {
    if (optionIds.length === 0) return [];
    return executor
        .select({
            optionId: variationOptionAddons.variationOptionId,
            optionName: variationOptions.optionName,
            addonId: addons.id,
            name: addons.name,
            nameAr: addons.nameAr,
            nameFr: addons.nameFr,
            status: addons.status,
            mainPrice: addons.price,
            price: variationOptionAddons.price,
            isRequired: variationOptionAddons.isRequired,
        })
        .from(variationOptionAddons)
        .innerJoin(variationOptions, eq(variationOptionAddons.variationOptionId, variationOptions.id))
        .innerJoin(addons, eq(variationOptionAddons.addonId, addons.id))
        .where(inArray(variationOptionAddons.variationOptionId, optionIds));
};

/** Links per food. A food without any link has no entry, so its behaviour stays exactly as before. */
export const loadFoodOptionAddons = async (
    executor: Executor,
    foodIds: Array<string | null | undefined>
): Promise<Map<string, FoodOptionAddons>> => {
    const result = new Map<string, FoodOptionAddons>();
    const ids = [...new Set(foodIds.filter((id): id is string => Boolean(id)))];
    if (ids.length === 0) return result;

    const rows = await executor
        .select({ foodId: food.id, addonsId: food.addonsId, optionId: variationOptionAddons.variationOptionId })
        .from(variationOptionAddons)
        .innerJoin(variationOptions, eq(variationOptionAddons.variationOptionId, variationOptions.id))
        .innerJoin(foodVariations, eq(variationOptions.variationId, foodVariations.id))
        .innerJoin(food, eq(foodVariations.foodId, food.id))
        .where(inArray(food.id, ids));
    if (rows.length === 0) return result;

    const foodByOption = new Map(rows.map((r) => [r.optionId, r.foodId]));
    for (const r of rows) {
        if (!result.has(r.foodId)) result.set(r.foodId, { links: [], directAddonIds: parseIdArray(r.addonsId) });
    }
    for (const link of await loadOptionAddonLinks(executor, [...foodByOption.keys()])) {
        result.get(foodByOption.get(link.optionId)!)?.links.push(link);
    }
    return result;
};

/** Adds `addons` (the links) to every option, for the admin food screens. */
export const attachOptionAddons = async <T extends { id: string }>(executor: Executor, options: T[]) => {
    const links = await loadOptionAddonLinks(executor, options.map((o) => o.id));
    const byOption = new Map<string, Array<Omit<OptionAddonLink, "optionId" | "optionName">>>();
    for (const { optionId, optionName: _optionName, ...link } of links) {
        byOption.set(optionId, [...(byOption.get(optionId) ?? []), link]);
    }
    return options.map((o) => ({ ...o, addons: byOption.get(o.id) ?? [] }));
};

// ─── Cart / checkout rules ───────────────────────────────────────────────

/**
 * Checks the selected addons against the selected options:
 * - an addon linked to a selected option is allowed, at the link price (or its main price);
 * - an addon linked only to options that are NOT selected is rejected, unless the food offers it directly;
 * - every active addon that is required by a selected option must be selected.
 *
 * `prices` has an entry only for addons linked to a selected option; others keep their normal price.
 * If two selected options link the same addon, the highest price applies.
 */
export const resolveOptionAddons = (params: {
    config: FoodOptionAddons | undefined;
    selectedOptionIds: Array<string | null | undefined>;
    addonIds: string[];
}): { prices: Map<string, number>; invalidAddonIds: Set<string>; error: string | null } => {
    const prices = new Map<string, number>();
    const invalidAddonIds = new Set<string>();
    if (!params.config) return { prices, invalidAddonIds, error: null };

    const { links, directAddonIds } = params.config;
    const selectedOptions = new Set(params.selectedOptionIds.filter(Boolean));
    const selectedAddons = new Set(params.addonIds);
    const activeLinks = links.filter((l) => selectedOptions.has(l.optionId));
    let error: string | null = null;

    for (const link of activeLinks) {
        prices.set(link.addonId, Math.max(prices.get(link.addonId) ?? 0, effectiveLinkPrice(link)));
    }

    for (const addonId of selectedAddons) {
        if (prices.has(addonId) || directAddonIds.includes(addonId)) continue;
        const otherLink = links.find((l) => l.addonId === addonId);
        if (otherLink) {
            invalidAddonIds.add(addonId);
            error ??= `Addon "${otherLink.name}" is not available with the selected options`;
        }
    }

    const missing = activeLinks.find((l) => l.isRequired && l.status !== "inactive" && !selectedAddons.has(l.addonId));
    if (missing) error ??= `Addon "${missing.name}" is required with "${missing.optionName}"`;

    return { prices, invalidAddonIds, error };
};

// ─── Saving ──────────────────────────────────────────────────────────────

const parseRequired = (value: unknown): boolean =>
    value === true || value === 1 || value === "1" || String(value ?? "").trim().toLowerCase() === "true";

/**
 * Reads `option.addons`: [{ addonId, price?, isRequired? }].
 * Returns undefined when it was not sent, which means "keep the stored links".
 */
export const parseOptionAddonsInput = (option: any): OptionAddonInput[] | undefined => {
    const raw = option?.addons;
    if (raw === undefined || raw === null) return undefined;
    const label = option?.optionName ? ` for option "${option.optionName}"` : "";
    if (!Array.isArray(raw)) throw new BadRequest(`addons must be an array${label}`);

    const seen = new Set<string>();
    return raw.map((a: any) => {
        const addonId = a?.addonId ?? a?.id;
        if (typeof addonId !== "string" || !addonId.trim()) throw new BadRequest(`Each addon must have a valid addonId${label}`);
        if (seen.has(addonId)) throw new BadRequest(`The same addon is linked more than once${label}`);
        seen.add(addonId);

        let price: string | null = null;
        if (a.price !== undefined && a.price !== null && a.price !== "") {
            const n = Number(a.price);
            if (!Number.isFinite(n) || n < 0) throw new BadRequest(`Addon price must be greater than or equal to 0${label}`);
            price = n.toFixed(2);
        }
        return { addonId, price, isRequired: parseRequired(a.isRequired ?? a.is_required) };
    });
};

/**
 * Parses and validates the option addons of a food's variations. Call it before any write.
 * Keys are `${variationIndex}:${optionIndex}`; options that did not send `addons` have no entry.
 */
export const validateVariationOptionAddons = async (
    executor: Executor,
    restaurantId: string,
    variations: any
): Promise<Map<string, OptionAddonInput[]>> => {
    const result = new Map<string, OptionAddonInput[]>();
    (Array.isArray(variations) ? variations : []).forEach((variation: any, vi: number) => {
        (Array.isArray(variation?.options) ? variation.options : []).forEach((option: any, oi: number) => {
            const parsed = parseOptionAddonsInput(option);
            if (parsed) result.set(`${vi}:${oi}`, parsed);
        });
    });

    const addonIds = [...new Set([...result.values()].flat().map((a) => a.addonId))];
    if (addonIds.length > 0) {
        const found = await executor
            .select({ id: addons.id })
            .from(addons)
            .where(and(inArray(addons.id, addonIds), eq(addons.restaurantid, restaurantId)));
        if (found.length !== addonIds.length) {
            throw new BadRequest("One or more option addons are invalid or do not belong to this restaurant");
        }
    }
    return result;
};

/** Replaces the links of one option (an empty list removes them all). */
export const saveOptionAddons = async (
    executor: Executor,
    variationOptionId: string,
    list: OptionAddonInput[]
): Promise<void> => {
    await executor.delete(variationOptionAddons).where(eq(variationOptionAddons.variationOptionId, variationOptionId));
    if (list.length > 0) {
        await executor.insert(variationOptionAddons).values(list.map((a) => ({ variationOptionId, ...a })));
    }
};
