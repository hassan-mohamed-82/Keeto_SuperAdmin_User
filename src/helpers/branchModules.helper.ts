// src/helpers/branchModules.helper.ts
// Branch service modules: which of delivery / takeaway / dine_in a branch offers
// (set by the restaurant admin; default = all modules, NULL = all modules).
import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../models/connection";
import { BRANCH_MODULES, branches, type BranchModule } from "../models/schema";
import { BadRequest } from "../Errors/BadRequest";

export const isBranchModule = (value: unknown): value is BranchModule =>
    typeof value === "string" && (BRANCH_MODULES as readonly string[]).includes(value);

/** Value stored in DB → array for API responses. NULL / invalid = all modules. */
export const formatBranchModules = (stored: unknown): BranchModule[] => {
    let value = stored;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            return [...BRANCH_MODULES];
        }
    }
    if (!Array.isArray(value)) return [...BRANCH_MODULES];
    const picked = BRANCH_MODULES.filter((m) => (value as unknown[]).includes(m));
    return picked.length > 0 ? picked : [...BRANCH_MODULES];
};

export const branchSupportsModule = (stored: unknown, module: BranchModule): boolean =>
    formatBranchModules(stored).includes(module);

/** SQL condition: branch offers `module` (NULL modules = all modules). */
export const branchOffersModuleSql = (module: BranchModule): SQL =>
    sql`(${branches.modules} IS NULL OR JSON_CONTAINS(${branches.modules}, ${JSON.stringify(module)}))`;

/**
 * Throws BadRequest when the branch does not offer `module`.
 * No-op when branchId or module is missing (nothing to check) or the branch row is not found
 * (existence / ownership is validated elsewhere).
 */
export const assertBranchOffersModule = async (
    branchId: string | null | undefined,
    module: unknown,
    restaurantId?: string | null
): Promise<void> => {
    if (!branchId || !isBranchModule(module)) return;

    const [row] = await db
        .select({ modules: branches.modules })
        .from(branches)
        .where(and(eq(branches.id, branchId), restaurantId ? eq(branches.restaurantId, restaurantId) : undefined))
        .limit(1);
    if (!row) return;

    if (!branchSupportsModule(row.modules, module)) {
        const label = module === "dine_in" ? "dine in" : module;
        throw new BadRequest(
            `This branch does not offer ${label}. Available: ${formatBranchModules(row.modules).join(", ")}.`
        );
    }
};
