import { Types } from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { advanceTime, buildTestContainer, settle, useTestApp } from "../helpers/app.js";
import { expectGqlData, expectGqlError, gql, type GqlOptions } from "../helpers/graphql.js";
import { repositories } from "../helpers/internals.js";
import { countQueries } from "../helpers/queries.js";
import { startChatServer, type ChatServerHandle, type TestClient } from "../helpers/sockets.js";
import { createSession, createUser, seedBlock, seedFriends, seedMessage, signAccessToken, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Message, Conversation, Session, User, Block } = t.db.models;

let chat: ChatServerHandle;

beforeAll(async () => {
    chat = await startChatServer(t.container);
});

afterEach(async () => {
    await chat.disconnectAll();
});

afterAll(async () => {
    await chat.close();
});

const q = (query: string, variables?: Record<string, unknown>, user?: TestUser | null, options?: GqlOptions) =>
    gql(t.request, query, variables, user, options);

const send = (client: TestClient, payload: Record<string, unknown>) => client.emitAck("send_message", payload);

const typing = (client: TestClient, payload: Record<string, unknown>) => client.emitAck("typing", payload);

const expectAckError = (ack: any, code: string): any => {
    expect(ack.ok).toBe(false);
    expect(ack.error.code).toBe(code);
    expect(typeof ack.error.message).toBe("string");
    return ack.error;
};

const counts = async () => ({ messages: await Message.countDocuments(), conversations: await Conversation.countDocuments() });

const MESSAGES = `query ($withUserId: ID!, $cursor: String, $limit: Int) {
    messages(withUserId: $withUserId, cursor: $cursor, limit: $limit) {
        items { id content createdAt readAt clientMessageId isMine sender { id userName } receiver { id userName } }
        nextCursor
        hasNextPage
    }
}`;

const CONVERSATIONS = `query ($cursor: String, $limit: Int) {
    conversations(cursor: $cursor, limit: $limit) {
        items { id unreadCount updatedAt partner { id userName } lastMessage { id content createdAt isMine } }
        nextCursor
        hasNextPage
    }
}`;

const MARK_READ = `mutation ($withUserId: ID!) { markConversationRead(withUserId: $withUserId) }`;

describe("chat: handshake", () => {
    it("rejects a connection without a token with UNAUTHENTICATED", async () => {
        const error = await chat.connectError(null);

        expect(error.data?.code).toBe("UNAUTHENTICATED");
        expect(error.message).toBe("Authentication required");
    });

    it("rejects a non-string token with UNAUTHENTICATED", async () => {
        const error = await chat.connectError(null, { auth: { token: 42 } });

        expect(error.data?.code).toBe("UNAUTHENTICATED");
    });

    it("rejects an expired token with TOKEN_EXPIRED", async () => {
        const me = await createUser();
        advanceTime(16 * 60 * 1000);

        const error = await chat.connectError(me);

        expect(error.data?.code).toBe("TOKEN_EXPIRED");
    });

    it("rejects a garbage token with INVALID_TOKEN", async () => {
        const error = await chat.connectError("not-a-jwt");

        expect(error.data?.code).toBe("INVALID_TOKEN");
    });

    it("rejects a revoked session with SESSION_REVOKED", async () => {
        const me = await createUser();
        await Session.deleteOne({ _id: me.sessionId });

        const error = await chat.connectError(me);

        expect(error.data?.code).toBe("SESSION_REVOKED");
    });

    it("rejects a deleted account with ACCOUNT_NOT_FOUND", async () => {
        const me = await createUser();
        await User.updateOne({ _id: me.id }, { $set: { isDeleted: true } });

        const error = await chat.connectError(me);

        expect(error.data?.code).toBe("ACCOUNT_NOT_FOUND");
    });

    it("accepts a valid token (with or without the Bearer prefix) and joins only the user's room", async () => {
        const me = await createUser();
        const other = await createUser();

        const plain = await chat.connect(me);
        const bearer = await chat.connect(null, { auth: { token: `Bearer ${me.accessToken}` } });

        expect(await chat.roomSocketIds(me.id)).toEqual([plain.id, bearer.id].sort());
        expect(await chat.roomSocketIds(other.id)).toEqual([]);
        const server = chat.gateway.server?.sockets.sockets.get(plain.id);
        expect([...(server?.rooms ?? [])].sort()).toEqual([plain.id, `user:${me.id}`].sort());
    });

    it("limits connections to 30 per minute per IP (RATE_LIMITED on the 31st)", async () => {
        const me = await createUser();
        for (let n = 0; n < 30; n += 1) (await chat.connect(me)).close();

        const error = await chat.connectError(me);

        expect(error.data?.code).toBe("RATE_LIMITED");
        expect(error.data?.details?.["retryAfterSeconds"]).toBeGreaterThan(0);
        expect(t.fakes.cache.keys()).toContain("rate:socket-connect:ip:127.0.0.1");
    });
});

