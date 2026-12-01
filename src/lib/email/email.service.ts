import { inject, injectable } from "tsyringe";
import type { MailProvider } from "../../pkg/email/mail.interface.js";
import { logger } from "../../pkg/logger/logger.js";
import { TOKENS } from "../di/tokens.js";
import { AppError } from "../errors/app.error.js";
import type { BackgroundRunner } from "../utils/background.js";

@injectable()
export class EmailService {
    constructor(
        @inject(TOKENS.providers.Mail) private readonly mail: MailProvider,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner
    ) {}

    async send(to: string, subject: string, html: string): Promise<void> {
        try {
            await this.mail.send(to, subject, html);
        } catch (error) {
            logger.error("Email sending failed", {
                subject,
                error: error instanceof Error ? error.message : String(error),
            });
            throw new AppError("We couldn't send the email right now. Please try again shortly", 503, {
                code: "EMAIL_FAILED",
            });
        }
    }

    sendInBackground(to: string, subject: string, html: string): void {
        this.background.run(() => this.send(to, subject, html));
    }
}
