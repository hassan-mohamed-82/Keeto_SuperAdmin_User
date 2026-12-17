import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ price: { isAvailable: true, basePrice: 100, totalUnitPrice: 130, variants: [{ variantOptionId: "medium", price: 30, priceMode: "fixed" }] } }));
vi.mock("../models/connection", () => ({ db: {} }));
vi.mock("../utils/firebase", () => ({}));
vi.mock("../utils/notifications", () => ({}));
vi.mock("../helpers/pricing.helper", () => ({ calculateCalculatedPrice: async () => state.price }));
vi.mock("../services/discount.service", () => ({
    formatProductsWithDiscounts: async (rows: any[]) => rows.map((r) => ({ ...r, finalPrice: r.price })),
    applyPriorityDiscount: (_f: any, price: number) => ({ price }),
    getAvailableDiscounts: async () => [],
}));

import { drizzle } from "drizzle-orm/mysql-proxy";
import {
    parseOptionAddonsInput,
    resolveOptionAddons,
    saveOptionAddons,
    validateVariationOptionAddons,
    type FoodOptionAddons,
    type OptionAddonLink,
} from "../helpers/optionAddons.helper";
import { calculateCartPricingAndItems } from "../services/order/checkout.cart.service";

const link = (o: Partial<OptionAddonLink>): OptionAddonLink => ({
    optionId: "medium", optionName: "Medium", addonId: "cheese", name: "Cheese", nameAr: "", nameFr: "",
    status: "active", mainPrice: "20", price: null, isRequired: false, ...o,
});

// cheese: medium (main price 20) and large (35); olives: medium at 0; sauce: on the food itself
const config: FoodOptionAddons = {
    links: [
        link({}),
        link({ optionId: "large", optionName: "Large", price: "35.00" }),
        link({ addonId: "olives", name: "Olives", mainPrice: "8", price: "0.00" }),
    ],
    directAddonIds: ["sauce"],
};
const resolve = (selectedOptionIds: string[], addonIds: string[], cfg: FoodOptionAddons | undefined = config) =>
    resolveOptionAddons({ config: cfg, selectedOptionIds, addonIds });

describe("resolveOptionAddons", () => {
    it("uses the main price, the link price, and a free (0) link price", () => {
        expect(resolve(["medium"], ["cheese"]).prices.get("cheese")).toBe(20);
        expect(resolve(["large"], ["cheese"]).prices.get("cheese")).toBe(35);
        expect(resolve(["medium"], ["olives"]).prices.get("olives")).toBe(0);
    });

    it("rejects an addon linked only to another option", () => {
        const r = resolve(["small"], ["cheese"]);
        expect(r.error).toContain("not available");
        expect([...r.invalidAddonIds]).toEqual(["cheese"]);
        expect(resolve(["large"], ["olives"]).error).toContain("Olives");
    });

    it("keeps addons of the food itself available with every option", () => {
        expect(resolve(["small"], ["sauce"]).error).toBeNull();
        const both = { ...config, directAddonIds: ["sauce", "cheese"] };
        expect(resolve(["small"], ["cheese"], both).error).toBeNull();
        expect(resolve(["small"], ["cheese"], both).prices.has("cheese")).toBe(false);
        expect(resolve(["large"], ["cheese"], both).prices.get("cheese")).toBe(35);
    });

    it("requires a required addon only with its option, and not when it is inactive", () => {
        const req = { links: [link({ isRequired: true })], directAddonIds: [] };
        expect(resolve(["medium"], [], req).error).toBe('Addon "Cheese" is required with "Medium"');
        expect(resolve(["medium"], ["cheese"], req).error).toBeNull();
        expect(resolve(["small"], [], req).error).toBeNull();
        expect(resolve(["medium"], [], { links: [link({ isRequired: true, status: "inactive" })], directAddonIds: [] }).error).toBeNull();
    });

    it("changes nothing for foods without links", () => {
        const r = resolveOptionAddons({ config: undefined, selectedOptionIds: ["x"], addonIds: ["anything"] });
        expect(r.error).toBeNull();
        expect(r.prices.size).toBe(0);
    });
});

describe("parseOptionAddonsInput", () => {
    it("separates 'not sent' from 'remove all'", () => {
        expect(parseOptionAddonsInput({})).toBeUndefined();
        expect(parseOptionAddonsInput({ addons: [] })).toEqual([]);
    });
    it("normalises price and isRequired", () => {
        expect(parseOptionAddonsInput({ addons: [{ addonId: "a", price: "", isRequired: "true" }, { addonId: "b", price: 5 }] })).toEqual([
            { addonId: "a", price: null, isRequired: true },
            { addonId: "b", price: "5.00", isRequired: false },
        ]);
    });
    it("rejects bad input", () => {
        for (const list of ["x", [{}], [{ addonId: "a", price: -1 }], [{ addonId: "a", price: "abc" }], [{ addonId: "a" }, { addonId: "a" }]]) {
            expect(() => parseOptionAddonsInput({ addons: list })).toThrow();
        }
    });
});