describe("chat: delivery", () => {
    it("acks the saved message, delivers it to the receiver and the sender's other tabs only", async () => {
        const [a, b, c] = await Promise.all([createUser(), createUser(), createUser()]);
        const aTab1 = await chat.connect(a);
        const aTab2 = await chat.connect(a);
        const bClient = await chat.connect(b);
        const cClient = await chat.connect(c);

        const ack = await send(aTab1, { receiverId: b.id, content: "  hello B  ", clientMessageId: "m-1" });

        expect(ack.ok).toBe(true);
        expect(ack.duplicate).toBe(false);
        expect(ack.message).toMatchObject({
            senderId: a.id,
            receiverId: b.id,
            content: "hello B",
            clientMessageId: "m-1",
            readAt: null,
        });

        const row = await Message.findById(ack.message._id).lean();
        expect(row).toMatchObject({ content: "hello B", pairKey: [a.id, b.id].sort().join(":"), readAt: null });
        expect(String(row?.senderId)).toBe(a.id);
        expect(String(row?.receiverId)).toBe(b.id);
        expect(row?.createdAt.toISOString()).toBe(ack.message.createdAt);

        const conversation = await Conversation.findOne({ pairKey: row?.pairKey }).lean();
        expect(String(conversation?.lastMessage?._id)).toBe(ack.message._id);
        expect(conversation?.lastMessage?.content).toBe("hello B");
        expect(conversation?.participants.map(String)).toEqual([a.id, b.id].sort());
        expect(conversation?.lastMessageAt?.toISOString()).toBe(ack.message.createdAt);

        const delivered = await bClient.waitFor("new_message");
        expect(delivered).toEqual({ message: ack.message });
        expect(await aTab2.waitFor("new_message")).toEqual({ message: ack.message });

        await cClient.expectNone("new_message");
        expect(aTab1.received("new_message")).toEqual([]);
        expect(bClient.received("new_message")).toHaveLength(1);
        expect(aTab2.received("new_message")).toHaveLength(1);
    });

    it("shows the message in the GraphQL history and the receiver's conversations, then marks it read", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const ack = await send(aClient, { receiverId: b.id, content: "history check" });
        expect(ack.ok).toBe(true);

        const history = expectGqlData(await q(MESSAGES, { withUserId: b.id }, a))["messages"];
        expect(history.items).toEqual([
            {
                id: ack.message._id,
                content: "history check",
                createdAt: ack.message.createdAt,
                readAt: null,
                clientMessageId: null,
                isMine: true,
                sender: { id: a.id, userName: a.userName },
                receiver: { id: b.id, userName: b.userName },
            },
        ]);

        const inbox = expectGqlData(await q(CONVERSATIONS, {}, b))["conversations"];
        expect(inbox.items).toEqual([
            {
                id: a.id,
                unreadCount: 1,
                updatedAt: ack.message.createdAt,
                partner: { id: a.id, userName: a.userName },
                lastMessage: { id: ack.message._id, content: "history check", createdAt: ack.message.createdAt, isMine: false },
            },
        ]);
        expect(expectGqlData(await q(CONVERSATIONS, {}, a))["conversations"].items[0]).toMatchObject({ id: b.id, unreadCount: 0 });

        expect(expectGqlData(await q(MARK_READ, { withUserId: a.id }, b))["markConversationRead"]).toBe(1);
        expect((await Message.findById(ack.message._id).lean())?.readAt).toBeInstanceOf(Date);
        expect(expectGqlData(await q(CONVERSATIONS, {}, b))["conversations"].items[0].unreadCount).toBe(0);
        expect(expectGqlData(await q(MARK_READ, { withUserId: a.id }, b))["markConversationRead"]).toBe(0);
        expect(expectGqlData(await q(MARK_READ, { withUserId: b.id }, a))["markConversationRead"]).toBe(0);
    });

    it("treats a repeated clientMessageId as an idempotent retry: one row, duplicate ack, one new_message", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const bClient = await chat.connect(b);

        const first = await send(aClient, { receiverId: b.id, content: "once", clientMessageId: "retry_1" });
        const second = await send(aClient, { receiverId: b.id, content: "once", clientMessageId: "retry_1" });

        expect(first).toMatchObject({ ok: true, duplicate: false });
        expect(second).toMatchObject({ ok: true, duplicate: true });
        expect(second.message).toEqual(first.message);
        expect(await Message.countDocuments({ senderId: a.id })).toBe(1);
        await bClient.waitFor("new_message");
        await settle(300);
        expect(bClient.received("new_message")).toHaveLength(1);
    });

    it("rejects a clientMessageId reused for another receiver with CLIENT_MESSAGE_ID_CONFLICT", async () => {
        const [a, b, c] = await Promise.all([createUser(), createUser(), createUser()]);
        const aClient = await chat.connect(a);
        await send(aClient, { receiverId: b.id, content: "to b", clientMessageId: "same" });

        expectAckError(await send(aClient, { receiverId: c.id, content: "to c", clientMessageId: "same" }), "CLIENT_MESSAGE_ID_CONFLICT");
        expect(await Message.countDocuments()).toBe(1);
    });

    it("runs send_message without an ack callback", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const bClient = await chat.connect(b);

        aClient.socket.emit("send_message", { receiverId: b.id, content: "no ack" });
        aClient.socket.emit("send_message", { receiverId: "bad" });

        expect((await bClient.waitFor("new_message")).message.content).toBe("no ack");
        expect(await Message.countDocuments()).toBe(1);
    });
});

