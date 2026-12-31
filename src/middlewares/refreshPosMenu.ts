import { Request, Response, NextFunction } from "express";
import redis from "../config/redis";
import { notifyAllPos } from "../services/socket/socketService";
import { SOCKET_EVENTS } from "../services/socket/socketEvents";

/**
 * The restaurant project keeps the POS menu in Redis under this number. Raising it makes every POS
 * build its menu again. Keep the key the same as in posMenuCache.helper.ts of that project.
 */
const POS_MENU_GENERATION = "pos_menu_gen:all";

/** SuperAdmin routes that change something the POS menu shows. */
const MENU_ROUTES = /^\/(food|categories|subcategories|addons|discounts|restaurants)(\/|$)/;

/** The branch name and its order types are in the POS setup, not in the menu. */
const BOOTSTRAP_ROUTES = /^\/branches(\/|$)/;

/** Many edits in a row send one notice. */
const NOTICE_DELAY_MS = 2000;
const pending = new Set<string>();

const announce = (event: string) => {
    if (pending.has(event)) return;
    pending.add(event);
    setTimeout(() => {
        pending.delete(event);
        notifyAllPos(event, { changedAt: new Date() });
    }, NOTICE_DELAY_MS);
};

export const refreshPosMenu = (req: Request, res: Response, next: NextFunction) => {
    const menu = MENU_ROUTES.test(req.path), bootstrap = BOOTSTRAP_ROUTES.test(req.path);
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && (menu || bootstrap)) {
        res.on("finish", () => {
            if (res.statusCode < 200 || res.statusCode >= 300 || redis.status !== "ready") return;
            if (bootstrap) return announce(SOCKET_EVENTS.POS_BOOTSTRAP_UPDATED);
            redis.incr(POS_MENU_GENERATION).then(() => announce(SOCKET_EVENTS.POS_MENU_UPDATED)).catch((err) => console.error("POS menu cache error:", err));
        });
    }
    next();
};
