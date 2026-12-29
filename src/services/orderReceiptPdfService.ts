import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import { convertArabicDigitsToWestern, hasArabic } from "../utils/fixArabic";

export interface OrderReceiptData {
    isAr: boolean;
    restaurantName: string;
    branchName: string;
    orderNumber: string;
    orderType: string;
    date: string;
    time: string;
    customerName: string;
    customerPhone: string;
    paymentName: string;
    address: {
        zone: string;
        street: string;
        building: string;
        floor: string;
        apartment: string;
        landmark: string;
        full: string;
    } | null;
    items: {
        name: string;
        quantity: number;
        unitPrice: number;
        total: number;
        variations: { name: string; price: number }[];
    }[];
    subtotal: number;
    discount: number;
    deliveryFee: number;
    serviceFee: number;
    total: number;
}

// 80mm thermal roll
const PAGE_WIDTH = 226;
const MARGIN = 10;
const CONTENT = PAGE_WIDTH - MARGIN * 2;
const REGULAR = "ReceiptRegular";
const BOLD = "ReceiptBold";

type Align = "left" | "right" | "center";
type TextOptions = { size?: number; bold?: boolean; align?: Align; color?: string };

function registerFonts(doc: PDFKit.PDFDocument) {
    const dir = path.join(process.cwd(), "assets", "fonts");
    const regular = [path.join(dir, "Cairo-Regular.ttf"), path.join(dir, "Arial.ttf")].find((p) => fs.existsSync(p));
    const bold = [path.join(dir, "static", "Cairo-Bold.ttf")].find((p) => fs.existsSync(p)) || regular;
    doc.registerFont(REGULAR, regular || "Helvetica");
    doc.registerFont(BOLD, bold || "Helvetica-Bold");
}

/**
 * Words in visual (left-to-right) order. PDFKit has no bidi support, so for Arabic lines
 * the word order is reversed while runs of numbers / latin words keep their own order.
 */
function visualOrder(words: string[]): string[] {
    if (!words.some(hasArabic)) return words;
    const isLtr = (word: string) => !hasArabic(word) && /[A-Za-z0-9]/.test(word);
    const runs: string[][] = [];
    for (const word of words) {
        const last = runs[runs.length - 1];
        // punctuation on its own ("-", "+") never joins a run, so it stays between the right words
        if (isLtr(word) && last && isLtr(last[0])) last.push(word);
        else runs.push([word]);
    }
    return runs.reverse().flat();
}

/**
 * Draws (possibly wrapped) text inside a box and returns its height.
 * Words are placed one by one so Arabic spacing and order stay correct.
 */
function writeText(
    doc: PDFKit.PDFDocument,
    value: string,
    x: number,
    y: number,
    width: number,
    { size = 9, bold = false, align = "left", color = "#000000" }: TextOptions = {}
): number {
    doc.font(bold ? BOLD : REGULAR).fontSize(size).fillColor(color);
    const space = size * 0.3;
    const lineHeight = size * 1.6;

    const lines: string[][] = [[]];
    let used = 0;
    for (const word of convertArabicDigitsToWestern(value).split(/\s+/).filter(Boolean)) {
        const w = doc.widthOfString(word);
        const line = lines[lines.length - 1];
        if (line.length && used + space + w > width) {
            lines.push([word]);
            used = w;
        } else {
            used += line.length ? space + w : w;
            line.push(word);
        }
    }

    lines.forEach((line, i) => {
        const words = visualOrder(line);
        const widths = words.map((word) => doc.widthOfString(word));
        const total = widths.reduce((a, b) => a + b, 0) + space * Math.max(words.length - 1, 0);
        let cursor = x;
        if (align === "right") cursor = x + width - total;
        else if (align === "center") cursor = x + (width - total) / 2;
        words.forEach((word, j) => {
            doc.text(word, cursor, y + i * lineHeight, { lineBreak: false });
            cursor += widths[j] + space;
        });
    });

    return lines.length * lineHeight;
}