describe("chat: send_message errors write nothing", () => {
    const longText = "x".repeat(2001);

    it.each([
        { name: "a bad receiverId", payload: () => ({ receiverId: "abc", content: "hi" }), path: "receiverId" },
        { name: "empty content", payload: (b: string) => ({ receiverId: b, content: "   " }), path: "content" },
        { name: "2001 characters", payload: (b: string) => ({ receiverId: b, content: longText }), path: "content" },
        { name: "an extra field", payload: (b: string) => ({ receiverId: b, content: "hi", isAdmin: true }), path: "" },
        { name: "a bad clientMessageId", payload: (b: string) => ({ receiverId: b, content: "hi", clientMessageId: "has space" }), path: "clientMessageId" },
        { name: "a non-object payload", payload: (_b: string) => "hello", path: "" },
    ])("$name → VALIDATION_ERROR on '$path'", async ({ payload, path }) => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);

        const error = expectAckError(await aClient.emitAck("send_message", payload(b.id)), "VALIDATION_ERROR");

        expect(error.details.issues[0].path).toBe(path);
        expect(await counts()).toEqual({ messages: 0, conversations: 0 });
    });

    it("rejects messaging yourself with CANNOT_MESSAGE_SELF", async () => {
        const a = await createUser();
        const aClient = await chat.connect(a);

        expectAckError(await send(aClient, { receiverId: a.id, content: "me" }), "CANNOT_MESSAGE_SELF");
        expect(await counts()).toEqual({ messages: 0, conversations: 0 });
    });

    it.each([
        { name: "an unknown user", make: async () => String(new Types.ObjectId()) },
        { name: "a deleted user", make: async () => (await createUser({ isDeleted: true })).id },
        { name: "an unverified user", make: async () => (await createUser({ isVerified: false })).id },
    ])("rejects $name as receiver with USER_NOT_FOUND", async ({ make }) => {
        const a = await createUser();
        const receiverId = await make();
        const aClient = await chat.connect(a);

        expectAckError(await send(aClient, { receiverId, content: "hi" }), "USER_NOT_FOUND");
        expect(await counts()).toEqual({ messages: 0, conversations: 0 });
    });

    it("answers USER_NOT_FOUND when the receiver blocked me and YOU_BLOCKED_USER when I blocked them", async () => {
        const [a, b, c] = await Promise.all([createUser(), createUser(), createUser()]);
        await seedBlock(b, a);
        await seedBlock(a, c);
        const aClient = await chat.connect(a);
        const bClient = await chat.connect(b);

        expectAckError(await send(aClient, { receiverId: b.id, content: "hi" }), "USER_NOT_FOUND");
        expectAckError(await send(aClient, { receiverId: c.id, content: "hi" }), "YOU_BLOCKED_USER");
        expectAckError(await send(bClient, { receiverId: a.id, content: "hi" }), "YOU_BLOCKED_USER");

        expect(await counts()).toEqual({ messages: 0, conversations: 0 });
        await bClient.expectNone("new_message", 100);
    });

    it("acks TOKEN_EXPIRED and disconnects when the access token expires mid-connection", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(signAccessToken(a.id, a.sessionId, 1));
        await settle(2_100);

        expectAckError(await send(aClient, { receiverId: b.id, content: "late" }), "TOKEN_EXPIRED");

        expect(await aClient.disconnected()).toBe("io server disconnect");
        expect(await counts()).toEqual({ messages: 0, conversations: 0 });
    });

    it("acks TOKEN_EXPIRED on typing after expiry and disconnects", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(signAccessToken(a.id, a.sessionId, 1));
        await settle(2_100);

        expectAckError(await typing(aClient, { receiverId: b.id, isTyping: true }), "TOKEN_EXPIRED");
        expect(await aClient.disconnected()).toBe("io server disconnect");
    });

    it("acks SESSION_REVOKED and disconnects when the session is deleted while connected", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const res = await t.request.post("/api/auth/logout").set(a.auth);
        expect(res.status).toBe(200);
        expect(await Session.countDocuments({ _id: a.sessionId })).toBe(0);

        expectAckError(await send(aClient, { receiverId: b.id, content: "after logout" }), "SESSION_REVOKED");

        expect(await aClient.disconnected()).toBe("io server disconnect");
        expect(await counts()).toEqual({ messages: 0, conversations: 0 });
    });

    it("keeps other sessions of the same user connected when one session is revoked", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const second = await createSession(a);
        const revoked = await chat.connect(a);
        const kept = await chat.connect(second.accessToken);
        await Session.deleteOne({ _id: a.sessionId });

        expectAckError(await send(revoked, { receiverId: b.id, content: "x" }), "SESSION_REVOKED");
        expect(await send(kept, { receiverId: b.id, content: "y" })).toMatchObject({ ok: true });
    });

    it("masks an unexpected repository failure as INTERNAL_ERROR", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        vi.spyOn(repositories(t.container).messages, "insert").mockRejectedValueOnce(new Error("disk on fire at 10.0.0.7"));

        const ack = await send(aClient, { receiverId: b.id, content: "boom" });

        expect(ack).toEqual({ ok: false, error: { code: "INTERNAL_ERROR", message: "Something went wrong" } });
        expect(await Message.countDocuments()).toBe(0);
        expect(aClient.socket.connected).toBe(true);
    });
});

