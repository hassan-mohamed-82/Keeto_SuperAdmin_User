import { describe, expect, it } from "vitest";
import { getTableConfig, MySqlTable } from "drizzle-orm/mysql-core";
import * as schema from "../models/schema";
import { buildPurgeStatements, purgeBlockers, type FkEdge } from "../helpers/restaurantPurge.rules";

// The real foreign keys of this project's schema, in information_schema form.
const schemaEdges: FkEdge[] = (Object.values(schema) as unknown[])
    .filter((v): v is MySqlTable => v instanceof MySqlTable)
    .flatMap((t) => {
        const c = getTableConfig(t);
        return c.foreignKeys.map((fk) => {
            const r = fk.reference();
            return {
                child: c.name,
                column: r.columns[0].name,
                parent: getTableConfig(r.foreignTable).name,
                refColumn: r.foreignColumns[0].name,
                deleteRule: (fk.onDelete ?? "no action").toUpperCase(),
            };
        });
    });

const stripAliases = (s: string) => s.replace(/AS `p\d+`/g, "AS `p`");
const whereOf = (statement: string) => statement.slice(statement.indexOf(" WHERE ") + 7);
const tableOf = (statement: string) => /^(?:DELETE FROM|UPDATE) `([^`]+)`/.exec(statement)![1];

/** Every row pointing at a deleted row (without ON DELETE CASCADE / SET NULL) is deleted first. */
const expectBottomUp = (edges: FkEdge[], statements: string[]) => {
    const normalized = statements.map(stripAliases);
    normalized.forEach((statement, i) => {
        if (!statement.startsWith("DELETE FROM")) return;
        const table = tableOf(statement);
        for (const e of edges) {
            if (e.parent !== table || e.child === table) continue;
            if (["CASCADE", "SET NULL"].includes(e.deleteRule)) continue;
            const childDelete =
                `DELETE FROM \`${e.child}\` WHERE \`${e.column}\` IN (SELECT \`${e.refColumn}\` FROM ` +
                `(SELECT \`${e.refColumn}\` FROM \`${table}\` WHERE ${whereOf(statement)}) AS \`p\`)`;
            const at = normalized.indexOf(childDelete);
            expect(at, `${e.child}.${e.column} must be deleted before ${table}`).toBeGreaterThanOrEqual(0);
            expect(at).toBeLessThan(i);
        }
    });
};

describe("restaurant permanent delete plan", () => {
    const statements = buildPurgeStatements(schemaEdges, [
        { table: "restaurant_settings", column: "restaurant_id" },
        { table: "shipping_companies", column: "restaurant_id" },
    ]);

    it("deletes bottom-up over the real schema and ends with the restaurant", () => {
        expectBottomUp(schemaEdges, statements);
        expect(statements[statements.length - 1]).toBe("DELETE FROM `restaurants` WHERE `id` = ?");
        for (const s of statements) expect(s.split("?").length).toBe(2);
    });

    it("covers the restaurant's data and leaves shared rows alone", () => {
        const tables = new Set(statements.map(tableOf));
        for (const t of ["food", "branches", "subcategories", "order_items", "restaurant_wallets", "restrauntadmins", "restaurant_settings"]) {
            expect(tables.has(t), t).toBe(true);
        }
        // ON DELETE SET NULL (delivery men), other restaurants' data, unknown restaurant_id columns
        for (const t of ["delivery_men", "users", "coupons", "shipping_companies"]) expect(tables.has(t), t).toBe(false);
    });

    it("clears self references and cuts cycles", () => {
        const edges: FkEdge[] = [
            { child: "a", column: "restaurant_id", parent: "restaurants", refColumn: "id", deleteRule: "NO ACTION" },
            { child: "a", column: "parent_id", parent: "a", refColumn: "id", deleteRule: "NO ACTION" },
            { child: "b", column: "a_id", parent: "a", refColumn: "id", deleteRule: "RESTRICT" },
            { child: "a", column: "b_id", parent: "b", refColumn: "id", deleteRule: "NO ACTION" },
        ];
        const plan = buildPurgeStatements(edges);
        expect(plan.some((s) => s.startsWith("UPDATE `a` SET `parent_id` = NULL"))).toBe(true);
        expect(plan.map(tableOf)).toEqual(["a", "b", "a", "restaurants"]);
    });

    it("refuses a restaurant with orders or money", () => {
        expect(purgeBlockers({ counts: { orders: 0, invoices: 0 }, walletBalance: 0, walletPendingWithdraw: 0 })).toEqual([]);
        expect(purgeBlockers({ counts: { orders: 3 }, walletBalance: 12.5, walletPendingWithdraw: 0 }))
            .toEqual(["orders: 3", "wallet balance: 12.5"]);
    });
});
