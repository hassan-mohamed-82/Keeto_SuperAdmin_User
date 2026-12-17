import { mysqlTable, char, decimal, boolean, timestamp, primaryKey, foreignKey, index } from "drizzle-orm/mysql-core";
import { variationOptions } from "./variation";
import { addons } from "./addon";

/**
 * Addons that are offered only when a given variation option is selected
 * (e.g. "Cheese topping" with size "Medium"). One row per option + addon.
 */
export const variationOptionAddons = mysqlTable("variation_option_addons", {
    variationOptionId: char("variation_option_id", { length: 36 }).notNull(),
    addonId: char("addon_id", { length: 36 }).notNull(),
    /** Price of the addon with this option. NULL = the addon's main price. */
    price: decimal("price", { precision: 10, scale: 2 }),
    /** true = the customer must select this addon when this option is selected. */
    isRequired: boolean("is_required").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
    pk: primaryKey({ name: "variation_option_addons_pk", columns: [t.variationOptionId, t.addonId] }),
    // Named explicitly: the generated names are longer than MySQL's 64-character limit.
    optionFk: foreignKey({ name: "voa_option_fk", columns: [t.variationOptionId], foreignColumns: [variationOptions.id] }).onDelete("cascade"),
    addonFk: foreignKey({ name: "voa_addon_fk", columns: [t.addonId], foreignColumns: [addons.id] }).onDelete("cascade"),
    addonIdx: index("voa_addon_idx").on(t.addonId),
}));