describe("chat: send rate limit", () => {
    const sendMany = async (client: TestClient, to: string, count: number) => {
        for (let n = 0; n < count; n += 1) {
            const ack = await send(client, { receiverId: to, content: `m${n}` });
            expect(ack.ok).toBe(true);
        }
    };

    it("allows 60 messages per minute and answers RATE_LIMITED with retryAfterSeconds on the 61st", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        await sendMany(aClient, b.id, 60);

        const error = expectAckError(await send(aClient, { receiverId: b.id, content: "61" }), "RATE_LIMITED");

        expect(error.details.retryAfterSeconds).toBeGreaterThan(0);
        expect(error.details.retryAfterSeconds).toBeLessThanOrEqual(60);
        expect(await Message.countDocuments()).toBe(60);
        expect(t.fakes.cache.value(`rate:send-message:user:${a.id}`)).toBe("61");
    });

    it("fails open when the cache is not ready", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        await sendMany(aClient, b.id, 60);
        t.fakes.cache.setReady(false);

        expect(await send(aClient, { receiverId: b.id, content: "61" })).toMatchObject({ ok: true });
        expect(await Message.countDocuments()).toBe(61);
    });
});

describe("chat: block race (write-then-verify)", () => {
    it("deletes a message whose block landed during the send, restores the last message and emits nothing", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const bClient = await chat.connect(b);
        const before = await send(aClient, { receiverId: b.id, content: "before the block" });
        await bClient.waitFor("new_message");

        const conversations = repositories(t.container).conversations;
        const touch = conversations.touch.bind(conversations);
        let blocked = false;
        vi.spyOn(conversations, "touch").mockImplementation(async (...args) => {
            if (!blocked) {
                blocked = true;
                await Block.create({ blockerId: b.id, blockedId: a.id });
            }
            return touch(...args);
        });

        expectAckError(await send(aClient, { receiverId: b.id, content: "raced" }), "USER_NOT_FOUND");

        expect(await Message.find().lean()).toHaveLength(1);
        expect(await Message.countDocuments({ content: "raced" })).toBe(0);
        const conversation = await Conversation.findOne().lean();
        expect(String(conversation?.lastMessage?._id)).toBe(before.message._id);
        expect(conversation?.lastMessageAt?.toISOString()).toBe(before.message.createdAt);
        await settle(300);
        expect(bClient.received("new_message")).toHaveLength(1);
    });

    it("clears the conversation summary when the raced message was the only one", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const conversations = repositories(t.container).conversations;
        const touch = conversations.touch.bind(conversations);
        vi.spyOn(conversations, "touch").mockImplementation(async (...args) => {
            if ((await Block.countDocuments()) === 0) await Block.create({ blockerId: a.id, blockedId: b.id });
            return touch(...args);
        });

        expectAckError(await send(aClient, { receiverId: b.id, content: "raced" }), "YOU_BLOCKED_USER");

        expect(await Message.countDocuments()).toBe(0);
        expect(await Conversation.findOne().lean()).toMatchObject({ lastMessage: null, lastMessageAt: null });
        await Block.deleteMany({});
        expect(expectGqlData(await q(CONVERSATIONS, {}, a))["conversations"].items).toEqual([]);
    });
});

