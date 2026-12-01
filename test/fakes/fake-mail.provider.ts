import type { MailProvider } from "../../src/pkg/email/mail.interface.js";

export interface SentEmail {
    to: string;
    subject: string;
    html: string;
}

const mailbox: SentEmail[] = [];
const state = { failNext: 0 };

export class FakeMailProvider implements MailProvider {
    async send(email: string, subject: string, html: string): Promise<void> {
        if (state.failNext > 0) {
            state.failNext -= 1;
            throw new Error("fake mail failure");
        }
        mailbox.push({ to: email, subject, html });
    }
}

export const fakeMail = {
    get sent(): readonly SentEmail[] {
        return mailbox;
    },
    to(email: string): SentEmail[] {
        return mailbox.filter((item) => item.to === email.toLowerCase());
    },
    withSubject(email: string, subject: string): SentEmail[] {
        return this.to(email).filter((item) => item.subject === subject);
    },
    lastCodeFor(email: string): string {
        const codes = this.to(email)
            .map((item) => /letter-spacing: 8px;">(\d{6})</.exec(item.html)?.[1])
            .filter((code): code is string => Boolean(code));
        const code = codes.at(-1);
        if (!code) throw new Error(`No OTP email found for ${email}`);
        return code;
    },
    failNext(times = 1): void {
        state.failNext = times;
    },
    reset(): void {
        mailbox.length = 0;
        state.failNext = 0;
    },
};
