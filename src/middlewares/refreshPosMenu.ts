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

/** Many edits in a row send one notice. */
const NOTICE_DELAY_MS = 2000;
let noticePending = false;

const announce = () => {
    if (noticePending) return;
    noticePending = true;
    setTimeout(() => {
        noticePending = false;
        notifyAllPos(SOCKET_EVENTS.POS_MENU_UPDATED, { changedAt: new Date() });
    }, NOTICE_DELAY_MS);
};

export const refreshPosMenu = (req: Request, res: Response, next: NextFunction) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && MENU_ROUTES.test(req.path)) {
        res.on("finish", () => {
            if (res.statusCode < 200 || res.statusCode >= 300 || redis.status !== "ready") return;
            redis.incr(POS_MENU_GENERATION).then(announce).catch((err) => console.error("POS menu cache error:", err));
        });
    }
    next();
};