describe("chat: typing", () => {
    it("sends user_typing only to the receiver and stores nothing", async () => {
        const [a, b, c] = await Promise.all([createUser(), createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const aTab2 = await chat.connect(a);
        const bClient = await chat.connect(b);
        const cClient = await chat.connect(c);

        expect(await typing(aClient, { receiverId: b.id, isTyping: true })).toEqual({ ok: true });

        expect(await bClient.waitFor("user_typing")).toEqual({ userId: a.id, isTyping: true });
        await cClient.expectNone("user_typing");
        expect(aTab2.received("user_typing")).toEqual([]);
        expect(aClient.received("user_typing")).toEqual([]);
        expect(await counts()).toEqual({ messages: 0, conversations: 0 });
    });

    it.each([
        { name: "the receiver blocked me", seed: (a: TestUser, b: TestUser) => seedBlock(b, a), code: "USER_NOT_FOUND" },
        { name: "I blocked the receiver", seed: (a: TestUser, b: TestUser) => seedBlock(a, b), code: "YOU_BLOCKED_USER" },
    ])("rejects typing when $name ($code) and sends nothing", async ({ seed, code }) => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        await seed(a, b);
        const aClient = await chat.connect(a);
        const bClient = await chat.connect(b);

        expectAckError(await typing(aClient, { receiverId: b.id, isTyping: true }), code);
        await bClient.expectNone("user_typing");
    });

    it("validates the payload and rejects typing to yourself", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);

        expect(expectAckError(await typing(aClient, { receiverId: b.id, isTyping: "yes" }), "VALIDATION_ERROR").details.issues[0].path).toBe("isTyping");
        expectAckError(await typing(aClient, { receiverId: b.id, isTyping: true, extra: 1 }), "VALIDATION_ERROR");
        expectAckError(await typing(aClient, { receiverId: a.id, isTyping: true }), "CANNOT_MESSAGE_SELF");
    });

    it("throttles typing to 10 events per 5 seconds per socket, in memory", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const aClient = await chat.connect(a);
        const aTab2 = await chat.connect(a);
        const bClient = await chat.connect(b);

        for (let n = 0; n < 10; n += 1) expect(await typing(aClient, { receiverId: b.id, isTyping: n % 2 === 0 })).toEqual({ ok: true });
        const error = expectAckError(await typing(aClient, { receiverId: b.id, isTyping: true }), "RATE_LIMITED");

        expect(error.details.retryAfterSeconds).toBeGreaterThan(0);
        expect(error.details.retryAfterSeconds).toBeLessThanOrEqual(5);
        expect(await typing(aTab2, { receiverId: b.id, isTyping: false })).toEqual({ ok: true });
        await vi.waitFor(() => expect(bClient.received("user_typing")).toHaveLength(11));
        expect(t.fakes.cache.keys().filter((key) => key.includes("typing"))).toEqual([]);

        advanceTime(5_001);
        expect(await typing(aClient, { receiverId: b.id, isTyping: true })).toEqual({ ok: true });
    });
});