describe("saving links", () => {
    const queries: Array<{ sql: string; params: any[] }> = [];
    let rows: any[] = [];
    const fake = drizzle(async (sql, params, method) => {
        queries.push({ sql, params });
        return { rows: method === "execute" ? [{ insertId: 0, affectedRows: 0 }] : rows };
    }) as any;
    beforeEach(() => { queries.length = 0; rows = []; });

    it("writes one row per addon, replacing the old ones", async () => {
        await saveOptionAddons(fake, "medium", [
            { addonId: "cheese", price: null, isRequired: true },
            { addonId: "olives", price: "5.00", isRequired: false },
        ]);
        expect(queries[0].sql).toContain("delete from `variation_option_addons`");
        expect(queries[1].sql).toContain("insert into `variation_option_addons`");
        expect(queries[1].params).toEqual(expect.arrayContaining(["medium", "cheese", true, "olives", "5.00", false]));
    });

    it("rejects addons of another restaurant", async () => {
        rows = [];
        const variations = [{ options: [{ addons: [{ addonId: "foreign" }] }] }];
        await expect(validateVariationOptionAddons(fake, "r1", variations)).rejects.toThrow("do not belong");
        rows = [["foreign"]];
        expect((await validateVariationOptionAddons(fake, "r1", variations)).get("0:0")).toHaveLength(1);
    });
});

describe("checkout", () => {
    const run = (cfg: FoodOptionAddons | undefined, addonIds: string[], unitPrice: string) =>
        calculateCartPricingAndItems({
            cartParsed: [{
                cartItem: { id: "c1", foodId: "pizza", quantity: 2, unitPrice },
                parsedVariations: [{ variationId: "size", optionId: "medium", optionName: "Medium", variationName: "Size" }],
                parsedAddons: addonIds.map((addonId) => ({ addonId })),
            }],
            checkoutOffersMap: new Map(), checkoutOfferFoodsMap: new Map(), optionsWithParentMap: new Map(),
            addonsMap: new Map([["cheese", { id: "cheese", name: "Cheese", price: "20", status: "active" }]]),
            foodMap: new Map([["pizza", { id: "pizza", sold_by: "unit" }]]),
            foodOptionAddonsMap: cfg ? new Map([["pizza", cfg]]) : new Map(),
            pricingBranchId: null, serviceModule: "delivery", hasWeightedItems: false, cartFoodSoldBy: () => "unit", restaurantId: "r1",
        } as any) as Promise<any>;

    it("charges the link price", async () => {
        const r = await run({ links: [link({ price: "25.00" })], directAddonIds: [] }, ["cheese"], "155.00");
        expect(r.error).toBeUndefined();
        expect(r.subtotal).toBe(310); // (100 + 30 + 25) x 2
        expect(r.itemsToInsert[0].addonsPrice).toBe("25.00");
        expect(r.itemsToInsert[0].addons[0].price).toBe("25");
    });
    it("rejects a missing required addon and an addon of another option", async () => {
        expect((await run({ links: [link({ isRequired: true })], directAddonIds: [] }, [], "130.00")).error.status).toBe(422);
        expect((await run({ links: [link({ optionId: "large" })], directAddonIds: [] }, ["cheese"], "150.00")).error.message).toContain("not available");
    });
    it("keeps the main price for foods without links", async () => {
        expect((await run(undefined, ["cheese"], "150.00")).subtotal).toBe(300);
    });
    it("uses the link price for bundle addons, and the customer still pays the bundle price", async () => {
        const bundle = (cfg: FoodOptionAddons | undefined) => calculateCartPricingAndItems({
            cartParsed: [{ cartItem: { id: "c1", offerId: "o1", quantity: 1, unitPrice: "200.00" }, parsedVariations: [], parsedAddons: [] }],
            checkoutOffersMap: new Map([["o1", { id: "o1", name: "Deal", price: "200", status: "active", startDate: new Date(0), endDate: new Date(Date.now() + 1e9) }]]),
            checkoutOfferFoodsMap: new Map([["o1", [{ foodId: "pizza", quantity: 1, optionIds: ["medium"], variations: [], addonIds: ["cheese"] }]]]),
            optionsWithParentMap: new Map(), foodMap: new Map(),
            addonsMap: new Map([["cheese", { id: "cheese", name: "Cheese", price: "20" }]]),
            foodOptionAddonsMap: cfg ? new Map([["pizza", cfg]]) : new Map(),
            pricingBranchId: null, serviceModule: "delivery", hasWeightedItems: false, cartFoodSoldBy: () => "unit", restaurantId: "r1",
        } as any) as Promise<any>;
        const linked = await bundle({ links: [link({ price: "25.00" })], directAddonIds: [] });
        expect(linked.subtotal).toBe(200);
        expect(linked.itemsToInsert[0].addons[0].price).toBe("25.00");
        expect((await bundle(undefined)).itemsToInsert[0].addons[0].price).toBe("20.00");
    });
});
