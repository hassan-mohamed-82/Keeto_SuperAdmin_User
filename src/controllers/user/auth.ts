import { Request, Response } from "express";
import { db } from "../../models/connection";
import { users, emailVerifications, restaurant_users, restaurants } from "../../models/schema";
import { eq, and } from "drizzle-orm";
import bcrypt from "bcrypt";
import { v4 as uuidv4 } from "uuid";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors/NotFound";
import { generateUserToken, generateGuestToken } from "../../utils/jwt";
import {
    tryIssueRefreshToken,
    findUsableRefreshToken,
    rotateRefreshToken,
    revokeSession,
    invalidRefreshToken,
} from "../../utils/userRefreshTokens";
import { sendEmail } from "../../utils/sendEmails";
import { getEmailRetryAfter, recordEmailSend } from "../../utils/emailThrottle";
import { AppError } from "../../Errors/appError";
import { StatusCodes } from "http-status-codes";
import { getVerifyEmailPage } from "../../utils/verifyEmailPages";
import { countries, cities, zones } from "../../models/schema";
const generateOTP = (length: number = 6): string => {
    let otp = "";
    for (let i = 0; i < length; i++) {
        otp += Math.floor(Math.random() * 10).toString();
    }
    return otp;
};


// ===================================
// 1. Signup
// ===================================
export const signup = async (req: Request, res: Response) => {
    const { name, email, phone, alternatePhone, password, photo, restaurantId, deviceId } = req.body;
    const resolvedAlternatePhone = alternatePhone || null;

    if (!name || !email || !phone || !password) {
        throw new BadRequest("Please provide all required fields");
    }

    const [existingUser] = await db.select().from(users).where(eq(users.email, email)).limit(1);

    if (existingUser?.isVerified) {
        throw new BadRequest("Email is already registered");
    }

    // 🛡️ Per-address throttle: stops flooding one inbox / burning the SMTP quota
    const retryAfter = getEmailRetryAfter(email);
    if (retryAfter > 0) {
        res.setHeader("Retry-After", String(retryAfter));
        throw new AppError(
            `A verification email was sent recently. Please try again in ${retryAfter} seconds.`,
            StatusCodes.TOO_MANY_REQUESTS
        );
    }

    // 🔥 always use same userId logic
    const userId = existingUser ? existingUser.id : uuidv4();

    // استدعاء الرابط من البيئة، وإذا لم يوجد نستخدم لوكال هوست كاحتياط
    const baseUrl = process.env.BASE_URL || "http://localhost:3000";
    const token = uuidv4();
    const verifyLink = `${baseUrl}/api/user/auth/verify-email?token=${token}`;

    // Only hash for new accounts — an existing unverified account keeps its data
    const hashedPassword = existingUser ? null : await bcrypt.hash(password, 10);

    await db.transaction(async (tx) => {

        if (existingUser) {
            // 🛡️ Unverified account already exists: do NOT overwrite its name/password/phone
            // (anyone knowing the email could otherwise hijack it). Just issue a fresh link.
            // The owner can use "forgot password" if they no longer know the password.

            // delete old tokens
            await tx.delete(emailVerifications).where(
                and(
                    eq(emailVerifications.userId, userId),
                    eq(emailVerifications.purpose, "verify_email")
                )
            );

        } else {
            await tx.insert(users).values({
                id: userId,
                name,
                email,
                phone: phone.trim(),
                alternatePhone: resolvedAlternatePhone ? resolvedAlternatePhone.trim() : null,
                password: hashedPassword!,
                photo,
                deviceId: deviceId ? String(deviceId).trim() : null,
                isVerified: false,
                isProfileComplete: !(email && email.endsWith("@privaterelay.appleid.com"))
            });
        }

        // if (restaurantId) {
        //     const [existingLink] = await tx.select().from(restaurant_users)
        //         .where(and(eq(restaurant_users.restaurantId, restaurantId), eq(restaurant_users.userId, userId)))
        //         .limit(1);
        //     if (!existingLink) {
        //         await tx.insert(restaurant_users).values({ restaurantId, userId });
        //     }
        // }



        // ✅ تحسين: إضافة مباشرة مع تجاهل التكرار لتوفير الـ Query
        if (restaurantId) {
            await tx.insert(restaurant_users)
                .ignore()
                .values({ restaurantId, userId });
        }

        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

        await tx.insert(emailVerifications).values({
            id: uuidv4(),
            userId,
            code: token,
            purpose: "verify_email",
            expiresAt
        });
    });

    recordEmailSend(email);
    try {
        await sendEmail({
            to: email,
            subject: "Verify Your Keeto Account",
            html: `
<!DOCTYPE html>
<html>
<body style="margin:0; padding:0; background:#f4f6f8; font-family:Arial;">

  <table width="100%" style="padding:20px;">
    <tr>
      <td align="center">

        <table width="420" style="background:#fff; padding:30px; border-radius:12px;">

          <tr>
            <td align="center">
              <h1 style="color:#ff6b00;">🍔 Keeto</h1>
            </td>
          </tr>

          <tr>
            <td align="center">
              <h2 style="color:#333;">Verify Your Email</h2>
              <p style="color:#666;">Hi <b>${name}</b>, click below to activate your account.</p>
            </td>
          </tr>

          <tr>
            <td align="center" style="padding:25px;">
              <a href="${verifyLink}" style="
                background:#ff6b00;
                color:#fff;
                padding:14px 24px;
                text-decoration:none;
                border-radius:8px;
                font-weight:bold;
                display:inline-block;
              ">
                ✅ Verify Account
              </a>
            </td>
          </tr>

          <tr>
            <td align="center">
              <p style="font-size:12px; color:#999;">
                Or copy link:<br/>
                <a href="${verifyLink}" style="color:#ff6b00;">${verifyLink}</a>
              </p>
            </td>
          </tr>

        </table>

      </td>
    </tr>
  </table>

</body>
</html>
            `
        });
    } catch (emailErr) {
        console.error("⚠️ Failed to send verification email:", emailErr);
    }

    if (existingUser) {
        return SuccessResponse(res, {
            message: "This email is already registered but not verified. We've sent a new verification link to your email.",
            data: {
                isProfileComplete: existingUser.isProfileComplete
            }
        }, 200);
    }

    const isProfileComplete = !(email && email.endsWith("@privaterelay.appleid.com"));
    return SuccessResponse(res, {
        message: "Account created successfully. Please check your email.",
        data: {
            isProfileComplete
        }
    }, 201);
};
// ===================================
// 2. Verify Email
// ===================================
export const verifyEmail = async (req: Request, res: Response) => {
    const { token } = req.query;

    // إنشاء نصوص HTML المنسقة باستخدام الدالة المساعدة
    const successHTML = getVerifyEmailPage("success");
    const errorHTML = getVerifyEmailPage("error");

    if (!token) {
        return res.status(400).send(errorHTML);
    }

    try {
        const [record] = await db.select().from(emailVerifications)
            .where(
                and(
                    eq(emailVerifications.code, String(token)),
                    eq(emailVerifications.purpose, "verify_email")
                )
            )
            .limit(1);

        if (!record) {
            return res.status(400).send(errorHTML);
        }

        if (new Date() > new Date(record.expiresAt)) {
            return res.status(400).send(errorHTML);
        }

        await db.transaction(async (tx) => {
            await tx.update(users)
                .set({ isVerified: true })
                .where(eq(users.id, record.userId));

            await tx.delete(emailVerifications)
                .where(eq(emailVerifications.id, record.id));
        });

        // إرسال صفحة النجاح بتصميمها الجديد!
        return res.send(successHTML);

    } catch (error) {
        console.error("Verification Error:", error);
        // إذا فشلت قاعدة البيانات، أرسل واجهة الخطأ بدلاً من توقف التطبيق عن العمل
        return res.status(500).send(errorHTML);
    }
};

