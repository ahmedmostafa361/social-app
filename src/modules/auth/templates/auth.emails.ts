import { AUTH_LIMITS } from "../../../lib/config/constants.js";
import { baseEmailLayout } from "../../../lib/email/templates/email.layout.js";
import {
    codeBox,
    heading,
    note,
    paragraph,
    type EmailContent,
} from "../../../lib/email/templates/email.templates.js";
import { escapeHtml } from "../../../pkg/utils/string.js";
import { OtpPurpose } from "../enum/enum.js";

const otpContent: Record<OtpPurpose, { subject: string; title: string; intro: string; ignore: string }> = {
    [OtpPurpose.VERIFY_EMAIL]: {
        subject: "Verify your email",
        title: "Verify Your Email",
        intro: "Use the one-time code below to verify your email and activate your account.",
        ignore: "If you didn't create an account, you can safely ignore this email.",
    },
    [OtpPurpose.RESET_PASSWORD]: {
        subject: "Password reset code",
        title: "Reset Your Password",
        intro: "We received a request to reset your password. Use the one-time code below to continue.",
        ignore: "If you didn't request a password reset, ignore this email. Your password stays the same.",
    },
};

export const getOtpEmail = (purpose: OtpPurpose, code: string): EmailContent => {
    const content = otpContent[purpose];
    const bodyContent = `
    ${heading(content.title)}
    ${paragraph(content.intro)}
    ${codeBox(code)}
    ${note(`This code expires in <strong>${AUTH_LIMITS.otpExpiresMinutes} minutes</strong> and can only be used once.`)}
    ${note(content.ignore)}`;

    return { subject: content.subject, html: baseEmailLayout({ title: content.title, bodyContent }) };
};

export const getAccountLockedEmail = (userName: string, minutes: number): EmailContent => {
    const bodyContent = `
    ${heading("Login Attempts Blocked")}
    ${paragraph(`Hi ${escapeHtml(userName)}, we noticed ${AUTH_LIMITS.maxFailedLogins} failed login attempts on your account in a row. To protect you, logging in is paused for <strong>${minutes} minutes</strong>.`)}
    ${note("If this wasn't you, we recommend resetting your password.")}`;

    return {
        subject: "Suspicious login attempts on your account",
        html: baseEmailLayout({ title: "Login Attempts Blocked", bodyContent }),
    };
};

export const getPasswordChangedEmail = (userName: string): EmailContent => {
    const bodyContent = `
    ${heading("Your Password Was Changed")}
    ${paragraph(`Hi ${escapeHtml(userName)}, the password for your account was just changed and you were logged out of your other devices.`)}
    ${note("If you didn't do this, reset your password right away.")}`;

    return {
        subject: "Your password was changed",
        html: baseEmailLayout({ title: "Your Password Was Changed", bodyContent }),
    };
};
