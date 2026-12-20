// Customer side of the "close weight requests" switch: shared by cart, send-for-weighing and checkout.
import { inArray } from "drizzle-orm";
import { db } from "../models/connection";
import { weightRequests } from "../models/schema";
import { CodedConflictError } from "../Errors/codedConflictError";
import { getFoodWeightClosures } from "./weightRequestClosure.helper";
import { isClosedForBranch, pickClosedRows, type ClosureCartRow } from "./weightRequestClosure.rules";

export const WEIGHT_REQUEST_CLOSED = "WEIGHT_REQUEST_CLOSED";
export const WEIGHT_REQUEST_CLOSED_MESSAGE = "Weight requests for this item are currently closed at the selected branch.";

export class WeightRequestClosedError extends CodedConflictError {
    /** Same `data.unavailableItems` shape as the other checkout availability errors. */
    constructor(unavailableItems: Array<{ foodId: string | null; cartItemId?: string }>) {
        super(WEIGHT_REQUEST_CLOSED, WEIGHT_REQUEST_CLOSED_MESSAGE, { data: { unavailableItems } });
    }
}

/** Add / update cart: throws (409) when the weighted food takes no weight requests in the branch. */
export const assertWeightRequestOpen = async (
    foodId: string,
    branchId?: string | null,
    serviceModule?: string | null
): Promise<void> => {
    const closures = await getFoodWeightClosures([foodId]);
    if (isClosedForBranch(closures.get(foodId), branchId, serviceModule)) {
        throw new WeightRequestClosedError([{ foodId }]);
    }
};

/** Cart rows that cannot be ordered because weight requests are closed (see pickClosedRows). */
export const findClosedWeightRows = async <R extends ClosureCartRow>(
    rows: R[],
    targetBranchId?: string | null,
    targetModule?: string | null,
    executor: any = db
): Promise<R[]> => {
    const closures = await getFoodWeightClosures(rows.filter((r) => !r.offerId).map((r) => r.foodId), executor);
    if (closures.size === 0) return [];

    const requestIds = [...new Set(rows.map((r) => r.weightRequestId).filter(Boolean))] as string[];
    const requests: Array<{ id: string; branchId: string | null }> = requestIds.length
        ? await executor
            .select({ id: weightRequests.id, branchId: weightRequests.branchId })
            .from(weightRequests)
            .where(inArray(weightRequests.id, requestIds))
        : [];
    return pickClosedRows(rows, closures, new Map(requests.map((r) => [r.id, r.branchId])), targetBranchId, targetModule);
};

/** Send for weighing / checkout: throws (409) listing the closed cart rows. */
export const assertCartWeightRequestsOpen = async (
    rows: Array<ClosureCartRow & { id: string }>,
    targetBranchId?: string | null,
    targetModule?: string | null,
    executor: any = db
): Promise<void> => {
    const closed = await findClosedWeightRows(rows, targetBranchId, targetModule, executor);
    if (closed.length > 0) {
        throw new WeightRequestClosedError(closed.map((r) => ({ foodId: r.foodId, cartItemId: r.id })));
    }
};