/** Draws the whole receipt and returns the final y position. */
function drawReceipt(doc: PDFKit.PDFDocument, data: OrderReceiptData): number {
    const { isAr } = data;
    const t = (ar: string, en: string) => (isAr ? ar : en);
    const start: Align = isAr ? "right" : "left";
    const end: Align = isAr ? "left" : "right";
    const currency = t("ج.م", "EGP");
    const money = (n: number) => n.toFixed(2);

    // x of a column given its distance from the reading-start edge (mirrored for Arabic)
    const colX = (offset: number, width: number) =>
        isAr ? PAGE_WIDTH - MARGIN - offset - width : MARGIN + offset;

    let y = MARGIN;

    const rule = (dashed = false, weight = 0.8) => {
        y += 4;
        doc.save().lineWidth(weight).strokeColor("#000000");
        if (dashed) doc.dash(2, { space: 2 });
        doc.moveTo(MARGIN, y).lineTo(PAGE_WIDTH - MARGIN, y).stroke().restore();
        y += 5;
    };

    const row = (label: string, value: string, options: { size?: number; bold?: boolean; labelWidth?: number } = {}) => {
        if (!value) return;
        const { size = 9, bold = false, labelWidth = 62 } = options;
        const valueWidth = CONTENT - labelWidth - 4;
        const h1 = writeText(doc, label, colX(0, labelWidth), y, labelWidth, { size, align: start });
        const h2 = writeText(doc, value, colX(labelWidth + 4, valueWidth), y, valueWidth, { size, bold, align: end });
        y += Math.max(h1, h2);
    };

    const sectionTitle = (title: string) => {
        doc.rect(MARGIN, y, CONTENT, 17).fill("#000000");
        writeText(doc, title, MARGIN, y + 1, CONTENT, { size: 9, bold: true, align: "center", color: "#ffffff" });
        y += 21;
    };

    // ─── Header ─────────────────────────────
    y += writeText(doc, data.restaurantName, MARGIN, y, CONTENT, { size: 17, bold: true, align: "center" });
    if (data.branchName) {
        y += writeText(doc, data.branchName, MARGIN, y, CONTENT, { size: 10, align: "center" });
    }
    y += 6;

    // ─── Order number box ───────────────────
    doc.lineWidth(1.2).strokeColor("#000000").roundedRect(MARGIN, y, CONTENT, 46, 5).stroke();
    writeText(doc, `#${data.orderNumber}`, MARGIN, y + 1, CONTENT, { size: 19, bold: true, align: "center" });
    writeText(doc, data.orderType, MARGIN, y + 27, CONTENT, { size: 10, bold: true, align: "center" });
    y += 52;

    // ─── Order & customer info ──────────────
    row(t("التاريخ", "Date"), data.date);
    row(t("الوقت", "Time"), data.time);
    row(t("العميل", "Client"), data.customerName, { bold: true });
    row(t("الهاتف", "Phone"), data.customerPhone, { bold: true, size: 10 });
    row(t("طريقة الدفع", "Payment"), data.paymentName, { bold: true });
    y += 4;

    // ─── Delivery address ───────────────────
    if (data.address) {
        const a = data.address;
        sectionTitle(t("عنوان التوصيل", "Delivery Address"));
        row(t("المنطقة", "Zone"), a.zone, { bold: true });
        row(t("الشارع", "Street"), a.street);
        const building = [
            a.building && `${t("عمارة", "Bldg")} ${a.building}`,
            a.floor && `${t("الدور", "Floor")} ${a.floor}`,
            a.apartment && `${t("شقة", "Apt")} ${a.apartment}`,
        ].filter(Boolean).join(isAr ? " - " : ", ");
        row(t("المبنى", "Building"), building);
        row(t("علامة مميزة", "Landmark"), a.landmark);
        if (!a.street) row(t("العنوان", "Address"), a.full);
        y += 4;
    }

    // ─── Items table ────────────────────────
    // Columns measured from the reading-start edge: item | qty | price | total
    const nameW = 94;
    const qtyW = 26;
    const priceW = 40;
    const totalW = CONTENT - nameW - qtyW - priceW;
    const qtyAt = nameW;
    const priceAt = nameW + qtyW;
    const totalAt = priceAt + priceW;

    const headOptions: TextOptions = { size: 8.5, bold: true };
    writeText(doc, t("الصنف", "Item"), colX(0, nameW), y, nameW, { ...headOptions, align: start });
    writeText(doc, t("الكمية", "Qty"), colX(qtyAt, qtyW), y, qtyW, { ...headOptions, align: "center" });
    writeText(doc, t("السعر", "Price"), colX(priceAt, priceW), y, priceW, { ...headOptions, align: "center" });
    writeText(doc, t("الإجمالي", "Total"), colX(totalAt, totalW), y, totalW, { ...headOptions, align: end });
    y += 14;
    rule(false, 1);

    data.items.forEach((item, index) => {
        if (index > 0) rule(true, 0.4);
        const h = writeText(doc, item.name, colX(0, nameW), y, nameW, { size: 9, bold: true, align: start });
        writeText(doc, String(item.quantity), colX(qtyAt, qtyW), y, qtyW, { align: "center" });
        writeText(doc, money(item.unitPrice), colX(priceAt, priceW), y, priceW, { align: "center" });
        writeText(doc, money(item.total), colX(totalAt, totalW), y, totalW, { bold: true, align: end });
        y += h;

        for (const v of item.variations) {
            const vh = writeText(doc, `+ ${v.name}`, colX(6, nameW - 6), y, nameW - 6, { size: 8, align: start });
            if (v.price > 0) {
                writeText(doc, money(v.price), colX(priceAt, priceW), y, priceW, { size: 8, align: "center" });
            }
            y += vh;
        }
    });
    rule(false, 1);

    // ─── Totals ─────────────────────────────
    const totalRow = (label: string, value: string) => row(label, value, { size: 9.5, labelWidth: 120 });
    totalRow(t("إجمالي المنتجات", "Subtotal"), money(data.subtotal));
    if (data.discount > 0) totalRow(t("الخصم", "Discount"), `-${money(data.discount)}`);
    totalRow(t("رسوم التوصيل", "Delivery Fee"), money(data.deliveryFee));
    totalRow(t("رسوم الخدمة", "Service Fee"), money(data.serviceFee));
    y += 5;

    // ─── Grand total ────────────────────────
    doc.roundedRect(MARGIN, y, CONTENT, 30, 4).fill("#000000");
    const white: TextOptions = { bold: true, color: "#ffffff" };
    writeText(doc, t("المجموع الكلي", "Grand Total"), colX(8, 90), y + 6, 90, { ...white, size: 11, align: start });
    writeText(doc, `${money(data.total)} ${currency}`, colX(98, CONTENT - 106), y + 4, CONTENT - 106, { ...white, size: 13, align: end });
    y += 38;

    // ─── Footer ─────────────────────────────
    y += writeText(doc, t("شكراً لطلبكم", "Thank you for your order"), MARGIN, y, CONTENT, { size: 10, bold: true, align: "center" });
    y += writeText(doc, t("مشغل بواسطة كيتو", "Powered by Keeto"), MARGIN, y, CONTENT, { size: 7.5, align: "center" });

    return y + MARGIN;
}

function createDocument(height: number) {
    // margin 0: all positions are explicit, so PDFKit never adds a page on its own
    const doc = new PDFDocument({ margin: 0, size: [PAGE_WIDTH, height] });
    registerFonts(doc);
    return doc;
}

/** Single-page receipt whose height fits its content. */
export function buildOrderReceiptPDF(data: OrderReceiptData, output: NodeJS.WritableStream) {
    // First pass only measures the height; it is never written anywhere.
    const height = Math.ceil(drawReceipt(createDocument(14400), data));

    const doc = createDocument(height);
    doc.pipe(output);
    drawReceipt(doc, data);
    doc.end();
}