describe("chat: presence", () => {
    it("announces the first tab to friends only, ignores extra tabs and announces the last disconnect", async () => {
        const [a, b, c, d] = await Promise.all([createUser(), createUser(), createUser(), createUser()]);
        await seedFriends(a, b);
        await seedFriends(a, d);
        await seedBlock(d, a);
        const bClient = await chat.connect(b);
        const cClient = await chat.connect(c);
        const dClient = await chat.connect(d);

        const aTab1 = await chat.connect(a);
        expect(await bClient.waitFor("user_online")).toEqual({ userId: a.id });
        const onlineFriends = await aTab1.waitFor("online_friends");
        expect(onlineFriends.userIds).toEqual([b.id]);

        const aTab2 = await chat.connect(a);
        expect((await aTab2.waitFor("online_friends")).userIds).toEqual([b.id]);
        await settle(300);
        expect(bClient.received("user_online")).toHaveLength(1);

        aTab1.close();
        await bClient.expectNone("user_offline");

        aTab2.close();
        const offline = await bClient.waitFor("user_offline");
        expect(offline.userId).toBe(a.id);
        expect(Number.isNaN(Date.parse(offline.lastSeenAt))).toBe(false);

        await settle(150);
        expect(cClient.received("user_online")).toEqual([]);
        expect(cClient.received("user_offline")).toEqual([]);
        expect(dClient.received("user_online")).toEqual([]);
        expect(dClient.received("user_offline")).toEqual([]);
        expect(bClient.received("user_offline")).toHaveLength(1);
    });

    it("sends an empty online_friends to a user without friends and broadcasts nothing", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const bClient = await chat.connect(b);
        const aClient = await chat.connect(a);

        expect(await aClient.waitFor("online_friends")).toEqual({ userIds: [] });
        aClient.close();
        await bClient.expectNone("user_online");
        expect(bClient.received("user_offline")).toEqual([]);
    });
});

