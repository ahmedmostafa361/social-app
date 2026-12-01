import type { TokenPayload } from "google-auth-library";
import { AppError } from "../../src/lib/errors/app.error.js";

const tokens = new Map<string, Partial<TokenPayload>>();

export const fakeVerifyGoogleToken = async (idToken: string): Promise<TokenPayload> => {
    const payload = tokens.get(idToken);
    if (!payload) throw new AppError("Invalid or expired Google token", 401, { code: "INVALID_GOOGLE_TOKEN" });
    return payload as TokenPayload;
};

export const fakeGoogle = {
    register(
        idToken: string,
        payload: { email: string; sub: string; email_verified?: boolean; given_name?: string }
    ): void {
        tokens.set(idToken, { email_verified: true, ...payload });
    },
    reset(): void {
        tokens.clear();
    },
};
