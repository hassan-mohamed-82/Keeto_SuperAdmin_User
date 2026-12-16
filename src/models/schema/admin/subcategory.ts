import {
    mysqlTable,
    varchar,
    timestamp,
    mysqlEnum,
    json,
    char,
    int,
    uniqueIndex,
    boolean
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { categories } from "./Category";
import { restaurants } from "./restaurants";
import { branches } from "./branches";

export const subcategories = mysqlTable("subcategories", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).references(() => restaurants.id),
    name: varchar("name", { length: 255 }).notNull(),
    nameAr: varchar("name_ar", { length: 255 }),
    nameFr: varchar("name_fr", { length: 255 }),
    image: varchar("image", { length: 500 }),
    categoryId: char("category_id", { length: 36 }).references(() => categories.id).notNull(),
    addonsIds: json("addons_ids").$type<string[]>().default([]),
    priority: mysqlEnum("priority", ["low", "medium", "high"]).default("low"),
    order_Level: int("order_level").default(0), // تم تغيير الاسم هنا
    hiddenprice: boolean("hidden_price").notNull().default(false), // display flag only, never used in pricing
    status: mysqlEnum("status", ["active", "inactive"]).default("active"),
    isOutOfStock: boolean("is_out_of_stock").default(false),
    isDeleted: boolean("is_deleted").notNull().default(false),
    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
});

export const branchSubcategories = mysqlTable(
    "branch_subcategories",
    {
        id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
        branchId: char("branch_id", { length: 36 })
            .references(() => branches.id)
            .notNull(),
        subcategoryId: char("subcategory_id", { length: 36 })
            .references(() => subcategories.id)
            .notNull(),
        status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
        isOutOfStock: boolean("is_out_of_stock").default(false),
        createdAt: timestamp("created_at").defaultNow(),
        updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
    },
    (table) => ({
        branchSubcategoryIdx: uniqueIndex("unique_branch_subcategory").on(
            table.branchId,
            table.subcategoryId
        ),
    })
); 