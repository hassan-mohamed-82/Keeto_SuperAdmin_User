/**
 * READ-ONLY: بيعرض أوردرات paymob المعلّقة (pending_payment) خلال آخر N ساعة،
 * وبيسأل بايموب عن كل واحد: هل اتدفع فعلًا؟
 * مبيكتبش أي حاجة في الداتابيز ومبيأكدش أي أوردر ومبيبعتش إشعارات.
 *
 * التشغيل (من فولدر Keeto_SuperAdmin_User):
 *   npx tsx scripts/checkPaymobPending.ts          -> آخر 24 ساعة
 *   npx tsx scripts/checkPaymobPending.ts 72       -> آخر 72 ساعة
 */
import "dotenv/config";
import { and, desc, eq, gte } from "drizzle-orm";
import { db } from "../src/models/connection";
import { orders } from "../src/models/schema";
import { PaymobService } from "../src/services/payments/paymob/paymob.service";
import { getPaymobInquiryCredentials } from "../src/services/payments/paymob/paymobCredentials";

const hours = Number(process.argv[2] ?? 24);
const isTrue = (v: unknown) => v === true || v === "true";

async function main() {
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);

    const rows = await db
        .select()
        .from(orders)
        .where(
            and(
                eq(orders.paymentGateway, "paymob"),
                eq(orders.paymentStatus, "pending_payment"),
                gte(orders.createdAt, since)
            )
        )
        .orderBy(desc(orders.createdAt));

    console.log(`\nأوردرات paymob معلّقة في آخر ${hours} ساعة: ${rows.length}\n`);

    const results: any[] = [];
    let paidAtPaymob = 0;

    for (const o of rows) {
        const row: Record<string, any> = {
            order: o.orderNumber,
            total: o.totalAmount,
            created: o.createdAt ? new Date(o.createdAt).toISOString() : "",
            paymobOrderId: o.paymentOrderId,
        };
        try {
            const creds = await getPaymobInquiryCredentials(o.restaurantId);
            if (!creds) {
                row.result = "NO_CREDENTIALS";
            } else {
                const tx = await PaymobService.inquireTransaction(creds, {
                    paymobOrderId: o.paymentOrderId || undefined,
                    merchantOrderId: o.id,
                });
                if (!tx) {
                    row.result = "NO_TRANSACTION";
                } else {
                    const success = isTrue(tx.success);
                    const pending = isTrue(tx.pending);
                    const refunded = isTrue(tx.is_refunded) || isTrue(tx.is_voided);
                    const expected = Math.round(parseFloat(o.totalAmount as string) * 100);
                    const amount = tx.amount_cents !== undefined ? Number(tx.amount_cents) : undefined;
                    row.txId = tx.id;
                    row.paymobAmountEGP = amount !== undefined ? amount / 100 : undefined;

                    if (success && !pending && !refunded) {
                        if (amount !== undefined && amount !== expected) {
                            row.result = "PAID_AMOUNT_MISMATCH";
                        } else {
                            row.result = "PAID";
                            paidAtPaymob++;
                        }
                    } else {
                        row.result = pending ? "PENDING_AT_PAYMOB" : refunded ? "REFUNDED_OR_VOIDED" : "NOT_PAID";
                    }
                }
            }
        } catch (e: any) {
            row.result = "ERROR";
            row.error = String(e?.message || e).slice(0, 120);
        }
        results.push(row);
    }

    if (results.length) console.table(results);

    const summary = results.reduce<Record<string, number>>((acc, r) => {
        acc[r.result] = (acc[r.result] || 0) + 1;
        return acc;
    }, {});
    console.log("\nالملخص:", summary);
    console.log(`مدفوعة فعلًا عند بايموب ولسه pending عندنا: ${paidAtPaymob}\n`);
    process.exit(0);
}

main().catch((e) => {
    console.error("Script failed:", e);
    process.exit(1);
});
