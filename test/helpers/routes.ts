import type { DependencyContainer } from "tsyringe";
import { buildAuthRouter } from "../../src/modules/auth/route.js";
import { buildBlockRouter } from "../../src/modules/block/route.js";
import { buildCommentRouter } from "../../src/modules/comment/route.js";
import { buildFriendRouter } from "../../src/modules/friend/route.js";
import { buildNotificationRouter } from "../../src/modules/notification/route.js";
import { buildFeedRouter, buildPostRouter } from "../../src/modules/post/route.js";
import { buildUserRouter } from "../../src/modules/user/route.js";
import type { InputPart } from "../../src/lib/validation/validate.middleware.js";

export interface RouteInfo {
    method: string;
    path: string;
    hasParams: boolean;
    validated: InputPart[];
    cache: { name: string; ttl: number } | null;
    cacheOrderOk: boolean;
}

interface LayerLike {
    keys?: { name: string }[];
    route?: { path: string; methods: Record<string, boolean>; stack: { handle: { schemas?: object; cache?: { name: string; ttl: number } } }[] };
    handle?: { stack?: LayerLike[] };
}

const NESTED_MOUNTS: Record<string, string> = { "/posts": "/:postId/comments" };

const collect = (stack: LayerLike[], prefix: string, mountKeys: boolean, base: string, out: RouteInfo[]): void => {
    for (const layer of stack) {
        if (layer.route) {
            const validators = layer.route.stack.map((item) => item.handle.schemas).filter(Boolean) as object[];
            const validated = [...new Set(validators.flatMap((schemas) => Object.keys(schemas)))] as InputPart[];
            const handles = layer.route.stack.map((item) => item.handle);
            const cacheIndex = handles.findIndex((handle) => handle.cache);
            const lastValidate = handles.map((handle) => Boolean(handle.schemas)).lastIndexOf(true);
            const cache = cacheIndex >= 0 ? (handles[cacheIndex]?.cache ?? null) : null;
            const cacheOrderOk = cacheIndex < 0 || (cacheIndex === handles.length - 2 && cacheIndex > lastValidate);
            for (const method of Object.keys(layer.route.methods)) {
                const path = `${prefix}${layer.route.path === "/" ? "" : layer.route.path}`;
                out.push({
                    method: method.toUpperCase(),
                    path: path || "/",
                    hasParams: path.includes(":") || mountKeys,
                    validated,
                    cache,
                    cacheOrderOk,
                });
            }
        } else if (layer.handle?.stack) {
            const nested = NESTED_MOUNTS[base];
            if (!nested) throw new Error(`Unknown nested router mounted under ${base}`);
            collect(layer.handle.stack, `${prefix}${nested}`, true, base, out);
        }
    }
};

export function routeTable(container: DependencyContainer): RouteInfo[] {
    const mounts: [string, { stack: LayerLike[] }][] = [
        ["/auth", buildAuthRouter(container) as never],
        ["/users", buildUserRouter(container) as never],
        ["/posts", buildPostRouter(container) as never],
        ["/feed", buildFeedRouter(container) as never],
        ["/comments", buildCommentRouter(container) as never],
        ["/friends", buildFriendRouter(container) as never],
        ["/blocks", buildBlockRouter(container) as never],
        ["/notifications", buildNotificationRouter(container) as never],
    ];
    const out: RouteInfo[] = [];
    for (const [base, router] of mounts) collect(router.stack, `/api${base}`, false, base, out);
    return out;
}
