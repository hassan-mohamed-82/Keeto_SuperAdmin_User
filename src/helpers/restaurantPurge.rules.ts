// Pure planning for the PERMANENT delete of a restaurant (no DB access, so it can be unit-tested).
//
// The plan is built from the database's real foreign keys (information_schema), not from this project's
// schema files: the restaurant panel project owns tables this project does not know about.
// Every statement has exactly one "?" placeholder: the restaurant id.

export interface FkEdge {
    /** Table holding the foreign key */
    child: string;
    column: string;
    /** Referenced table and column */
    parent: string;
    refColumn: string;
    /** information_schema DELETE_RULE: CASCADE | SET NULL | NO ACTION | RESTRICT | SET DEFAULT */
    deleteRule: string;
}

/** A restaurant id column that has no foreign key (e.g. restaurant_settings.restaurant_id). */
export interface PlainRestaurantColumn {
    table: string;
    column: string;
}

/** Tables that hold orders or money: a restaurant that has rows in any of them is never purged. */
export const HISTORY_TABLES = [
    "orders",
    "invoices",
    "payment_transactions",
    "restaurant_wallet_transactions",
    "financial_transactions",
] as const;

/**
 * Tables without a foreign key whose rows are deleted by their restaurant_id column. Only tables that surely belong
 * to one restaurant: a restaurant_id without a foreign key elsewhere may be a shared row (a shipping company, ...).
 */
export const OWNED_PLAIN_TABLES = ["restaurant_settings", "restaurant_schedules", "restaurant_operations"];

const q = (identifier: string) => "`" + identifier.replace(/`/g, "``") + "`";

/**
 * Ordered SQL statements that remove a restaurant and everything that belongs to it.
 * - Rows are deleted bottom-up: every table that points at a row is emptied before the row itself.
 * - ON DELETE SET NULL links are left to the database (they mark shared rows, e.g. delivery men).
 * - Self references are cleared with UPDATE ... SET NULL; other cycles are cut.
 */
export const buildPurgeStatements = (edges: FkEdge[], plainColumns: PlainRestaurantColumn[] = []): string[] => {
    const allEdges: FkEdge[] = [
        ...edges,
        ...plainColumns
            .filter((p) => OWNED_PLAIN_TABLES.includes(p.table))
            .filter((p) => !edges.some((e) => e.child === p.table && e.column === p.column && e.parent === "restaurants"))
            .map((p) => ({ child: p.table, column: p.column, parent: "restaurants", refColumn: "id", deleteRule: "NO ACTION" })),
    ];
    const steps: string[] = [];
    let alias = 0;

    const visit = (table: string, where: string, path: string[]) => {
        for (const e of allEdges) {
            if (e.parent !== table || e.deleteRule.toUpperCase() === "SET NULL") continue;
            // a derived table, so MySQL accepts a subquery over a table of the same statement
            const parentKeys = `SELECT ${q(e.refColumn)} FROM (SELECT ${q(e.refColumn)} FROM ${q(table)} WHERE ${where}) AS ${q(`p${alias++}`)}`;
            const childWhere = `${q(e.column)} IN (${parentKeys})`;
            if (e.child === table) {
                steps.push(`UPDATE ${q(table)} SET ${q(e.column)} = NULL WHERE ${childWhere}`);
                continue;
            }
            if (path.includes(e.child)) continue;
            visit(e.child, childWhere, [...path, e.child]);
        }
        steps.push(`DELETE FROM ${q(table)} WHERE ${where}`);
    };

    visit("restaurants", "`id` = ?", ["restaurants"]);
    return steps;
};

export interface RestaurantHistory {
    /** table → rows that belong to the restaurant */
    counts: Record<string, number>;
    walletBalance: number;
    walletPendingWithdraw: number;
}

/** Reasons the restaurant cannot be purged; empty = it never worked and can be deleted for good. */
export const purgeBlockers = (h: RestaurantHistory): string[] => [
    ...Object.entries(h.counts)
        .filter(([, n]) => n > 0)
        .map(([table, n]) => `${table}: ${n}`),
    ...(Math.abs(h.walletBalance) > 0.001 ? [`wallet balance: ${h.walletBalance}`] : []),
    ...(Math.abs(h.walletPendingWithdraw) > 0.001 ? [`wallet pending withdraw: ${h.walletPendingWithdraw}`] : []),
];
