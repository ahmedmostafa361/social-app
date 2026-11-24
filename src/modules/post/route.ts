import { Router } from "express";
import { authGuard, optionalGuard } from "../../lib/middleware/auth.guard.js";
import { rateLimit } from "../../lib/middleware/rate-limit.js";
import { uploadFiles } from "../../lib/media/multer.js";
import { postCommentRouter } from "../comment/route.js";
import { postController } from "./controller/post.controller.js";
import { POST_LIMITS } from "./model/post.model.js";

export const postRouter: Router = Router();

const createLimit = rateLimit({ name: "create-post", windowSeconds: 3600, max: 30 });
const uploadMedia = uploadFiles({ field: "attachments", maxCount: POST_LIMITS.maxAttachments, kinds: ["image", "video"] });

postRouter.post("/", authGuard, createLimit, uploadMedia, postController.create);
postRouter.get("/", authGuard, postController.listMine);
postRouter.get("/:postId", optionalGuard, postController.getById);
postRouter.patch("/:postId", authGuard, uploadMedia, postController.update);
postRouter.delete("/:postId", authGuard, postController.delete);

postRouter.use("/:postId/comments", postCommentRouter);
