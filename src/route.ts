import { Router } from "express";
import { authRouter } from "./modules/auth/route.js";
import { commentRouter } from "./modules/comment/route.js";
import { postRouter } from "./modules/post/route.js";
import { userRouter } from "./modules/user/route.js";

export const router: Router = Router();

router.use("/auth", authRouter);
router.use("/users", userRouter);
router.use("/posts", postRouter);
router.use("/comments", commentRouter);
