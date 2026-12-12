import type http from "node:http";
import { Server, type Socket } from "socket.io";
import { inject, injectable } from "tsyringe";
import type { z } from "zod";
import { CHAT_LIMITS, RATE_LIMITS } from "../../../lib/config/constants.js";
import { env } from "../../../lib/config/env.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { AppError } from "../../../lib/errors/app.error.js";
import { normalizeError } from "../../../lib/errors/error.handler.js";
import {
    accessTokenExpired,
    sessionRevoked,
    unauthenticated,
    type AuthGuard,
    type AuthUser,
} from "../../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../../lib/middleware/rate-limit.js";
import type { BackgroundRunner } from "../../../lib/utils/background.js";
import { zodToAppError } from "../../../lib/validation/validation.js";
import { logger } from "../../../pkg/logger/logger.js";
import type { AccessService } from "../../user/service/access.service.js";
import { sendMessageSchema, typingSchema } from "../dto/message.dto.js";
import { cannotMessageSelf } from "../errors.js";
import type { MessageService } from "../service/message.service.js";
import {
    toMessagePayload,
    userRoom,
    type AckError,
    type AckFailure,
    type ClientToServerEvents,
    type InterServerEvents,
    type ServerToClientEvents,
    type SocketData,
} from "./chat.events.js";

type ChatServer = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type ChatSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type Reply<T extends { ok: true }> = (response: T | AckFailure) => void;
type HandshakeError = Error & { data: { code: string; details?: Record<string, unknown> } };

const INTERNAL: AckError = { code: "INTERNAL_ERROR", message: "Something went wrong" };
const DISCONNECTING_CODES = new Set(["TOKEN_EXPIRED", "SESSION_REVOKED"]);

const typingLimited = (retryAfterSeconds: number): AppError =>
    new AppError("You are sending typing events too fast", 429, {
        code: "RATE_LIMITED",
        details: { retryAfterSeconds },
    });

const parsePayload = <TSchema extends z.ZodType>(schema: TSchema, payload: unknown): z.output<TSchema> => {
    const result = schema.safeParse(payload);
    if (!result.success) throw zodToAppError(result.error);
    return result.data;
};

const tokenOf = (auth: Record<string, unknown> | undefined): string | null => {
    const raw = auth?.["token"];
    if (typeof raw !== "string") return null;
    const token = raw.startsWith("Bearer ") ? raw.slice(7).trim() : raw.trim();
    return token || null;
};

const once = <T extends { ok: true }>(ack: unknown, event: string, userId: string): Reply<T> => {
    let called = false;
    return (response) => {
        if (called) return;
        called = true;
        if (typeof ack === "function") {
            (ack as Reply<T>)(response);
            return;
        }
        if (!response.ok) logger.debug("Socket event failed without an ack", { event, userId, code: response.error.code });
    };
};

@injectable()
export class ChatGateway {
    private io: ChatServer | null = null;
    private closing = false;
    private readonly presence = new Map<string, Set<string>>();
    private readonly typingHits = new Map<string, number[]>();

    constructor(
        @inject(TOKENS.utils.AuthGuard) private readonly authGuard: AuthGuard,
        @inject(TOKENS.utils.RateLimiter) private readonly limiter: RateLimiter,
        @inject(TOKENS.services.Message) private readonly messages: MessageService,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner
    ) {}

    get server(): ChatServer | null {
        return this.io;
    }

    attach(httpServer: http.Server): ChatServer {
        if (this.io) throw new Error("ChatGateway is already attached");
        this.closing = false;

        const io: ChatServer = new Server(httpServer, {
            cors: { origin: env.corsOrigins, credentials: true },
            maxHttpBufferSize: CHAT_LIMITS.maxHttpBufferSize,
            serveClient: false,
        });

        io.use((socket, next) => {
            void this.authenticate(socket).then(
                () => next(),
                (error: unknown) => next(this.handshakeError(error, socket))
            );
        });
        io.on("connection", (socket) => this.onConnection(socket));

        this.io = io;
        return io;
    }

    async close(): Promise<void> {
        const io = this.io;
        if (!io) return;
        this.closing = true;

        io.disconnectSockets(true);
        await io.close((error) => {
            if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
                logger.warn("HTTP server close failed", { error: error.message });
            }
        });

