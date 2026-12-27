import {
    mysqlTable,
    varchar,
    char,
    timestamp,
    decimal,
    mysqlEnum,
    text,
    int,
    json,
    boolean,
    index
} from "drizzle-orm/mysql-core";
import { sql, relations } from "drizzle-orm";
import { restaurants } from "./restaurants";
import { food } from "./food";
import { users } from "../user/Users";
import { branches, coupons, discounts, offers } from "../../schema";
import { addresses } from "../user/address";
import { ORDER_SOURCES } from "../../../types/orderSources";
import { selectReasons } from "./selectReasons";
import { deliveryMen } from "./delivery_man";
import { shippingCompanies } from "./shippingCompany";

// ==========================================
// 1. جدول الطلبات (Orders Table)
// ==========================================
export const orders = mysqlTable("orders", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    orderNumber: varchar("order_number", { length: 20 }).notNull().unique(),
    idempotencyKey: varchar("idempotency_key", { length: 100 }).unique(),

    userId: char("user_id", { length: 36 })
        .references(() => users.id)
        .notNull(),

    restaurantId: char("restaurant_id", { length: 36 })
        .references(() => restaurants.id)
        .notNull(),

    branchId: char("branch_id", { length: 36 })
        .references(() => branches.id),

    addressId: char("address_id", { length: 36 })
        .references(() => addresses.id),

    zoneId: char("zone_id", { length: 36 }),

    // online_order_web | online_order_app | food_aggregator | food_aggregator_web | my_keeto | mykeeto_web | pos
    orderSource: mysqlEnum("order_source", ORDER_SOURCES).notNull(),

    paymentMethod: char("payment_method", { length: 36 }),

    orderType: mysqlEnum("order_type", ["delivery", "takeaway", "dine_in"]).default("delivery"),

    subtotal: decimal("subtotal", { precision: 10, scale: 2 }).notNull(),
    deliveryFee: decimal("delivery_fee", { precision: 10, scale: 2 }).default("0.00"),
    serviceFee: decimal("service_fee", { precision: 10, scale: 2 }).default("0.00"),
    appCommission: decimal("app_commission", { precision: 10, scale: 2 }).default("0.00"),
    visaCommission: decimal("visa_commission", { precision: 10, scale: 2 }).default("0.00"),

    // --- Discount & Coupon Fields ---
    discountId: char("discount_id", { length: 36 })
        .references(() => discounts.id, { onDelete: "set null" }),
    discountAmount: decimal("discount_amount", { precision: 10, scale: 2 }).default("0.00"),
    discountType: mysqlEnum("discount_type", ["percentage", "fixed_amount"]),
    discountValue: decimal("discount_value", { precision: 10, scale: 2 }),
    discountSource: mysqlEnum("discount_source", ["food_level", "restaurant_discount", "global_discount", "coupon", "first_order_discount", "manual"]),

    couponId: char("coupon_id", { length: 36 })
        .references(() => coupons.id, { onDelete: "set null" }),
    couponCode: varchar("coupon_code", { length: 50 }),

    firstOrderDiscountId: char("first_order_discount_id", { length: 36 }),
    // ---------------------------------

    // --- Tax Fields ---
    // taxAmount = sum of active "exclude" taxes (already added to totalAmount)
    taxAmount: decimal("tax_amount", { precision: 10, scale: 2 }).default("0.00").notNull(),
    // includedTaxAmount = tax already inside food prices ("include" taxes, display only)
    includedTaxAmount: decimal("included_tax_amount", { precision: 10, scale: 2 }).default("0.00").notNull(),
    taxDetails: json("tax_details").$type<any[]>(),

    totalAmount: decimal("total_amount", { precision: 10, scale: 2 }).notNull(),

    status: mysqlEnum("status", [
        "pending",
        "accepted",
        "preparing",
        "out_for_delivery",
        "delivered",
        "cancelled",
        "refund",
        "failed"
    ]).default("pending"),

    // Duration (in minutes) the restaurant expects to prepare the order
    durationOrderPreparing: int("duration_order_preparing").default(30),

    isPointsRedeemed: boolean("is_points_redeemed").default(false),
    redeemCode: varchar("redeem_code", { length: 10 }),
    redeemCodeExpiresAt: timestamp("redeem_code_expires_at"),

    cancelReasonId: char("cancel_reason_id", { length: 36 })
        .references(() => selectReasons.id),
    cancelReason: text("cancel_reason"),
    cancelReasonType: mysqlEnum("cancel_reason_type", ["user", "restaurant"]),

    note: text("note"),

    deliveryManId: char("delivery_man_id", { length: 36 })
        .references(() => deliveryMen.id),
    shippingCompanyId: char("shipping_company_id", { length: 36 })
        .references(() => shippingCompanies.id, { onDelete: "set null" }),

    // حالة الشحن والتوزيع التلقائي
    shippingStatus: mysqlEnum("shipping_status", [
        "pending_dispatch",
        "assigned",
        "picked_up",
        "delivered",
        "manual_required"
    ]).default("pending_dispatch"),

    // سبب الفشل في التوزيع التلقائي (في حالة تحولها لـ manual_required)
    shippingFailReason: mysqlEnum("shipping_fail_reason", [
        "no_company",
        "company_inactive",
        "out_of_zone",
        "no_courier",
        "max_attempts",
        "no_coordinates"
    ]),

    dispatchAttempts: int("dispatch_attempts").default(0).notNull(),

    dailyOrderNumber: int("daily_order_number"),

    rating: int("rating"),
    ratingComment: text("rating_comment"),

    // 🟢 2. حفظ لقطة ثابته من بيانات العنوان وقت الأوردر (Address Snapshot)
    shippingAddress: json("shipping_address").$type<{
        title?: string;
        street?: string;
        building?: string | null;
        floor?: string | null;
        apartment?: string | null;
        landmark?: string | null;
        location?: string | null;
        fulladdress?: string | null;
        lat?: number;
        lng?: number;
        phone?: string | null;
        addressZoneId?: string | null;
        restaurantZoneId?: string | null;
        addressZoneName?: string | null;
        addressZoneNameAr?: string | null;
    }>(),

    // 🟢 3. حفظ لقطة ثابته لبيانات الفرع وقت الأوردر (Branch Snapshot)
    branchSnapshot: json("branch_snapshot").$type<{
        id?: string;
        name: string;
        nameAr?: string | null;
        nameFr?: string | null;
        address: string;
        addressAr?: string | null;
        addressFr?: string | null;
        phone?: string | null;
        status?: string;
        zoneId?: string | null;
        zoneName?: string | null;
        zoneNameAr?: string | null;
        cityId?: string | null;
        cityName?: string | null;
        cityNameAr?: string | null;
    }>(),

    isDelayEmailSent: boolean("is_delay_email_sent").default(false),

    offerId: char("offer_id", { length: 36 })
        .references(() => offers.id, { onDelete: "set null" }),
    isBundle: boolean("is_bundle").default(false),

    // Unified payment gateway columns (supports Kashier, Paymob, and Geidea)
    paymentGateway: mysqlEnum("payment_gateway", ["kashier", "paymob", "geidea"]),
    paymentGatewayType: mysqlEnum("payment_gateway_type", ["SYSTEM", "CUSTOM"]),
    paymentOrderId: varchar("payment_order_id", { length: 150 }),        // رقم البوابة: Kashier orderId / Paymob order.id / Geidea orderId
    paymentTransactionId: varchar("payment_transaction_id", { length: 150 }), // رقم العملية: Kashier transactionId / Paymob id / Geidea transactionId
    paymentStatus: mysqlEnum("payment_status", ["pending_payment", "paid", "payment_failed"]),
    paymentFailureReason: text("payment_failure_reason"), // سبب آخر فشل لسرعة العرض في تفاصيل الأوردر
    paymentIssueNotifiedAt: timestamp("payment_issue_notified_at"),
    paymentIssueType: varchar("payment_issue_type", { length: 30 }),

    // Phase 1: Shipping timestamps for performance/reports
    shippingAssignedAt: timestamp("shipping_assigned_at"),
    pickedUpAt: timestamp("picked_up_at"),
    deliveredAt: timestamp("delivered_at"),
    cancelledAt: timestamp("cancelled_at"),

    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
    createdAt: timestamp("created_at").defaultNow(),
});

