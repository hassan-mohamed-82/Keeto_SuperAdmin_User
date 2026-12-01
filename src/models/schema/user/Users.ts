import { mysqlTable, varchar, text, timestamp, char, boolean, longtext, mysqlEnum, int } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";

export const users = mysqlTable("users", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    name: varchar("name", { length: 255 }).notNull(),
    photo: varchar("photo", { length: 500 }),
    
    // ⚠️ التعديل هنا: شيلنا notNull() عشان فيس بوك ممكن ميرجعش إيميل
    email: varchar("email", { length: 255 }).unique(), 
    
    // ⚠️ التعديل هنا: شيلنا notNull() عشان فيس بوك مش بيرجع رقم التليفون
    phone: varchar("phone", { length: 20 }),
    alternatePhone: varchar("alternate_phone", { length: 20 }), 
    
    fcmToken: text("fcm_token"),
    
    // ⚠️ التعديل هنا: شيلنا notNull() لأن تسجيل الفيس بوك ملوش باسورد
    password: varchar("password", { length: 255 }), 
    // أضف هذا السطر في تعريف جدول users في ملف schema.ts
    appleId: varchar("apple_id", { length: 255 }),
    // ✅ الحقل الجديد الخاص بالفيس بوك
    facebookId: varchar("facebook_id", { length: 255 }).unique(),

    googleId: varchar("google_id", { length: 255 }).unique(),
    deviceId: varchar("device_id", { length: 255 }),
    isVerified: boolean("is_verified").default(false),
    isProfileComplete: boolean("is_profile_complete").default(false),
    status: mysqlEnum("status", ["active", "blocked"]).default("active"),
    isDeleted: boolean("is_deleted").default(false),
    deletedAt: timestamp("deleted_at"),
    isGuest: boolean("is_guest").default(false).notNull(),
    authProvider: mysqlEnum("auth_provider", ["guest", "email", "google", "facebook", "apple", "phone_otp"]).default("email"),
    totalOrders: int("total_orders").default(0),
    // Last location used in the food aggregator (POST /restaurant-groups/by-location). NULL until first use.
    lat: varchar("lat", { length: 255 }),
    lng: varchar("lng", { length: 255 }),
    createdAt: timestamp("created_at").defaultNow(),
});