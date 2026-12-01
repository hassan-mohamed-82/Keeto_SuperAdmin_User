import { z } from "zod";
import { optionalEgyptPhoneSchema } from "./phone";

export const optionalWeightSchema = z.preprocess(
    (val) => (val === "" || val === 0 || val === "0" ? null : val),
    z.coerce.number().positive("Weight must be greater than 0").nullable().optional()
);

const optionalPositiveQuantitySchema = z.preprocess(
    (val) => (val === "" || val === null || val === undefined ? undefined : val),
    z.coerce.number().int("Quantity must be an integer").min(1, "Quantity must be at least 1").optional()
);

const addQuantitySchema = z.preprocess(
    (val) => (val === "" || val === null || val === undefined ? 1 : val),
    z.coerce.number().int("Quantity must be an integer").min(1, "Quantity must be at least 1")
);

export const addToCartSchema = z.object({
    foodId: z.string().uuid("Invalid food ID").nullable().optional(),
    offerId: z.string().uuid("Invalid offer ID").nullable().optional(),
    quantity: addQuantitySchema,
    weight: optionalWeightSchema,
    variations: z.array(z.any()).nullable().optional(),
    addons: z.array(z.any()).nullable().optional(),
    note: z.string().max(500).nullable().optional(),
    branchId: z.string().uuid("Invalid branch ID").nullable().optional(),
    addressId: z.string().uuid("Invalid address ID").nullable().optional(),
    serviceModule: z.enum(["takeaway", "dine_in", "delivery"]).nullable().optional(),
    phone: optionalEgyptPhoneSchema,
    alternatePhone: optionalEgyptPhoneSchema,
    alternativePhone: optionalEgyptPhoneSchema,
}).refine((data) => Boolean(data.foodId || data.offerId), {
    message: "foodId or offerId is required",
    path: ["foodId"],
});

export const updateCartItemSchema = z.object({
    quantity: optionalPositiveQuantitySchema,
    weight: optionalWeightSchema,
    variations: z.array(z.any()).nullable().optional(),
    addons: z.array(z.any()).nullable().optional(),
    note: z.string().max(500).nullable().optional(),
    branchId: z.string().uuid("Invalid branch ID").nullable().optional(),
    addressId: z.string().uuid("Invalid address ID").nullable().optional(),
    serviceModule: z.enum(["takeaway", "dine_in", "delivery"]).nullable().optional(),
    phone: optionalEgyptPhoneSchema,
    alternatePhone: optionalEgyptPhoneSchema,
    alternativePhone: optionalEgyptPhoneSchema,
});