describe("chat: history and conversations over GraphQL", () => {
    it("pages 35 messages newest first, 10/10/10/5 without overlap", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        const base = Date.now() - 60 * 60 * 1000;
        for (let n = 0; n < 35; n += 1) await seedMessage(n % 2 === 0 ? a : b, n % 2 === 0 ? b : a, `m${n}`, new Date(base + n * 1000));

        const pages: string[][] = [];
        let cursor: string | null = null;
        do {
            const page: any = expectGqlData(await q(MESSAGES, { withUserId: b.id, cursor, limit: 10 }, a))["messages"];
            pages.push(page.items.map((item: { content: string }) => item.content));
            cursor = page.nextCursor;
            expect(page.hasNextPage).toBe(cursor !== null);
        } while (cursor);

        expect(pages.map((page) => page.length)).toEqual([10, 10, 10, 5]);
        expect(pages.flat()).toEqual(Array.from({ length: 35 }, (_, n) => `m${34 - n}`));
    });

    it("defaults to 30 messages and rejects a limit over 50 sent through variables", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        for (let n = 0; n < 31; n += 1) await seedMessage(a, b, `m${n}`, new Date(Date.now() - (40 - n) * 1000));

        expect(expectGqlData(await q(MESSAGES, { withUserId: b.id }, a))["messages"].items).toHaveLength(30);
        expectGqlError(await q(MESSAGES, { withUserId: b.id, limit: 51 }, a), "VALIDATION_ERROR", { path: ["messages"] });
    });

    it("hides the history and the conversation while a block lasts, and restores both after unblock", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        await seedMessage(a, b, "kept");

        const block = await t.request.post(`/api/blocks/${a.id}`).set(b.auth);
        expect(block.status).toBe(201);

        expectGqlError(await q(MESSAGES, { withUserId: b.id }, a), "USER_NOT_FOUND", { status: 404, path: ["messages"] });
        expectGqlError(await q(MESSAGES, { withUserId: a.id }, b), "YOU_BLOCKED_USER", { status: 403 });
        expectGqlError(await q(MARK_READ, { withUserId: a.id }, b), "YOU_BLOCKED_USER");
        expect(expectGqlData(await q(CONVERSATIONS, {}, a))["conversations"].items).toEqual([]);
        expect(expectGqlData(await q(CONVERSATIONS, {}, b))["conversations"].items).toEqual([]);
        expect(await Message.countDocuments()).toBe(1);

        const unblock = await t.request.delete(`/api/blocks/${a.id}`).set(b.auth);
        expect(unblock.status).toBe(200);

        expect(expectGqlData(await q(MESSAGES, { withUserId: b.id }, a))["messages"].items.map((m: any) => m.content)).toEqual(["kept"]);
        expect(expectGqlData(await q(CONVERSATIONS, {}, b))["conversations"].items).toMatchObject([{ id: a.id, unreadCount: 1 }]);
    });

    it("pages 25 conversations by last activity, and a new message moves its conversation to the top", async () => {
        const me = await createUser();
        const partners = await Promise.all(Array.from({ length: 25 }, () => createUser()));
        const base = Date.now() - 60 * 60 * 1000;
        for (const [n, partner] of partners.entries()) await seedMessage(partner, me, `hi ${n}`, new Date(base + n * 1000));

        const pages: string[][] = [];
        let cursor: string | null = null;
        do {
            const page: any = expectGqlData(await q(CONVERSATIONS, { cursor, limit: 10 }, me))["conversations"];
            pages.push(page.items.map((item: { id: string }) => item.id));
            cursor = page.nextCursor;
        } while (cursor);

        expect(pages.map((page) => page.length)).toEqual([10, 10, 5]);
        expect(pages.flat()).toEqual([...partners].reverse().map((partner) => partner.id));

        const oldest = partners[0] as TestUser;
        const meClient = await chat.connect(me);
        expect(await send(meClient, { receiverId: oldest.id, content: "back to you" })).toMatchObject({ ok: true });

        const top = expectGqlData(await q(CONVERSATIONS, { limit: 2 }, me))["conversations"].items;
        expect(top.map((item: { id: string }) => item.id)).toEqual([oldest.id, (partners[24] as TestUser).id]);
        expect(top[0]).toMatchObject({ unreadCount: 1, lastMessage: { content: "back to you", isMine: true } });
    });

    it("shows a deleted partner as null and keeps the conversation", async () => {
        const [a, b] = await Promise.all([createUser(), createUser()]);
        await seedMessage(b, a, "from b");
        await User.updateOne({ _id: b.id }, { $set: { isDeleted: true } });

        const items = expectGqlData(await q(CONVERSATIONS, {}, a))["conversations"].items;
        expect(items).toMatchObject([{ id: b.id, partner: null, unreadCount: 1 }]);
        expectGqlError(await q(MESSAGES, { withUserId: b.id }, a), "USER_NOT_FOUND");
    });
});

