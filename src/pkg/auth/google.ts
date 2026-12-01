import { OAuth2Client, type TokenPayload } from "google-auth-library";
import { IdTokenError, type IIdTokenVerifier } from "./id-token.interface.js";

export class GoogleIdTokenVerifier implements IIdTokenVerifier {
    private readonly client: OAuth2Client | null;

    constructor(private readonly clientId: string | undefined) {
        this.client = clientId ? new OAuth2Client(clientId) : null;
    }

    async verify(idToken: string): Promise<TokenPayload> {
        if (!this.client || !this.clientId) throw new IdTokenError("not_configured");

        try {
            const ticket = await this.client.verifyIdToken({ idToken, audience: this.clientId });
            const payload = ticket.getPayload();
            if (!payload) throw new Error("Empty Google payload");
            return payload;
        } catch {
            throw new IdTokenError("invalid");
        }
    }
}
