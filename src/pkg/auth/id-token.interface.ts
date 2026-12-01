import type { TokenPayload } from "google-auth-library";

export type IdTokenFailure = "not_configured" | "invalid";

export class IdTokenError extends Error {
    constructor(readonly reason: IdTokenFailure) {
        super(reason === "not_configured" ? "Google sign-in is not configured" : "Invalid or expired Google token");
        this.name = "IdTokenError";
    }
}

export interface IIdTokenVerifier {
    verify(idToken: string): Promise<TokenPayload>;
}
