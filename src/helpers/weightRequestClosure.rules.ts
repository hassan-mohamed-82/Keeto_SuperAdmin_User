// Pure rules of the weight-request switch (no DB access, so they can be unit-tested).
// Closed = the item is accepted automatically: ordered directly with the chosen weight, no weighing step.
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
    /** Branches where the food / subcategory is ordered without a weight request. */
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

/** Branches where the target is ordered without weighing, limited to one module when it is given. */
export const closedBranchesFor = (
    closure: WeightRequestClosure | undefined,
    serviceModule?: string | null
): ClosedBranch[] => {
    const requestedModule = parseClosureModule(serviceModule);
    return (closure?.closedBranches ?? []).filter((b) => !requestedModule || b.serviceModules.includes(requestedModule));
};

/**
 * The `unavailableBranches` list sent to the apps. Only real unavailability: the weight-request switch never
 * makes a food unavailable. null (out of stock everywhere) stays null.
 */
export const describeUnavailableBranches = (
    unavailable: ClosureBranch[] | null
): Array<ClosedBranch & { reason: "unavailable" }> | null =>
    unavailable && unavailable.map((b) => ({ ...b, reason: "unavailable", serviceModules: [...SERVICE_MODULES] }));

export interface ClosureCartRow {
    foodId: string | null;
    offerId?: string | null;
    branchId?: string | null;
    serviceModule?: string | null;
    weightRequestId?: string | null;
    addedBy?: string | null;
}

/**
 * Weighted cart rows accepted automatically: weight requests are closed for them, so they are ordered directly
 * with the weight the customer chose. A row already inside a weight request stays in it, and rows added by the
 * restaurant always belong to one.
 */
export const pickAutoAcceptedRows = <R extends ClosureCartRow>(
    rows: R[],
    closures: Map<string, WeightRequestClosure>,
    targetBranchId?: string | null,
    targetModule?: string | null
): R[] =>
    rows.filter(
        (row) =>
            !row.offerId &&
            !!row.foodId &&
            !row.weightRequestId &&
            row.addedBy !== "restaurant" &&
            isClosedForBranch(
                closures.get(row.foodId),
                targetBranchId || row.branchId || null,
                targetModule || row.serviceModule || null
            )
    );
