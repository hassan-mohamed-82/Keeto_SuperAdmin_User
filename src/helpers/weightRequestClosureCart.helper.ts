// Customer side of the weight-request switch: shared by cart, send-for-weighing and checkout.
// Where the switch is closed, a weighted item is ordered directly with the weight the customer chose.
import { db } from "../models/connection";
import { getFoodWeightClosures } from "./weightRequestClosure.helper";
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

/** Same check for a single food or cart row. */
export const isAutoAccepted = async (
    row: ClosureCartRow,
    branchId?: string | null,
    serviceModule?: string | null
): Promise<boolean> => (await findAutoAcceptedRows([row], branchId, serviceModule)).length > 0;
