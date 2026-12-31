import { mysqlTable, char, datetime, uniqueIndex, index } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { users } from "./Users";

// datetime (not timestamp): drizzle writes UTC, and the DB session timezone must not shift it
export const userRefreshTokens = mysqlTable("user_refresh_tokens", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    userId: char("user_id", { length: 36 })
        .references(() => users.id, { onDelete: "cascade" }).notNull(),
    // One login = one family; every rotation stays in the same family
    familyId: char("family_id", { length: 36 }).notNull(),
    // SHA-256 of the refresh token; the raw token is never stored
    tokenHash: char("token_hash", { length: 64 }).notNull(),
    // SHA-256 of the user's password hash at login: any password change ends the session
    passwordFingerprint: char("password_fingerprint", { length: 64 }).notNull(),
    // Carried into every refreshed access token
    restaurantId: char("restaurant_id", { length: 36 }),
    expiresAt: datetime("expires_at").notNull(),
    rotatedAt: datetime("rotated_at"),
    revokedAt: datetime("revoked_at"),
}, (t) => ({
    uniqHash: uniqueIndex("unique_user_refresh_token_hash").on(t.tokenHash),
    userIdx: index("idx_user_refresh_tokens_user").on(t.userId),
    familyIdx: index("idx_user_refresh_tokens_family").on(t.familyId),
}));