// ===================================
// 3. Login
// ===================================
export const login = async (req: Request, res: Response) => {
    const { email, password, restaurantId, deviceId } = req.body;

    if (!email || !password) throw new BadRequest("Email and password are required");

    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user) throw new BadRequest("Invalid credentials");

    if (!user.isVerified) {
        throw new BadRequest("Please verify your email before logging in");
    }

    const isMatch = await bcrypt.compare(password, user.password!);
    if (!isMatch) throw new BadRequest("Invalid credentials");

    if (user.status === "blocked") {
        throw new BadRequest("Your account has been blocked. Please contact support.");
    }

    if (user.deletedAt) {
        throw new BadRequest("Your account has been deleted. Please contact support.");
    }

    // 🔗 ربط المستخدم بالمطعم (يتأكد من عدم التكرار حتى لليوزرز القدامى)
    if (restaurantId) {
        const existingLink = await db.select().from(restaurant_users)
            .where(and(eq(restaurant_users.restaurantId, restaurantId), eq(restaurant_users.userId, user.id)))
            .limit(1);

        if (existingLink.length === 0) {
            await db.insert(restaurant_users).values({ restaurantId, userId: user.id });
        }
    }

    // 📱 تحديث الـ deviceId للمستخدم في حالة إرساله
    if (deviceId && typeof deviceId === "string" && deviceId.trim()) {
        await db.update(users).set({ deviceId: deviceId.trim() }).where(eq(users.id, user.id));
        user.deviceId = deviceId.trim();
    }

    const token = generateUserToken({ id: user.id, name: user.name, restaurantId });
    const refreshToken = await tryIssueRefreshToken(user, restaurantId);

    // For older users where DB default might be false, fallback to checking email
    const isProfileComplete = user.isProfileComplete || !(user.email && user.email.endsWith("@privaterelay.appleid.com"));

    if (!user.isProfileComplete && isProfileComplete) {
        await db.update(users).set({ isProfileComplete: true }).where(eq(users.id, user.id));
    }

    return SuccessResponse(res, {
        message: "Login successful",
        data: {
            token,
            refreshToken,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                isProfileComplete
            }
        }
    });
};
// ===================================
// 4. Forgot Password
// ===================================
export const forgotPassword = async (req: Request, res: Response) => {
    const { email } = req.body;
    if (!email) throw new BadRequest("Email is required");

    const genericMessage = "If this email is registered, a password reset code has been sent.";

    // 🛡️ Per-address throttle. Answer with the same generic message so the response
    // never reveals whether the email is registered.
    if (getEmailRetryAfter(email) > 0) {
        return SuccessResponse(res, { message: genericMessage });
    }

    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user) {
        return SuccessResponse(res, { message: genericMessage });
    }

    const code = generateOTP();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // صالح لمدة 15 دقيقة

    await db.transaction(async (tx) => {
        // مسح أي كود قديم للريست
        await tx.delete(emailVerifications).where(
            and(eq(emailVerifications.userId, user.id), eq(emailVerifications.purpose, "reset_password"))
        );

        await tx.insert(emailVerifications).values({
            id: uuidv4(),
            userId: user.id,
            code,
            purpose: "reset_password",
            expiresAt
        });
    });

    recordEmailSend(email);
    try {
        await sendEmail({
            to: email,
            subject: "Password Reset Code (Keeto)",
            html: `<h1>Hello ${user.name}</h1><p>Your password reset code is: <b>${code}</b></p><p>It will expire in 15 minutes.</p>`
        });
    } catch (emailErr) {
        console.error("⚠️ Failed to send reset email but code was saved:", emailErr);
    }

    return SuccessResponse(res, { message: genericMessage });
};

