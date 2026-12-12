import http from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket } from "socket.io-client";
import type { DependencyContainer } from "tsyringe";
import { expect, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { TOKENS } from "../../src/lib/di/tokens.js";
import type { ChatGateway } from "../../src/modules/message/gateway/chat.gateway.js";
import type { TestUser } from "./users.js";

export interface Received {
    event: string;
    payload: any;
}

export interface TestClient {
    socket: Socket;
    id: string;
    events: Received[];
    received(event: string): any[];
    waitFor(event: string, predicate?: (payload: any) => boolean, timeoutMs?: number): Promise<any>;
    expectNone(event: string, ms?: number): Promise<void>;
    emitAck(event: string, payload: unknown, timeoutMs?: number): Promise<any>;
    disconnected(): Promise<string>;
    close(): void;
}

export interface ConnectError {
    message: string;
    data?: { code: string; details?: Record<string, any> };
}

export interface ChatServerHandle {
    url: string;
    server: http.Server;
    gateway: ChatGateway;
    connect(user: TestUser | string | null, options?: { auth?: Record<string, unknown> }): Promise<TestClient>;
    connectError(user: TestUser | string | null, options?: { auth?: Record<string, unknown> }): Promise<ConnectError>;
    roomSocketIds(userId: string): Promise<string[]>;
    disconnectAll(): Promise<void>;
    close(): Promise<void>;
}

const tokenOf = (user: TestUser | string | null): string | undefined =>
    user === null ? undefined : typeof user === "string" ? user : user.accessToken;

const wrap = (socket: Socket): TestClient => {
    const events: Received[] = [];
    socket.onAny((event: string, payload: unknown) => events.push({ event, payload }));
    let reason: Promise<string> | null = null;
    const disconnectReason = new Promise<string>((resolve) => socket.once("disconnect", (why) => resolve(why)));

    return {
        socket,
        get id() {
            return socket.id ?? "";
        },
        events,
        received: (event) => events.filter((item) => item.event === event).map((item) => item.payload),
        async waitFor(event, predicate = () => true, timeoutMs = 3_000) {
            let found: Received | undefined;
            await vi.waitFor(
                () => {
                    found = events.find((item) => item.event === event && predicate(item.payload));
                    if (!found) throw new Error(`no ${event} received`);
                },
                { timeout: timeoutMs, interval: 10 }
            );
            return found?.payload;
        },
        async expectNone(event, ms = 300) {
            await new Promise((resolve) => setTimeout(resolve, ms));
            expect(events.filter((item) => item.event === event)).toEqual([]);
        },
        emitAck: (event, payload, timeoutMs = 5_000) => socket.timeout(timeoutMs).emitWithAck(event, payload),
        disconnected() {
            reason ??= disconnectReason;
            return reason;
        },
        close() {
            socket.disconnect();
        },
    };
};

export async function startChatServer(container: DependencyContainer): Promise<ChatServerHandle> {
    const server = http.createServer(createApp(container));
    const gateway = container.resolve<ChatGateway>(TOKENS.controllers.ChatGateway);
    gateway.attach(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const clients = new Set<Socket>();

    const open = (user: TestUser | string | null, options: { auth?: Record<string, unknown> } = {}): Socket => {
        const token = tokenOf(user);
        const socket = connectClient(url, {
            transports: ["websocket"],
            forceNew: true,
            reconnection: false,
            auth: options.auth ?? (token ? { token } : {}),
        });
        clients.add(socket);
        return socket;
    };

    const handle: ChatServerHandle = {
        url,
        server,
        gateway,
        connect(user, options) {
            const socket = open(user, options);
            const client = wrap(socket);
            return new Promise((resolve, reject) => {
                socket.once("connect", () => resolve(client));
                socket.once("connect_error", (error) => reject(error));
            });
        },
        connectError(user, options) {
            const socket = open(user, options);
            return new Promise((resolve, reject) => {
                socket.once("connect", () => reject(new Error("expected connect_error, but the socket connected")));
                socket.once("connect_error", (error: Error & { data?: ConnectError["data"] }) =>
                    resolve({ message: error.message, ...(error.data ? { data: error.data } : {}) })
                );
            });
        },
        async roomSocketIds(userId) {
            const sockets = (await gateway.server?.in(`user:${userId}`).fetchSockets()) ?? [];
            return sockets.map((socket) => socket.id).sort();
        },
        async disconnectAll() {
            for (const socket of clients) socket.disconnect();
            clients.clear();
            await vi.waitFor(() => expect(gateway.server?.sockets.sockets.size ?? 0).toBe(0), { timeout: 3_000, interval: 10 });
        },
        async close() {
            for (const socket of clients) socket.disconnect();
            clients.clear();
            await gateway.close();
        },
    };
    return handle;
}
