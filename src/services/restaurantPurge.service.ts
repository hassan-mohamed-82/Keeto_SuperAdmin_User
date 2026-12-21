// PERMANENT delete of a restaurant that never worked (no orders, no money). The delete controller archives the rest.
import { sql } from "drizzle-orm";
import { db } from "../models/connection";
import { ConflictError } from "../Errors/conflictError";
import {
    buildPurgeStatements,
    HISTORY_TABLES,
    OWNED_PLAIN_TABLES,
    purgeBlockers,
    type FkEdge,
    type PlainRestaurantColumn,
} from "../helpers/restaurantPurge.rules";

const rowsOf = (result: any): any[] => (Array.isArray(result) ? result[0] : result?.rows ?? []);

/** Runs a planned statement: its single "?" is the restaurant id. */
const runStatement = (tx: any, statement: string, restaurantId: string) => {
    const [before, after] = statement.split("?");
    return tx.execute(sql`${sql.raw(before)}${restaurantId}${sql.raw(after ?? "")}`);
};

const loadForeignKeys = async (tx: any): Promise<FkEdge[]> => {
    const rows = rowsOf(await tx.execute(sql`
        SELECT k.TABLE_NAME AS child, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS parent,
               k.REFERENCED_COLUMN_NAME AS refCol, r.DELETE_RULE AS deleteRule,
               k.CONSTRAINT_NAME AS name,
               (SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE k2
                 WHERE k2.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND k2.TABLE_NAME = k.TABLE_NAME
                   AND k2.CONSTRAINT_NAME = k.CONSTRAINT_NAME) AS columnCount
        FROM information_schema.KEY_COLUMN_USAGE k
        JOIN information_schema.REFERENTIAL_CONSTRAINTS r
          ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
        WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL
    `));
    const composite = rows.filter((r: any) => Number(r.columnCount) > 1);
    if (composite.length > 0) {
        // never guess: a multi-column key would be planned wrongly
        throw new ConflictError("This restaurant cannot be deleted permanently automatically. Archive it instead.", {
            reason: "multi-column foreign keys",
            constraints: [...new Set(composite.map((r: any) => r.name))],
        });
    }
    return rows.map((r: any) => ({
        child: r.child, column: r.col, parent: r.parent, refColumn: r.refCol, deleteRule: String(r.deleteRule),
    }));
};

const loadPlainRestaurantColumns = async (tx: any): Promise<PlainRestaurantColumn[]> =>
    rowsOf(await tx.execute(sql`
        SELECT c.TABLE_NAME AS tableName, c.COLUMN_NAME AS columnName
        FROM information_schema.COLUMNS c
        JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE'
          AND LOWER(c.COLUMN_NAME) IN ('restaurant_id', 'restaurantid')
    `)).map((r: any) => ({ table: r.tableName, column: r.columnName }));

const countRestaurantRows = async (tx: any, plain: PlainRestaurantColumn[], restaurantId: string) => {
    const counts: Record<string, number> = {};
    for (const table of HISTORY_TABLES) {
        const column = plain.find((p) => p.table === table)?.column;
        if (!column) continue; // the table does not exist in this database
        const [row] = rowsOf(await runStatement(tx, `SELECT COUNT(*) AS n FROM \`${table}\` WHERE \`${column}\` = ?`, restaurantId));
        counts[table] = Number(row?.n ?? 0);
    }
    const [wallet] = rowsOf(await runStatement(
        tx,
        "SELECT COALESCE(SUM(balance), 0) AS balance, COALESCE(SUM(pending_withdraw), 0) AS pending FROM `restaurant_wallets` WHERE `restaurant_id` = ?",
        restaurantId
    ));
    return { counts, walletBalance: Number(wallet?.balance ?? 0), walletPendingWithdraw: Number(wallet?.pending ?? 0) };
};

/**
 * Why the restaurant cannot be deleted for good (orders, payments, invoices, wallet movements, money in its wallet).
 * Empty = it never worked. Call it inside the delete transaction, after locking the restaurant row.
 */
export const getPurgeBlockers = async (tx: any, restaurantId: string) =>
    purgeBlockers(await countRestaurantRows(tx, await loadPlainRestaurantColumns(tx), restaurantId));

/** Deletes the restaurant and every row that belongs to it. Run it inside a transaction, after getPurgeBlockers. */
export const purgeRestaurantRows = async (tx: any, restaurantId: string) => {
    const plain = await loadPlainRestaurantColumns(tx);
    const edges = await loadForeignKeys(tx);
    for (const statement of buildPurgeStatements(edges, plain)) await runStatement(tx, statement, restaurantId);

    // restaurant_id columns without a foreign key that were left alone (they may be shared rows)
    return plain
        .filter((p) => p.table !== "restaurants" && !OWNED_PLAIN_TABLES.includes(p.table))
        .filter((p) => !edges.some((e) => e.child === p.table && e.column === p.column))
        .map((p) => `${p.table}.${p.column}`);
};