describe("chat: GraphQL auth and ids", () => {
    it.each([
        { field: "messages", query: `{ messages(withUserId: "${"a".repeat(24)}") { hasNextPage } }` },
        { field: "conversations", query: `{ conversations { hasNextPage } }` },
        { field: "markConversationRead", query: `mutation { markConversationRead(withUserId: "${"a".repeat(24)}") }` },
    ])("$field without a token → UNAUTHENTICATED", async ({ field, query }) => {
        const res = await q(query);
        expectGqlError(res, "UNAUTHENTICATED", { status: 401, path: [field] });
    });

    it("answers 401 TOKEN_EXPIRED for an expired token", async () => {
        const me = await createUser();
        advanceTime(16 * 60 * 1000);
        expectGqlError(await q(`{ conversations { hasNextPage } }`, undefined, me), "TOKEN_EXPIRED", { http: 401 });
    });

    it.each([
        { name: "messages withUserId", query: `{ messages(withUserId: "abc") { hasNextPage } }`, path: "withUserId" },
        { name: "messages cursor", query: `{ messages(withUserId: "${"a".repeat(24)}", cursor: "zz") { hasNextPage } }`, path: "cursor" },
        { name: "conversations cursor", query: `{ conversations(cursor: "zz") { hasNextPage } }`, path: "cursor" },
        { name: "markConversationRead withUserId", query: `mutation { markConversationRead(withUserId: "abc") }`, path: "withUserId" },
    ])("$name: VALIDATION_ERROR on $path with no message query", async ({ query, path }) => {
        const me = await createUser();
        const { result, queries } = await countQueries(() => q(query, undefined, me));

        const error = expectGqlError(result, "VALIDATION_ERROR", { status: 400 });
        expect(error.extensions.details?.["issues"][0].path).toBe(path);
        expect(queries.count("messages") + queries.count("conversations") + queries.count("blocks")).toBe(0);
    });

    it("rejects CANNOT_MESSAGE_SELF on messages and markConversationRead", async () => {
        const me = await createUser();
        expectGqlError(await q(MESSAGES, { withUserId: me.id }, me), "CANNOT_MESSAGE_SELF", { status: 400 });
        expectGqlError(await q(MARK_READ, { withUserId: me.id }, me), "CANNOT_MESSAGE_SELF");
    });
});

describe("chat: no N+1", () => {
    it("messages loads sender and receiver with one batched users find, constant in the page size", async () => {
        const measure = async (count: number) => {
            await t.db.clear();
            const [a, b] = await Promise.all([createUser(), createUser()]);
            for (let n = 0; n < count; n += 1) await seedMessage(n % 2 ? a : b, n % 2 ? b : a, `m${n}`, new Date(Date.now() - n * 1000));
            const { result, queries } = await countQueries(() =>
                q(`query ($id: ID!) { messages(withUserId: $id, limit: 30) { items { id sender { userName } receiver { userName } } } }`, { id: b.id }, a)
            );
            expect(expectGqlData(result)["messages"].items).toHaveLength(count);
            return queries;
        };

        const small = await measure(2);
        const large = await measure(30);

        expect(large.total).toBe(small.total);
        expect(large.count("messages")).toBe(1);
        expect(large.count("users", "find")).toBe(2);
        expect(large.count("users", "find")).toBe(small.count("users", "find"));
    });

    it("conversations loads partners with one users find and unread counts with one aggregate", async () => {
        const measure = async (count: number) => {
            await t.db.clear();
            const me = await createUser();
            const partners = await Promise.all(Array.from({ length: count }, () => createUser()));
            for (const partner of partners) await seedMessage(partner, me, "hi");
            const { result, queries } = await countQueries(() =>
                q(`{ conversations(limit: 20) { items { id unreadCount partner { userName } lastMessage { content isMine } } } }`, undefined, me)
            );
            expect(expectGqlData(result)["conversations"].items).toHaveLength(count);
            return queries;
        };

        const small = await measure(2);
        const large = await measure(20);

        expect(large.total).toBe(small.total);
        expect(large.count("users", "find")).toBe(1);
        expect(large.count("conversations")).toBe(1);
        expect(large.count("messages", "aggregate")).toBe(1);
    });
});

describe("chat: shutdown", () => {
    it("disconnects every client, stops listening and emits no user_offline while closing", async () => {
        const container = buildTestContainer();
        const own = await startChatServer(container);
        const [a, b] = await Promise.all([createUser(), createUser()]);
        await seedFriends(a, b);
        const bClient = await own.connect(b);
        const aClient = await own.connect(a);
        await bClient.waitFor("user_online");
        const aReason = aClient.disconnected();
        const bReason = bClient.disconnected();

        await own.gateway.close();

        expect(await aReason).toBe("io server disconnect");
        expect(await bReason).toBe("io server disconnect");
        expect(own.server.listening).toBe(false);
        expect(own.gateway.server).toBeNull();
        await settle(150);
        expect(bClient.received("user_offline")).toEqual([]);
        expect(aClient.received("user_offline")).toEqual([]);
        await own.gateway.close();
    });
});
