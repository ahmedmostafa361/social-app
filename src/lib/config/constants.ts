export const AUTH_LIMITS = Object.freeze({
    maxFailedLogins: 5,
    lockMinutes: 15,
    failedLoginsWindowHours: 24,
    otpExpiresMinutes: 10,
    otpMaxAttempts: 5,
    otpResendCooldownSeconds: 60,
});

export const REFRESH_COOKIE_PATH = "/api/auth";

export const ACCESS_COOKIE = "access_token";

export const REFRESH_COOKIE = "refresh_token";

export const SUGGESTIONS_LIMIT = Object.freeze({
    default: 10,
    max: 30,
});

export const RATE_LIMITS = Object.freeze({
    createPost: Object.freeze({ name: "create-post", windowSeconds: 3600, max: 30 }),
    createComment: Object.freeze({ name: "create-comment", windowSeconds: 3600, max: 120 }),
    graphql: Object.freeze({ name: "graphql", windowSeconds: 60, max: 300 }),
    sendMessage: Object.freeze({ name: "send-message", windowSeconds: 60, max: 60 }),
    socketConnect: Object.freeze({ name: "socket-connect", windowSeconds: 60, max: 30 }),
});

export const CHAT_LIMITS = Object.freeze({
    typingMax: 10,
    typingWindowMs: 5_000,
    maxHttpBufferSize: 16_384,
});
