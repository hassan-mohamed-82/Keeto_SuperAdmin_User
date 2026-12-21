// Customer side of the weight-request switch: shared by cart, send-for-weighing and checkout.
// Where the switch is closed, a weighted item is ordered directly with the weight the customer chose.
import { and, eq } from "drizzle-orm";
import { db } from "../models/connection";
import { branches } from "../models/schema";
import { BadRequest } from "../Errors/BadRequest";
import { getFoodWeightClosures } from "./weightRequestClosure.helper";
import { resolveBranchIdFromAddress } from "./pricing.helper";
import { pickAutoAcceptedRows, type ClosureCartRow } from "./weightRequestClosure.rules";

/** Cart rows ordered without weighing (see pickAutoAcceptedRows). */
export const findAutoAcceptedRows = async <R extends ClosureCartRow>(
    rows: R[],
    targetBranchId?: string | null,
    targetModule?: string | null,
    executor: any = db
): Promise<R[]> => {
    const closures = await getFoodWeightClosures(rows.filter((r) => !r.offerId).map((r) => r.foodId), executor);
    return closures.size === 0 ? [] : pickAutoAcceptedRows(rows, closures, targetBranchId, targetModule);
};

export type AutoAcceptBranchSource = "branchId" | "address" | "cart" | null;

/**
 * The branch that decides auto accept, like the cart and checkout do:
 *   1. branchId  → that branch (must be an active branch of the restaurant)
 *   2. addressId → the branch whose delivery zone (restaurant_zone_delivery_fees) covers the address
 *   3. nothing   → the branch already stored on the cart (fallbackBranchId)
 * Throws BadRequest when the branch is invalid or the address is outside every delivery zone.
 */
export const resolveAutoAcceptBranch = async (
    params: { restaurantId: string; branchId?: string | null; addressId?: string | null; fallbackBranchId?: string | null },
    executor: any = db
): Promise<{ branchId: string | null; resolvedBy: AutoAcceptBranchSource }> => {
    const { restaurantId, branchId, addressId, fallbackBranchId } = params;
    if (branchId) {
        const [branch] = await executor
            .select({ id: branches.id })
            .from(branches)
            .where(and(eq(branches.id, branchId), eq(branches.restaurantId, restaurantId), eq(branches.status, "active")))
            .limit(1);
        if (!branch) throw new BadRequest("Provided branchId is invalid or inactive.");
        return { branchId: branch.id, resolvedBy: "branchId" };
    }
    if (addressId) {
        try {
            return { branchId: await resolveBranchIdFromAddress(addressId, restaurantId), resolvedBy: "address" };
        } catch (err: any) {
            throw new BadRequest(err?.message || "Could not resolve delivery branch for this address.");
        }
    }
    return fallbackBranchId ? { branchId: fallbackBranchId, resolvedBy: "cart" } : { branchId: null, resolvedBy: null };
};

/** Same check for a single food or cart row. */
export const isAutoAccepted = async (
    row: ClosureCartRow,
    branchId?: string | null,
    serviceModule?: string | null
): Promise<boolean> => (await findAutoAcceptedRows([row], branchId, serviceModule)).length > 0;
