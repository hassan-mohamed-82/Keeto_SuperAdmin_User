// Pure rules of the "close weight requests" switch (no DB access, so they can be unit-tested).
// The same file exists in both projects: keep them identical.

export const SERVICE_MODULES = ["takeaway", "dine_in", "delivery"] as const;
export type ClosureModule = (typeof SERVICE_MODULES)[number];

/** A single module, or null for "all" / nothing / an unknown value. */
export const parseClosureModule = (value: unknown): ClosureModule | null =>
    SERVICE_MODULES.find((m) => m === value) ?? null;

export interface ClosureBranch {
    id: string;
    name: string;
    nameAr: string | null;
    nameFr: string | null;
}

export interface ClosureRow {
    foodId: string | null;
    subcategoryId: string | null;
    serviceModule: ClosureModule;
    branch: ClosureBranch;
}

export interface ClosedBranch extends ClosureBranch {
    /** Modules closed in this branch. */
    serviceModules: ClosureModule[];
}

export interface WeightRequestClosure {
    /** Branches where the food / subcategory takes no weight requests. */
    closedBranches: ClosedBranch[];
    /** Active branches of the restaurant: "closed everywhere" means all of these are closed. */
    activeBranchIds: string[];
}

/**
 * Closure of each target. A food is closed in a branch when the food itself OR its subcategory is closed there.
 * Targets that are open everywhere are left out of the map.
 */
export const buildClosures = (
    targets: Array<{ id: string; foodId?: string | null; subcategoryId?: string | null; restaurantId?: string | null }>,
    rows: ClosureRow[],
    activeBranchIdsByRestaurant: Map<string, string[]>
): Map<string, WeightRequestClosure> => {
    const result = new Map<string, WeightRequestClosure>();
    for (const target of targets) {
        const closed = new Map<string, ClosedBranch>();
        for (const row of rows) {
            const matches =
                (row.foodId !== null && row.foodId === target.foodId) ||
                (row.subcategoryId !== null && row.subcategoryId === target.subcategoryId);
            if (!matches) continue;
            const entry = closed.get(row.branch.id) ?? { ...row.branch, serviceModules: [] };
            if (!entry.serviceModules.includes(row.serviceModule)) entry.serviceModules.push(row.serviceModule);
            closed.set(row.branch.id, entry);
        }
        if (closed.size === 0) continue;
        result.set(target.id, {
            closedBranches: [...closed.values()],
            activeBranchIds: (target.restaurantId && activeBranchIdsByRestaurant.get(target.restaurantId)) || [],
        });
    }
    return result;
};

/**
 * Closed for this branch and module. Without a branch: only when every active branch is closed.
 * Without a module: only when every module is closed.
 */
export const isClosedForBranch = (
    closure: WeightRequestClosure | undefined,
    branchId?: string | null,
    serviceModule?: string | null
): boolean => {
    if (!closure) return false;
    const requestedModule = parseClosureModule(serviceModule);
    const isClosedIn = (id: string) => {
        const closedModules = closure.closedBranches.find((b) => b.id === id)?.serviceModules ?? [];
        return requestedModule ? closedModules.includes(requestedModule) : closedModules.length === SERVICE_MODULES.length;
    };
    if (branchId) return isClosedIn(branchId);
    return closure.activeBranchIds.length > 0 && closure.activeBranchIds.every(isClosedIn);
};

/** Closed for EVERY requested branch and module (an empty list = all of them). */
export const isClosedForScope = (
    closure: WeightRequestClosure | undefined,
    branchIds: string[],
    serviceModules: string[]
): boolean =>
    (branchIds.length ? branchIds : [null]).every((branchId) =>
        (serviceModules.length ? serviceModules : [null]).every((m) => isClosedForBranch(closure, branchId, m))
    );

export type UnavailableReason = "unavailable" | "weight_request_closed";

/**
 * The `unavailableBranches` list sent to the apps: branches where the food is unavailable plus those where its
 * weight requests are closed, told apart by `reason`. `serviceModules` = the modules it applies to, so a branch
 * can be listed for delivery only. With a requested module, branches closed only for other modules are left out.
 * null (out of stock everywhere) stays null.
 */
export const mergeUnavailableBranches = (
    unavailable: ClosureBranch[] | null,
    closure: WeightRequestClosure | undefined,
    serviceModule?: string | null
): Array<ClosedBranch & { reason: UnavailableReason }> | null => {
    if (unavailable === null) return null;
    const requestedModule = parseClosureModule(serviceModule);
    const merged = new Map<string, ClosedBranch & { reason: UnavailableReason }>();
    for (const b of closure?.closedBranches ?? []) {
        if (requestedModule && !b.serviceModules.includes(requestedModule)) continue;
        merged.set(b.id, { ...b, reason: "weight_request_closed" });
    }
    // the stronger reason wins
    for (const b of unavailable) merged.set(b.id, { ...b, reason: "unavailable", serviceModules: [...SERVICE_MODULES] });
    return [...merged.values()];
};

export interface ClosureCartRow {
    foodId: string | null;
    offerId?: string | null;
    branchId?: string | null;
    serviceModule?: string | null;
    weightRequestId?: string | null;
    /** Marked unavailable while weighing: never ordered, so never blocks. */
    isUnavailable?: boolean | null;
}

/**
 * Cart rows that cannot be ordered because weight requests are closed.
 * A row already sent in a request of the SAME branch and module is kept: closing stops new requests,
 * it does not cancel the ones the branch already received.
 */
export const pickClosedRows = <R extends ClosureCartRow>(
    rows: R[],
    closures: Map<string, WeightRequestClosure>,
    requestBranchById: Map<string, string | null>,
    targetBranchId?: string | null,
    targetModule?: string | null
): R[] =>
    rows.filter((row) => {
        if (row.offerId || !row.foodId || row.isUnavailable) return false;
        const branchId = targetBranchId || row.branchId || null;
        const serviceModule = targetModule || row.serviceModule || null;
        if (!isClosedForBranch(closures.get(row.foodId), branchId, serviceModule)) return false;
        const requestBranchId = row.weightRequestId ? requestBranchById.get(row.weightRequestId) : undefined;
        const alreadyAccepted =
            Boolean(requestBranchId) &&
            (!branchId || requestBranchId === branchId) &&
            (!serviceModule || row.serviceModule === serviceModule);
        return !alreadyAccepted;
    });
