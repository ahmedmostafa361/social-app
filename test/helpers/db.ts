import mongoose, { type Types } from "mongoose";
import { connectDB, disconnectDB } from "../../src/lib/db/connection.js";
import { Otp } from "../../src/modules/auth/model/otp.model.js";
import { Session } from "../../src/modules/auth/model/session.model.js";
import { Comment } from "../../src/modules/comment/model/comment.model.js";
import { Post } from "../../src/modules/post/model/post.model.js";
import { Follow } from "../../src/modules/user/model/follow.model.js";
import { User } from "../../src/modules/user/model/user.model.js";

export const models = { User, Session, Otp, Follow, Post, Comment };

const assertDisposableDatabase = (): void => {
    const { name, host } = mongoose.connection;
    if (!name.toLowerCase().includes("test") || !["127.0.0.1", "localhost"].includes(host)) {
        throw new Error(`Refusing to touch database "${name}" on "${host}": tests only run on a local test database`);
    }
};

export const db = {
    models,

    async connect(): Promise<void> {
        await connectDB();
        assertDisposableDatabase();
        await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
    },

    async clear(): Promise<void> {
        assertDisposableDatabase();
        const collections = await mongoose.connection.db?.collections();
        await Promise.all((collections ?? []).map((collection) => collection.deleteMany({})));
    },

    async drop(): Promise<void> {
        assertDisposableDatabase();
        await mongoose.connection.dropDatabase();
    },

    async disconnect(): Promise<void> {
        await disconnectDB();
    },

    async user(id: string | Types.ObjectId) {
        return User.findById(id).select("+fcmTokens +password +googleId").lean();
    },

    async follow(follower: string, following: string) {
        return Follow.findOne({ follower, following }).lean();
    },

    async counters(id: string): Promise<{ followersCount: number; followingCount: number }> {
        const user = await User.findById(id).select("followersCount followingCount").lean();
        return { followersCount: user?.followersCount ?? -1, followingCount: user?.followingCount ?? -1 };
    },

    async sessionCount(userId: string): Promise<number> {
        return Session.countDocuments({ user: userId });
    },
};
