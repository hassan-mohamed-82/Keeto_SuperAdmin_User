import cron from "node-cron";
import { db } from "../models/connection";
import { orders } from "../models/schema";
import { and, desc, eq, gte, lte, or } from "drizzle-orm";
import { PaymobService } from "./payments/paymob/paymob.service";
import { getPaymobInquiryCredentials } from "./payments/paymob/paymobCredentials";
import { confirmOrderPayment } from "../helpers/orderPaymentConfirmation";

/**
 * Paymob reconciliation: safety net لما الـ webhook ميوصلش أو يترفض (HMAC / amount / credentials).
 * بيسأل بايموب مباشرة (transaction inquiry) عن الأوردرات المعلّقة، ولو العملية ناجحة
 * بيأكد الدفع بنفس confirmOrderPayment اللي بيستخدمه الـ webhook (idempotent).
 *
 * مقصود: بيأكد "paid" بس. مبيعلّمش أوردر "failed" من الـ inquiry لأن العميل ممكن يعيد المحاولة
 * على نفس جلسة بايموب.
 */

const SYNC_WINDOW_HOURS = Number(process.env.PAYMOB_SYNC_WINDOW_HOURS ?? 168);
// أوردر أقدم من كده بيتأكد من غير إشعار للمطعم
const SILENT_AFTER_MINUTES = Number(process.env.PAYMOB_SYNC_SILENT_AFTER_MINUTES ?? 60);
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
            // أوردر قديم اتأكد متأخر: نحدّث الحالة بس من غير إشعار "طلب جديد" للمطعم.
            // الأوردرات الحديثة (مثلًا عند رجوع العميل من الدفع) لسه بتبعت الإشعار عادي.
            skipNotification: Date.now() - new Date(order.createdAt ?? Date.now()).getTime() > SILENT_AFTER_MINUTES * 60 * 1000,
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

// orderId -> آخر وقت فحصناه (in-memory؛ بيتصفّر مع restart وده مقبول)
const lastCheckedAt = new Map<string, number>();

export async function runPaymobOrderSync(): Promise<{
    checked: number;
    confirmed: number;
    diagnostics: PaymobSyncDiagnostic[];
}> {
    const now = Date.now();
    const diagnostics: PaymobSyncDiagnostic[] = [];
    let confirmed = 0;

    try {
        const candidates = await db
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
            .limit(500);

        // Backoff: الأوردرات اللي عملنا لها check ومتدفعتش (سلات متروكة) مش بنعيد فحصها كل دورة،
        // وإلا الأوردرات الجديدة بتاخد الـ batch كله والقديمة (زي اللي دفعت متأخر) متتفحصش أبدًا.
        // أحدث من 30 دقيقة: كل 2 دقيقة | لحد 6 ساعات: كل 15 دقيقة | أقدم: كل ساعتين.
        const minIntervalMs = (createdAt: Date | null): number => {
            const age = now - new Date(createdAt ?? now).getTime();
            if (age < 30 * 60 * 1000) return 2 * 60 * 1000;
            if (age < 6 * 60 * 60 * 1000) return 15 * 60 * 1000;
            return 2 * 60 * 60 * 1000;
        };

        const pendingOrders = candidates
            .filter((o) => now - (lastCheckedAt.get(o.id) ?? 0) >= minIntervalMs(o.createdAt))
            .sort((a, b) => (lastCheckedAt.get(a.id) ?? 0) - (lastCheckedAt.get(b.id) ?? 0)) // الأقدم فحصًا (أو اللي عمره ما اتفحص) الأول
            .slice(0, SYNC_BATCH_LIMIT);

        // تنظيف: نشيل أي order لسه موجود في الـ Map وملوش لازمة
        const candidateIds = new Set(candidates.map((o) => o.id));
        for (const id of lastCheckedAt.keys()) if (!candidateIds.has(id)) lastCheckedAt.delete(id);

        if (pendingOrders.length === 0) return { checked: 0, confirmed: 0, diagnostics };

        for (const o of pendingOrders) lastCheckedAt.set(o.id, now);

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
