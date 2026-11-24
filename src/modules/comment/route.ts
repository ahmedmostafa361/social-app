import { Router } from "express";
import { authGuard, optionalGuard } from "../../lib/middleware/auth.guard.js";
import { rateLimit } from "../../lib/middleware/rate-limit.js";
import { uploadFiles } from "../../lib/media/multer.js";
import { commentController } from "./controller/comment.controller.js";

export const postCommentRouter: Router = Router({ mergeParams: true });
export const commentRouter: Router = Router();

const commentLimit = rateLimit({ name: "create-comment", windowSeconds: 3600, max: 120 });
const uploadImage = uploadFiles({ field: "attachment", maxCount: 1, kinds: ["image"] });

postCommentRouter.post("/", authGuard, commentLimit, uploadImage, commentController.create);
postCommentRouter.get("/", optionalGuard, commentController.listByPost);

commentRouter.get("/:commentId", optionalGuard, commentController.getById);
commentRouter.patch("/:commentId", authGuard, uploadImage, commentController.update);
commentRouter.delete("/:commentId", authGuard, commentController.delete);
