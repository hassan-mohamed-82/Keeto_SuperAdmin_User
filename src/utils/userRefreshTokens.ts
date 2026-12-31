import crypto from "crypto";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../models/connection";
import { userRefreshTokens } from "../models/schema";
import { UnauthorizedError } from "../Errors";

const DAY_MS = 24 * 60 * 60 * 1000;
// Longer than the 30d access token, and renewed on every refresh
const REFRESH_TOKEN_TTL_MS = 90 * DAY_MS;
// Two requests may refresh with the same token at the same moment
const ROTATION_GRACE_MS = 30 * 1000;
// Rotated tokens are kept this long to detect reuse, then pruned
const ROTATED_RETENTION_MS = DAY_MS;

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

export const invalidRefreshToken = () =>
    new UnauthorizedError("Session expired, please log in again", { code: "REFRESH_TOKEN_INVALID" });

type RefreshTokenRow = typeof userRefreshTokens.$inferSelect;
// Social and guest accounts have no password
type RefreshUser = { id: string; password?: string | null };

export async function issueRefreshToken(
    user: RefreshUser,
    restaurantId?: string | null,
    familyId: string = uuidv4()
): Promise<string> {
    const token = crypto.randomBytes(48).toString("base64url");

    await db.insert(userRefreshTokens).values({
        id: uuidv4(),
        userId: user.id,
        familyId,
        tokenHash: sha256(token),
        passwordFingerprint: sha256(user.password ?? ""),
        restaurantId: restaurantId || null,
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    });

    return token;
}

// For login flows: a failure here (e.g. table not migrated yet) must not block the login
export async function tryIssueRefreshToken(
    user: RefreshUser,
    restaurantId?: string | null
): Promise<string | null> {
    try {
        return await issueRefreshToken(user, restaurantId);
    } catch (error) {
        console.error("⚠️ Failed to issue user refresh token:", error);
        return null;
    }
}

// Returns the stored row if the token may be used, otherwise throws 401
export async function findUsableRefreshToken(token: unknown): Promise<RefreshTokenRow> {
    if (typeof token !== "string" || !token) throw invalidRefreshToken();

    const [row] = await db
        .select()
        .from(userRefreshTokens)
        .where(eq(userRefreshTokens.tokenHash, sha256(token)))
        .limit(1);

    if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) throw invalidRefreshToken();

    if (row.rotatedAt && Date.now() - row.rotatedAt.getTime() > ROTATION_GRACE_MS) {
        // An already replaced token came back: treat it as stolen and end the whole session
        await revokeFamily(row.familyId);
        throw invalidRefreshToken();
    }

    return row;
}

export async function rotateRefreshToken(row: RefreshTokenRow, user: RefreshUser): Promise<string> {
    if (row.passwordFingerprint !== sha256(user.password ?? "")) {
        await revokeFamily(row.familyId);
        throw invalidRefreshToken();
    }

    const token = await issueRefreshToken(user, row.restaurantId, row.familyId);
    const now = Date.now();

    // Keep the first rotation time, so reuse inside the grace period cannot extend it
    await db.update(userRefreshTokens)
        .set({ rotatedAt: new Date(now) })
        .where(and(eq(userRefreshTokens.id, row.id), isNull(userRefreshTokens.rotatedAt)));

    await db.delete(userRefreshTokens).where(and(
        eq(userRefreshTokens.userId, user.id),
        or(
            lt(userRefreshTokens.expiresAt, new Date(now)),
            lt(userRefreshTokens.rotatedAt, new Date(now - ROTATED_RETENTION_MS)),
        ),
    ));

    return token;
}

async function revokeFamily(familyId: string) {
    await db.update(userRefreshTokens)
        .set({ revokedAt: new Date() })
        .where(eq(userRefreshTokens.familyId, familyId));
}

// Logout: ends only the session this token belongs to
export async function revokeSession(token: unknown) {
    if (typeof token !== "string" || !token) return;

    const [row] = await db
        .select({ familyId: userRefreshTokens.familyId })
        .from(userRefreshTokens)
        .where(eq(userRefreshTokens.tokenHash, sha256(token)))
        .limit(1);

    if (row) await revokeFamily(row.familyId);
}