// ===================================
// 5. Verify Reset Code
// ===================================
export const verifyResetCode = async (req: Request, res: Response) => {
    const { email, code } = req.body;
    if (!email || !code) throw new BadRequest("Email and code are required");

    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user) throw new BadRequest("Invalid request");

    const [record] = await db.select().from(emailVerifications).where(
        and(eq(emailVerifications.userId, user.id), eq(emailVerifications.code, code), eq(emailVerifications.purpose, "reset_password"))
    ).limit(1);

    if (!record) throw new BadRequest("Invalid code");
    if (new Date() > new Date(record.expiresAt)) throw new BadRequest("Code has expired");

    return SuccessResponse(res, { message: "Code verified. You can now reset your password." });
};

// ===================================
// 6. Reset Password
// ===================================
export const resetPassword = async (req: Request, res: Response) => {
    const { email, code, newPassword } = req.body;
    if (!email || !code || !newPassword) throw new BadRequest("Email, code, and new password are required");

    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!user) throw new BadRequest("Invalid request");

    const [record] = await db.select().from(emailVerifications).where(
        and(eq(emailVerifications.userId, user.id), eq(emailVerifications.code, code), eq(emailVerifications.purpose, "reset_password"))
    ).limit(1);

    if (!record) throw new BadRequest("Invalid code");
    if (new Date() > new Date(record.expiresAt)) throw new BadRequest("Code has expired");

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await db.transaction(async (tx) => {
        await tx.update(users).set({ password: hashedPassword }).where(eq(users.id, user.id));
        await tx.delete(emailVerifications).where(eq(emailVerifications.id, record.id));
    });

    return SuccessResponse(res, { message: "Password has been reset successfully. You can now login." });
};