        this.io = null;
        this.presence.clear();
        this.typingHits.clear();
    }

    private addressOf(socket: ChatSocket): string {
        if (env.trustProxy) {
            const forwarded = socket.handshake.headers["x-forwarded-for"];
            const hops = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? ""))
                .split(",")
                .map((hop) => hop.trim())
                .filter(Boolean);
            const client = hops.at(-1);
            if (client) return client;
        }
        return socket.handshake.address;
    }

    private async authenticate(socket: ChatSocket): Promise<void> {
        const token = tokenOf(socket.handshake.auth as Record<string, unknown> | undefined);
        if (!token) throw unauthenticated();

        await this.limiter.assertWithin(RATE_LIMITS.socketConnect, `ip:${this.addressOf(socket)}`);

        const { user, expiresAt } = await this.authGuard.authenticate(token);
        socket.data.user = user;
        socket.data.expiresAt = expiresAt.getTime();
        await socket.join(userRoom(user.userId));
    }

    private toAckError(error: unknown, context: Record<string, unknown>): AckError {
        const appError = normalizeError(error);
        if (!appError || appError.statusCode >= 500) {
            logger.error(error instanceof Error ? error.message : String(error), {
                stack: error instanceof Error ? error.stack : undefined,
                ...context,
            });
            return INTERNAL;
        }
        logger.warn(appError.message, { code: appError.code, statusCode: appError.statusCode, ...context });
        return {
            code: appError.code ?? "ERROR",
            message: appError.message,
            ...(appError.details ? { details: appError.details } : {}),
        };
    }

    private handshakeError(error: unknown, socket: ChatSocket): HandshakeError {
        const ack = this.toAckError(error, { event: "connect", address: socket.handshake.address });
        const failure = new Error(ack.message) as HandshakeError;
        failure.data = { code: ack.code, ...(ack.details ? { details: ack.details } : {}) };
        return failure;
    }

    private run(task: () => Promise<void>): void {
        this.background.run(task);
    }

    private onConnection(socket: ChatSocket): void {
        const { userId } = socket.data.user;
        const sockets = this.presence.get(userId) ?? new Set<string>();
        const first = sockets.size === 0;
        sockets.add(socket.id);
        this.presence.set(userId, sockets);

        socket.on("send_message", (payload, ack) => {
            this.run(() => this.handleSend(socket, payload, once(ack, "send_message", userId)));
        });
        socket.on("typing", (payload, ack) => {
            this.run(() => this.handleTyping(socket, payload, once(ack, "typing", userId)));
        });
        socket.on("disconnect", () => this.onDisconnect(socket));

        this.run(() => this.announceOnline(socket, first));
    }

    private async liveUser(socket: ChatSocket, checkSession: boolean): Promise<AuthUser> {
        const { user, expiresAt } = socket.data;
        if (Date.now() >= expiresAt) throw accessTokenExpired();
        if (checkSession && !(await this.authGuard.isSessionActive(user))) throw sessionRevoked();
        return user;
    }

    private fail<T extends { ok: true }>(socket: ChatSocket, reply: Reply<T>, error: unknown, event: string): void {
        const ackError = this.toAckError(error, { event, userId: socket.data.user.userId, socketId: socket.id });
        reply({ ok: false, error: ackError });
        if (DISCONNECTING_CODES.has(ackError.code)) socket.disconnect(true);
    }

    private async handleSend(
        socket: ChatSocket,
        payload: unknown,
        reply: Reply<{ ok: true; message: ReturnType<typeof toMessagePayload>; duplicate: boolean }>
    ): Promise<void> {
        try {
            const user = await this.liveUser(socket, true);
            const dto = parsePayload(sendMessageSchema, payload);
            await this.limiter.assertWithin(RATE_LIMITS.sendMessage, `user:${user.userId}`);

            const { message, duplicate } = await this.messages.send(user.userId, dto);
            const view = toMessagePayload(message);
            reply({ ok: true, message: view, duplicate });

            if (!duplicate) {
                socket.to([userRoom(dto.receiverId), userRoom(user.userId)]).emit("new_message", { message: view });
            }
        } catch (error) {
            this.fail(socket, reply, error, "send_message");
        }
    }

    private consumeTyping(socket: ChatSocket): void {
        const now = Date.now();
        const windowStart = now - CHAT_LIMITS.typingWindowMs;
        const hits = (this.typingHits.get(socket.id) ?? []).filter((at) => at > windowStart);
        if (hits.length >= CHAT_LIMITS.typingMax) {
            const oldest = hits[0] ?? now;
            this.typingHits.set(socket.id, hits);
            throw typingLimited(Math.max(1, Math.ceil((oldest + CHAT_LIMITS.typingWindowMs - now) / 1000)));
        }
        hits.push(now);
        this.typingHits.set(socket.id, hits);
    }

    private async handleTyping(socket: ChatSocket, payload: unknown, reply: Reply<{ ok: true }>): Promise<void> {
        try {
            const user = await this.liveUser(socket, false);
            this.consumeTyping(socket);
            const dto = parsePayload(typingSchema, payload);
            if (dto.receiverId === user.userId) throw cannotMessageSelf();
            await this.access.assertNotBlocked(user.userId, dto.receiverId);

            reply({ ok: true });
            socket.to(userRoom(dto.receiverId)).emit("user_typing", { userId: user.userId, isTyping: dto.isTyping });
        } catch (error) {
            this.fail(socket, reply, error, "typing");
        }
    }

    private async announceOnline(socket: ChatSocket, first: boolean): Promise<void> {
        const { userId } = socket.data.user;
        const audience = await this.messages.presenceAudience(userId);
        const io = this.io;
        if (!io || this.closing || !socket.connected) return;

        if (first && audience.length > 0 && this.presence.has(userId)) {
            io.to(audience.map(userRoom)).emit("user_online", { userId });
        }
        socket.emit("online_friends", { userIds: audience.filter((id) => this.presence.has(id)) });
    }

    private onDisconnect(socket: ChatSocket): void {
        this.typingHits.delete(socket.id);
        const userId = socket.data.user?.userId;
        if (!userId) return;

        const sockets = this.presence.get(userId);
        if (!sockets) return;
        sockets.delete(socket.id);
        if (sockets.size > 0) return;
        this.presence.delete(userId);
        if (this.closing) return;

        const lastSeenAt = new Date().toISOString();
        this.run(async () => {
            const audience = await this.messages.presenceAudience(userId);
            const io = this.io;
            if (!io || this.closing || this.presence.has(userId) || audience.length === 0) return;
            io.to(audience.map(userRoom)).emit("user_offline", { userId, lastSeenAt });
        });
    }
}
