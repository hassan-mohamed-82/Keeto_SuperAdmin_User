import { z } from "zod";

// ==========================================
// User Restaurant Groups Validation Schemas
// ==========================================

const coordinate = (min: number, max: number, label: string) =>
    z
        .union([z.number(), z.string().transform((v) => parseFloat(v))])
        .refine((v) => !isNaN(v) && v >= min && v <= max, {
            message: `Valid ${label} is required (${min} to ${max})`,
        });

/** Send either `addressId` (logged-in user) or both `lat` and `lng`. */
export const getRestaurantGroupsByLocationSchema = z
    .object({
        addressId: z.string().uuid().optional(),
        lat: coordinate(-90, 90, "latitude").optional(),
        lng: coordinate(-180, 180, "longitude").optional(),
        orderSource: z.enum(["food_aggregator", "food_aggregator_web"], {
            required_error: "orderSource is required (food_aggregator | food_aggregator_web)",
        }),
    })
    .refine((v) => Boolean(v.addressId) || (v.lat !== undefined && v.lng !== undefined), {
        message: "Send either addressId or both lat and lng",
    });
