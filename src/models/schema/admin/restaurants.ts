import { mysqlTable, varchar, timestamp, json, char, text, date, mysqlEnum, boolean, int } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { zones } from "./zone";
import { sales } from "./sales";
import { cities } from "./city";

export const restaurants = mysqlTable("restaurants", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    fcmToken: text("fcm_token"),

    name: varchar("name", { length: 255 }).notNull(),
    nameAr: varchar("name_ar", { length: 255 }),
    nameFr: varchar("name_fr", { length: 255 }),
    address: text("address"),
    addressAr: text("address_ar").default(''),
    addressFr: text("address_fr").default(''),

    slug: varchar("slug", { length: 255 }).unique(),

    cuisineId: json("cuisine_id").$type<string[]>().default([]),
    cityId: char("city_id", { length: 36 }).references(() => cities.id),
    zoneId: char("zone_id", { length: 36 }).references(() => zones.id),

    type: mysqlEnum("type", ["mega", "super", "A", "B", "C", "C-", "test"]).default("C"),
    salesId: char("sales_id", { length: 36 }).references(() => sales.id),
    likes: int("likes").default(0),
    facebookLink: varchar("facebook_link", { length: 500 }),
    orderLink: varchar("order_link", { length: 500 }),

    iosApp: varchar("ios_app", { length: 500 }),
    androidApp: varchar("android_app", { length: 500 }),

    logo: varchar("logo", { length: 500 }).notNull(),
    cover: varchar("cover", { length: 500 }),

    minDeliveryTime: varchar("min_delivery_time", { length: 50 }),
    maxDeliveryTime: varchar("max_delivery_time", { length: 50 }),
    deliveryTimeUnit: varchar("delivery_time_unit", { length: 50 }).default("Minutes"),

    ownerFirstName: varchar("owner_first_name", { length: 255 }).notNull(),
    ownerLastName: varchar("owner_last_name", { length: 255 }),
    ownerPhone: varchar("owner_phone", { length: 50 }).notNull(),
    ownerposition: varchar("owner_position", { length: 255 }),
    callcenterphone: varchar("callcenterphone", { length: 50 }),

    tags: json("tags").$type<string[]>().default([]),
    lat: varchar("lat", { length: 255 }),
    lng: varchar("lng", { length: 255 }),

    taxNumber: varchar("tax_number", { length: 255 }),
    taxExpireDate: date("tax_expire_date"),
    taxCertificate: varchar("tax_certificate", { length: 255 }),
    addhome: boolean("addhome").default(false),
    deliveryRadiusKm: int("delivery_radius_km").default(0),
    status: mysqlEnum("status", ["active", "inactive"]).default("active"),
    deliverystatus: mysqlEnum("delivery_status", ["delivered", "not_delivered"]).default("not_delivered"),

    operationStatus: mysqlEnum("operation_status", ["active", "inactive"]).default("inactive"),

    appBundleId: varchar("app_bundle_id", { length: 255 }).unique(),
    // Store identifiers used to pull download stats (Google Play package name / App Store numeric Apple ID)
    androidPackageName: varchar("android_package_name", { length: 255 }).unique(),
    appleAppId: varchar("apple_app_id", { length: 20 }).unique(),
    iosFirebaseProject: varchar("ios_firebase_project", { length: 50 }).notNull().default("third"),
    androidFirebaseProject: varchar("android_firebase_project", { length: 50 }).notNull().default("third"),

    /** Archived by the super admin ("delete"): hidden everywhere, its orders and payments are kept. */
    isDeleted: boolean("is_deleted").notNull().default(false),
    deletedAt: timestamp("deleted_at"),

    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
});