import cron from "node-cron";
import { db } from "../models/connection";
import { orders, restaurantSettings } from "../models/schema";
import { and, desc, eq, gte, lte, or } from "drizzle-orm";
import { decryptSecret } from "../utils/encryption";
import { getActiveCustomGateway } from "../utils/getActiveCustomGateway";
import { getActivePlatformGateway } from "../utils/getActivePlatformGateway";
import { PaymobService } from "./payments/paymob/paymob.service";
import { confirmOrderPayment } from "../helpers/orderPaymentConfirmation";

/**
 * Paymob reconciliation: safety net لما الـ webhook ميوصلش أو يترفض (HMAC / amount / credentials).
 * بيسأل بايموب مباشرة (transaction inquiry) عن الأوردرات المعلّقة، ولو العملية ناجحة
 * بيأكد الدفع بنفس confirmOrderPayment اللي بيستخدمه الـ webhook (idempotent).
 *
 * مقصود: بيأكد "paid" بس. مبيعلّمش أوردر "failed" من الـ inquiry لأن العميل ممكن يعيد المحاولة
 * على نفس جلسة بايموب.
 */

const SYNC_WINDOW_HOURS = Number(process.env.PAYMOB_SYNC_WINDOW_HOURS ?? 48);
const SYNC_BATCH_LIMIT = Number(process.env.PAYMOB_SYNC_BATCH_LIMIT ?? 20);

export interface PaymobSyncDiagnostic {
    orderId: string;
    orderNumber: string;
    credsSource?: "custom" | "platform";
    paymobSuccess?: boolean;
    paymobPending?: boolean;
    amountCents?: number;
    expectedCents?: number;
    outcome: "confirmed" | "not_paid" | "no_transaction" | "no_credentials" | "amount_mismatch" | "error";
    error?: string;
}

type PaymobInquiryCreds = { apiKey?: string; secretKey?: string; source: "custom" | "platform" };

async function getPaymobInquiryCredentials(restaurantId: string): Promise<PaymobInquiryCreds | null> {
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

export async function syncSinglePaymobOrder(
    order: typeof orders.$inferSelect,
    diagnostics?: PaymobSyncDiagnostic[]
): Promise<boolean> {
    const diag: PaymobSyncDiagnostic = {
        orderId: order.id,
        orderNumber: order.orderNumber,
        outcome: "error",
    };
    const finish = (confirmed: boolean) => {
        diagnostics?.push(diag);
        return confirmed;
    };

    try {
        const creds = await getPaymobInquiryCredentials(order.restaurantId);
        if (!creds) {
            diag.outcome = "no_credentials";
            return finish(false);
        }
        diag.credsSource = creds.source;

        const tx = await PaymobService.inquireTransaction(creds, {
            paymobOrderId: order.paymentOrderId || undefined,
            merchantOrderId: order.id,
        });

        if (!tx) {
            diag.outcome = "no_transaction";
            return finish(false);
        }

        const isTrue = (v: unknown) => v === true || v === "true";
        const success = isTrue(tx.success);
        const pending = isTrue(tx.pending);
        diag.paymobSuccess = success;
        diag.paymobPending = pending;

        if (!success || pending || isTrue(tx.is_voided) || isTrue(tx.is_refunded)) {
            diag.outcome = "not_paid";
            return finish(false);
        }

        // نفس فحص المبلغ في الـ webhook: مانأكدش دفع بمبلغ مختلف عن إجمالي الأوردر.
        const amountCents = tx.amount_cents !== undefined ? Number(tx.amount_cents) : undefined;
        const expectedCents = Math.round(parseFloat(order.totalAmount as string) * 100);
        diag.amountCents = amountCents;
        diag.expectedCents = expectedCents;
        if (amountCents !== undefined && amountCents !== expectedCents) {
            diag.outcome = "amount_mismatch";
            console.error(
                `[PaymobSync] Amount mismatch for order ${order.orderNumber}: Paymob ${amountCents} cents vs expected ${expectedCents}. Needs manual review.`
            );
            return finish(false);
        }

        await confirmOrderPayment({
            orderId: order.id,
            gateway: "paymob",
            transactionId: tx.id !== undefined ? String(tx.id) : undefined,
            gatewayOrderId: String(tx.order?.id ?? order.paymentOrderId ?? "") || undefined,
            rawPayload: tx,
        });

        diag.outcome = "confirmed";
        console.log(`[PaymobSync] Order ${order.orderNumber} confirmed as PAID via reconcile. Tx: ${tx.id}`);
        return finish(true);
    } catch (err: any) {
        diag.outcome = "error";
        diag.error = err?.message || String(err);
        console.error(`[PaymobSync] Error checking order ${order.orderNumber} (${order.id}):`, diag.error);
        return finish(false);
    }
}

/** On-demand: بيُستدعى مثلًا من redirect العميل بعد الدفع. */
export async function syncPaymobOrderByOrderId(orderId: string): Promise<boolean> {
    try {
        const [order] = await db
            .select()
            .from(orders)
            .where(or(eq(orders.id, orderId), eq(orders.paymentOrderId, orderId)))
            .limit(1);

        if (!order) return false;
        if (order.paymentStatus === "paid") return true;
        if (order.paymentGateway !== "paymob" || order.paymentStatus !== "pending_payment") return false;

        return await syncSinglePaymobOrder(order);
    } catch (err) {
        console.error(`[PaymobSync] syncPaymobOrderByOrderId failed for ${orderId}:`, err);
        return false;
    }
}

export async function runPaymobOrderSync(): Promise<{
    checked: number;
    confirmed: number;
    diagnostics: PaymobSyncDiagnostic[];
}> {
    const now = Date.now();
    const diagnostics: PaymobSyncDiagnostic[] = [];
    let confirmed = 0;

    try {
        const pendingOrders = await db
            .select()
            .from(orders)
            .where(
                and(
                    eq(orders.paymentGateway, "paymob"),
                    eq(orders.paymentStatus, "pending_payment"),
                    gte(orders.createdAt, new Date(now - SYNC_WINDOW_HOURS * 60 * 60 * 1000)),
                    lte(orders.createdAt, new Date(now - 60 * 1000))
                )
            )
            .orderBy(desc(orders.createdAt))
            .limit(SYNC_BATCH_LIMIT);

        if (pendingOrders.length === 0) return { checked: 0, confirmed: 0, diagnostics };

        console.log(`[PaymobSync] Checking ${pendingOrders.length} pending Paymob order(s)...`);

        for (const order of pendingOrders) {
            if (await syncSinglePaymobOrder(order, diagnostics)) confirmed++;
        }

        return { checked: pendingOrders.length, confirmed, diagnostics };
    } catch (err) {
        console.error("[PaymobSync] runPaymobOrderSync failed:", err);
        return { checked: 0, confirmed, diagnostics };
    }
}

export function initPaymobSyncCron() {
    let running = false;
    cron.schedule("*/2 * * * *", async () => {
        if (running) return; // مانسمحش بتداخل دورتين
        running = true;
        try {
            await runPaymobOrderSync();
        } catch (err) {
            console.error("[PaymobSync] Scheduled job failed:", err);
        } finally {
            running = false;
        }
    });
    console.log("🕒 Paymob Order Sync Cron initialized (runs every 2 minutes).");
}