// ==========================================
// 2. جدول أصناف الأوردر (Order Items Table)
// ==========================================
export const orderItems = mysqlTable("order_items", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),

    orderId: char("order_id", { length: 36 })
        .references(() => orders.id, { onDelete: "cascade" })
        .notNull(),

    foodId: char("food_id", { length: 36 })
        .references(() => food.id)
        .notNull(),

    quantity: int("quantity").notNull(),

    basePrice: decimal("base_price", { precision: 10, scale: 2 }).notNull(),

    variationsPrice: decimal("variations_price", { precision: 10, scale: 2 }).default("0.00"),

    addonsPrice: decimal("addons_price", { precision: 10, scale: 2 }).default("0.00"),

    totalPrice: decimal("total_price", { precision: 10, scale: 2 }).notNull(),

    variations: json("variations"),

    addons: json("addons"),

    note: text("note"),

    // ── Weight-based item columns ──────────────────────────────────────────
    // NULL for unit-sold items. Populated when food.sold_by = 'weight'.
    // NOTE: basePrice already stores the per-weight_unit price snapshot for
    // weighted items (price per kg or per gm). No separate unit_price needed.
    /** Weight the customer originally requested (in food's weight_unit). */
    orderedWeight: decimal("ordered_weight", { precision: 10, scale: 3 }),
    /** Actual weight confirmed by the restaurant (copied from cart_items.final_weight). */
    finalWeight: decimal("final_weight", { precision: 10, scale: 3 }),
    /** Snapshot of food.weight_unit at order-creation time. */
    weightUnit: mysqlEnum("weight_unit", ["kg", "gm"]),
});

// ==========================================
// 3. Drizzle ORM Relations (للربط البرمجي)
// ==========================================
export const ordersRelations = relations(orders, ({ one, many }) => ({
    user: one(users, {
        fields: [orders.userId],
        references: [users.id],
    }),
    restaurant: one(restaurants, {
        fields: [orders.restaurantId],
        references: [restaurants.id],
    }),
    branch: one(branches, {
        fields: [orders.branchId],
        references: [branches.id],
    }),
    discount: one(discounts, {
        fields: [orders.discountId],
        references: [discounts.id],
    }),
    coupon: one(coupons, {
        fields: [orders.couponId],
        references: [coupons.id],
    }),
    items: many(orderItems),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
    order: one(orders, {
        fields: [orderItems.orderId],
        references: [orders.id],
    }),
    food: one(food, {
        fields: [orderItems.foodId],
        references: [food.id],
    }),
}));