import { mysqlTable, char, mysqlEnum, timestamp, uniqueIndex, index } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { branches } from "./branches";
import { food } from "./food";
import { subcategories } from "./subcategory";

/**
 * Foods / subcategories whose weight is accepted automatically (no weight request) in a branch, per service module.
 * One row = on for one module (all modules = three rows); turning it off deletes the row. Exactly one of foodId / subcategoryId is set.
 * Kept apart from branch_menu_items / branch_subcategories because a row there also
 * overrides the branch's status and stock.
 */
export const branchAutoAcceptWeights = mysqlTable(
    "branch_auto_accept_weights",
    {
        id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
        branchId: char("branch_id", { length: 36 })
            .references(() => branches.id, { onDelete: "cascade" })
            .notNull(),
        foodId: char("food_id", { length: 36 }).references(() => food.id, { onDelete: "cascade" }),
        subcategoryId: char("subcategory_id", { length: 36 }).references(() => subcategories.id, { onDelete: "cascade" }),
        serviceModule: mysqlEnum("service_module", ["takeaway", "dine_in", "delivery"]).notNull(),
        createdAt: timestamp("created_at").defaultNow(),
    },
    (table) => ({
        branchFoodIdx: uniqueIndex("unique_baaw_branch_food").on(table.branchId, table.foodId, table.serviceModule),
        branchSubcategoryIdx: uniqueIndex("unique_baaw_branch_subcategory").on(table.branchId, table.subcategoryId, table.serviceModule),
        foodIdx: index("idx_baaw_food").on(table.foodId),
        subcategoryIdx: index("idx_baaw_subcategory").on(table.subcategoryId),
    })
);
