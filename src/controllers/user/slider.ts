import { Request, Response } from "express";
import { db } from "../../models/connection";
import { sliders } from "../../models/schema";
import { subcategories } from "../../models/schema/admin/subcategory";
import { food } from "../../models/schema/admin/food";
import { discounts, discountGroups } from "../../models/schema/admin/discount";
import { coupons } from "../../models/schema/admin/coupons";
import { eq, and, or, isNull, lte, gte } from "drizzle-orm";
import { activeFoodCondition } from "../../helpers/foodConditions";
import { NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";

// ─── Helper: resolve linked entity based on linkType ───
async function resolveLinkData(
    linkType: string | null,
    subcategoryId: string | null,
    foodId: string | null,
    discountId: string | null,
    promocodeId: string | null
) {
    if (linkType === "subcategory" && subcategoryId) {
        const [sub] = await db
            .select({
                id: subcategories.id,
                name: subcategories.name,
                nameAr: subcategories.nameAr,
                nameFr: subcategories.nameFr,
                image: subcategories.image,
                status: subcategories.status,
                hiddenprice: subcategories.hiddenprice,
            })
            .from(subcategories)
            .where(and(eq(subcategories.id, subcategoryId), eq(subcategories.isDeleted, false)))
            .limit(1);
        return sub ?? null;
    }

    if (linkType === "product" && foodId) {
        const [item] = await db
            .select({
                id: food.id,
                name: food.name,
                nameAr: food.nameAr,
                nameFr: food.nameFr,
                image: food.image,
                price: food.price,
                offerPrice: food.offer_price,
                hiddenprice: food.hiddenprice,
                status: food.status,
            })
            .from(food)
            .where(and(eq(food.id, foodId), activeFoodCondition))
            .limit(1);
        return item ?? null;
    }

    if (linkType === "discount" && discountId) {
        const [disc] = await db
            .select({
                id: discounts.id,
                name: discounts.name,
                nameAr: discounts.nameAr,
                nameFr: discounts.nameFr,
                discountType: discountGroups.discountType,
                discountValue: discountGroups.discountValue,
                maxDiscount: discountGroups.maxDiscount,
                minOrderAmount: discounts.minOrderAmount,
                logo: discounts.logo,
                startDate: discounts.startDate,
                endDate: discounts.endDate,
                isActive: discounts.isActive,
            })
            .from(discounts)
            .leftJoin(discountGroups, eq(discounts.id, discountGroups.discountId))
            .where(eq(discounts.id, discountId))
            .limit(1);
        return disc ?? null;
    }

    if (linkType === "promocode" && promocodeId) {
        // Never expose a promo code that is disabled, expired or not started yet
        const now = new Date();
        const [promocode] = await db
            .select({
                id: coupons.id,
                code: coupons.code,
                name: coupons.name,
                nameAr: coupons.nameAr,
                nameFr: coupons.nameFr,
                discountType: coupons.discountType,
                discountValue: coupons.discountValue,
                maxDiscount: coupons.maxDiscount,
                minOrderAmount: coupons.minOrderAmount,
                startDate: coupons.startDate,
                endDate: coupons.endDate,
                isActive: coupons.isActive,
            })
            .from(coupons)
            .where(
                and(
                    eq(coupons.id, promocodeId),
                    eq(coupons.isActive, true),
                    or(isNull(coupons.startDate), lte(coupons.startDate, now)),
                    or(isNull(coupons.endDate), gte(coupons.endDate, now))
                )
            )
            .limit(1);
        return promocode ?? null;
    }

    return null;
}

// ─── Get All Sliders by Restaurant ───
export const getSliders = async (req: Request, res: Response) => {
    const { resId } = req.params;
    if (!resId) {
        throw new NotFound("restaurant id");
    }

    const rows = await db
        .select({
            id: sliders.id,
            img: sliders.img,
            periorty: sliders.periorty,
            linkType: sliders.linkType,
            link: sliders.link,
            subcategoryId: sliders.subcategoryId,
            foodId: sliders.foodId,
            discountId: sliders.discountId,
            promocodeId: sliders.promocodeId,
            status: sliders.status   
        })
        .from(sliders)
        .where(
            and(
                eq(sliders.restaurantid, resId),
                eq(sliders.status, "active")
            )
        );

    // resolve linked entity for each slider
    const result = await Promise.all(
        rows.map(async (s) => {
            const linkData = await resolveLinkData(
                s.linkType ?? null,
                s.subcategoryId ?? null,
                s.foodId ?? null,
                s.discountId ?? null,
                s.promocodeId ?? null
            );
            return {
                id: s.id,
                img: s.img,
                periorty: s.periorty,
                linkType: s.linkType,
                link: s.linkType === "link" ? s.link : null,
                promocodeId: s.linkType === "promocode" ? s.promocodeId : null,
                linkData: linkData,
            };
        })
    );

    return SuccessResponse(res, { data: result });
};