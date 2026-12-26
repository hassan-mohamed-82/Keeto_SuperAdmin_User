import { db } from "../../../models/connection";
import { restaurantSettings } from "../../../models/schema";
import { eq } from "drizzle-orm";
import { decryptSecret } from "../../../utils/encryption";
import { getActiveCustomGateway } from "../../../utils/getActiveCustomGateway";
import { getActivePlatformGateway } from "../../../utils/getActivePlatformGateway";

export type PaymobInquiryCreds = { apiKey?: string; secretKey?: string; source: "custom" | "platform" };

/**
 * بيرجع مفاتيح بايموب (decrypted) اللي نستخدمها في transaction inquiry للمطعم ده:
 * CUSTOM = مفاتيح المطعم، غير كده = مفاتيح المنصة.
 * ملف مستقل (من غير imports للـ cron أو الـ helpers) عشان نتجنب circular imports.
 */
export async function getPaymobInquiryCredentials(restaurantId: string): Promise<PaymobInquiryCreds | null> {
    const [settings] = await db
        .select({ paymentGatewayType: restaurantSettings.paymentGatewayType })
        .from(restaurantSettings)
        .where(eq(restaurantSettings.restaurantId, restaurantId))
        .limit(1);

    if (settings?.paymentGatewayType === "CUSTOM") {
        const activeGateway = await getActiveCustomGateway(restaurantId);
        if (activeGateway?.provider === "PAYMOB") {
            const raw = activeGateway.record.credentials as any;
            const apiKey = raw?.apiKey ? decryptSecret(raw.apiKey) : undefined;
            const secretKey = raw?.secretKey ? decryptSecret(raw.secretKey) : undefined;
            if (apiKey || secretKey) return { apiKey, secretKey, source: "custom" };
        }
        return null;
    }

    const platform = await getActivePlatformGateway();
    if (platform?.provider === "PAYMOB") {
        const { apiKey, secretKey } = platform.credentials;
        if (apiKey || secretKey) return { apiKey, secretKey, source: "platform" };
    }
    return null;
}
