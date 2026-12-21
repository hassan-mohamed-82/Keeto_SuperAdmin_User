import { z } from "zod";

export const sendWeightRequestSchema = z.object({
    restaurantId: z.string().uuid("Invalid restaurant ID").optional(),
    /** Order type the customer will check out with; used when the cart rows do not carry one. */
    serviceModule: z.enum(["takeaway", "dine_in", "delivery"]).optional(),
    /** Branch that decides auto accept; otherwise addressId → branch of its delivery zone; otherwise the cart's branch. */
    branchId: z.string().min(1).optional(),
    addressId: z.string().min(1).optional(),
});

export const cancelWeightRequestSchema = z.object({
    reason: z.string().max(500, "Reason cannot exceed 500 characters").optional(),
});

export const getWeightRequestParamSchema = z.object({
    id: z.string().uuid("Invalid weight request ID"),
});
