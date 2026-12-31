// controllers/user/ProfileController.ts
import { Request, Response } from "express";
import { db } from "../../models/connection";
import { cities, countries, orders, users, userWallets, zones, userRestaurantPoints, restaurants, addresses } from "../../models/schema";
import { eq, sql, and, isNotNull, ne, or, isNull } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound, UnauthorizedError } from "../../Errors";
import bcrypt from "bcrypt";
import { tryIssueRefreshToken } from "../../utils/userRefreshTokens";

export const getProfile = async (req: Request | any, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");
    const userId = req.user?.id || req.user?._id;
    const restaurantId = req.query?.restaurantId as string | undefined;

    // 1. Fetch User Profile Info
    const [userInfo] = await db
        .select({
            id: users.id,
            name: users.name,
            email: users.email,
            phone: users.phone,
            alternatePhone: users.alternatePhone,
            photo: users.photo,
            isVerified: users.isVerified,
            isProfileComplete: users.isProfileComplete,
            isGuest: users.isGuest,
            createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

    if (!userInfo) {
        throw new NotFound("User not found");
    }

    // 2. Fetch All Addresses for this User
    const userAddresses = await db
        .select({
            id: addresses.id,
            zoneId: addresses.zoneId,
            type: addresses.type,
            title: addresses.title,
            lat: addresses.lat,
            lng: addresses.lng,
            street: addresses.street,
            number: addresses.number,
            floor: addresses.floor,
            apartment: addresses.apartment,
            landmark: addresses.landmark,
            location: addresses.location,
            fulladdress: addresses.fulladdress,
            zone: {
                id: zones.id,
                name: zones.name,
                nameAr: zones.nameAr,
                nameFr: zones.nameFr,
                displayName: zones.displayName,
                displayNameAr: zones.displayNameAr,
                displayNameFr: zones.displayNameFr,
            },
            city: {
                id: cities.id,
                name: cities.name,
                nameAr: cities.nameAr,
                nameFr: cities.nameFr,
            }
        })
        .from(addresses)
        .leftJoin(zones, eq(addresses.zoneId, zones.id))
        .leftJoin(cities, eq(zones.cityId, cities.id))
        .where(eq(addresses.userId, userId));

    // 🟢 2.1 Check which addresses are linked to existing orders
    // Cash orders have paymentStatus = NULL or 'pending_payment'; visa orders have 'paid'
    // Only 'payment_failed' means a real failed online payment — exclude that
    const orderConditions = [
        eq(orders.userId, userId),
        isNotNull(orders.addressId),
        ne(orders.status, "failed"),
        or(
            isNull(orders.paymentStatus),
            eq(orders.paymentStatus, "pending_payment"),
            eq(orders.paymentStatus, "paid"),
        ),
    ];
    if (restaurantId && restaurantId.trim() !== "") {
        orderConditions.push(eq(orders.restaurantId, restaurantId.trim()));
    }

    const orderAddressRows = await db
        .select({ addressId: orders.addressId })
        .from(orders)
        .where(and(...orderConditions));

    const usedAddressIds = new Set(orderAddressRows.map((o) => o.addressId));

    const formattedAddresses = userAddresses.map((addr) => ({
        ...addr,
        isRelatedToOrder: usedAddressIds.has(addr.id),
        // hasOrders: usedAddressIds.has(addr.id),
    }));

    // 3. Fetch Orders Count (scoped to a restaurant if restaurantId query param is provided)
    // Cash orders → paymentStatus IS NULL or 'pending_payment'
    // Visa orders  → paymentStatus = 'paid'
    // Only 'payment_failed' means a real failed online payment — exclude that
    const ordersCountCondition = and(
        eq(orders.userId, userId),
        ne(orders.status, "failed"),
        or(
            isNull(orders.paymentStatus),
            eq(orders.paymentStatus, "pending_payment"),
            eq(orders.paymentStatus, "paid"),
        ),
        restaurantId ? eq(orders.restaurantId, restaurantId) : undefined
    );

    const [ordersCount] = await db
        .select({ count: sql`COUNT(*)` })
        .from(orders)
        .where(ordersCountCondition);

    // 4. Fetch User Wallet Balance
    const [wallet] = await db
        .select({
            balance: userWallets.balance,
        })
        .from(userWallets)
        .where(eq(userWallets.userId, userId))
        .limit(1);

    // 5. Fetch Restaurant Call Center Phone if restaurantId is provided
    let callcenterphone: string | null = null;
    if (restaurantId && restaurantId.trim() !== "") {
        const [rest] = await db
            .select({ callcenterphone: restaurants.callcenterphone })
            .from(restaurants)
            .where(eq(restaurants.id, restaurantId.trim()))
            .limit(1);
        if (rest) {
            callcenterphone = rest.callcenterphone || null;
        }
    }

    const isProfileComplete = userInfo.isProfileComplete || !(userInfo.email && userInfo.email.endsWith("@privaterelay.appleid.com"));

    return SuccessResponse(res, {
        data: {
            user: {
                id: userInfo.id,
                name: userInfo.name,
                email: userInfo.email,
                phone: userInfo.phone,
                photo: userInfo.photo,
                alternatePhone: userInfo.alternatePhone,
                isVerified: userInfo.isVerified,
                createdAt: userInfo.createdAt,
                isProfileComplete,
                isGuest: userInfo.isGuest,
                callcenterphone,
                addresses: formattedAddresses, // 🟢 إرجاع العناوين المنسقة مع flags الاستخدام
            },
            walletBalance: wallet?.balance || "0.00",
            ordersCount: Number(ordersCount?.count || 0),
        },
    });
};
// ==========================================
// Get User Points for a Specific Restaurant
// ==========================================
export const getRestaurantPoints = async (req: Request | any, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");
    const userId = req.user?.id || req.user?._id;
    const { restaurantId } = req.params;

    if (!restaurantId) throw new BadRequest("restaurantId is required");

    const [pointsRecord] = await db
        .select({
            restaurantId: userRestaurantPoints.restaurantId,
            restaurantName: restaurants.name,
            points: userRestaurantPoints.points,
            updatedAt: userRestaurantPoints.updatedAt,
        })
        .from(userRestaurantPoints)
        .leftJoin(restaurants, eq(restaurants.id, userRestaurantPoints.restaurantId))
        .where(
            and(
                eq(userRestaurantPoints.userId, userId),
                eq(userRestaurantPoints.restaurantId, restaurantId)
            )
        )
        .limit(1);

    return SuccessResponse(res, {
        data: {
            restaurantId,
            restaurantName: pointsRecord?.restaurantName || null,
            points: pointsRecord?.points || 0,
            updatedAt: pointsRecord?.updatedAt || null,
        }
    });
};

export const updateProfile = async (req: Request | any, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");
    const userId = req.user?.id || req.user?._id;
    const { name, phone, email, photo, alternatePhone, alternativePhone } = req.body;
    const resolvedAlternatePhone = alternatePhone !== undefined ? alternatePhone : alternativePhone;

    const isProfileComplete = !(email && email.endsWith("@privaterelay.appleid.com"));

    await db.update(users)
        .set({
            ...(name !== undefined && { name }),
            ...(phone !== undefined && { phone: phone ? phone.trim() : null }),
            ...(email !== undefined && { email }),
            ...(photo !== undefined && { photo }),
            ...(resolvedAlternatePhone !== undefined && { alternatePhone: resolvedAlternatePhone ? resolvedAlternatePhone.trim() : null }),
            isProfileComplete
        })
        .where(eq(users.id, userId));

    return SuccessResponse(res, { message: "Profile updated successfully", data: { isProfileComplete } });
};


export const changepassword = async (req: Request | any, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");
    const userId = req.user?.id || req.user?._id;
    const { oldPassword, newPassword } = req.body;

    if (!userId) {
        throw new UnauthorizedError("Unauthorized");
    }

    if (!oldPassword || !newPassword) {
        throw new BadRequest("Old password and new password are required");
    }

    const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

    if (!user) {
        throw new NotFound("Admin profile not found");
    }

    if (!user.password) {
        throw new BadRequest("Cannot change password for this account");
    }
    const passwordMatch = await bcrypt.compare(oldPassword, user.password);
    if (!passwordMatch) {
        throw new BadRequest("Invalid old password");
    }
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);
    await db
        .update(users)
        .set({ password: hashedPassword })
        .where(eq(users.id, userId));

    // Old refresh tokens stop working with the new password, so this device gets a new one
    const refreshToken = await tryIssueRefreshToken(
        { id: userId, password: hashedPassword },
        req.user.restaurantId
    );

    return SuccessResponse(res, { message: "Password changed successfully", data: { refreshToken } });
};

// ==========================================
// Delete Account (Soft Delete)
// ==========================================
export const deleteAccount = async (req: Request | any, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");
    const userId = req.user?.id || req.user?._id;

    if (!userId) {
        throw new UnauthorizedError("Unauthorized");
    }

    const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

    if (!user) {
        throw new NotFound("User not found");
    }

    if (user.isDeleted) {
        throw new BadRequest("Account is already deleted");
    }

    // Soft delete the user
    await db.update(users)
        .set({
            isDeleted: true,
            deletedAt: new Date()
        })
        .where(eq(users.id, userId));

    return SuccessResponse(res, { message: "Account deleted successfully" });
};