// ===================================
// 7. Guest Session (Shadow User)
// ===================================
export const initGuestSession = async (req: Request, res: Response) => {
    const { restaurantId, deviceId } = req.body;

    const guestId = uuidv4();

    // Create shadow user row — minimal data, no email/password
    await db.insert(users).values({
        id: guestId,
        name: "Guest",
        deviceId: deviceId ? String(deviceId).trim() : null,
        isGuest: true,
        authProvider: "guest",
        isVerified: false,
        status: "active",
        isDeleted: false,
    } as any);

    // Optionally link guest to restaurant
    if (restaurantId) {
        const [restaurantExists] = await db
            .select({ id: restaurants.id })
            .from(restaurants)
            .where(eq(restaurants.id, restaurantId))
            .limit(1);

        if (restaurantExists) {
            await db.insert(restaurant_users).ignore().values({ restaurantId, userId: guestId });
        }
    }

    const guestToken = generateGuestToken({ id: guestId, restaurantId: restaurantId || null });
    const refreshToken = await tryIssueRefreshToken({ id: guestId }, restaurantId);

    return SuccessResponse(res, {
        message: "Guest session initialized successfully.",
        data: {
            guestToken,
            refreshToken,
            guestId,
            expiresIn: "30d",
        },
    }, 201);
};

// ===================================
// 8. Refresh: swaps the refresh token for a new access + refresh pair
// ===================================
export const refresh = async (req: Request, res: Response) => {
    const stored = await findUsableRefreshToken(req.body?.refreshToken);

    const [user] = await db.select().from(users).where(eq(users.id, stored.userId)).limit(1);

    if (!user || user.status === "blocked" || user.isDeleted || user.deletedAt) {
        throw invalidRefreshToken();
    }

    const refreshToken = await rotateRefreshToken(stored, user);
    const token = user.isGuest
        ? generateGuestToken({ id: user.id, restaurantId: stored.restaurantId })
        : generateUserToken({ id: user.id, name: user.name, restaurantId: stored.restaurantId });

    return SuccessResponse(res, {
        message: "Token refreshed successfully",
        data: { token, refreshToken }
    });
};

// ===================================
// 9. Logout (works even if the access token already expired)
// ===================================
export const logout = async (req: Request, res: Response) => {
    await revokeSession(req.body?.refreshToken);

    return SuccessResponse(res, { message: "Logged out successfully" });
};
