import { escapeHtml } from "../../../pkg/utils/string.js";

export interface EmailContent {
    subject: string;
    html: string;
}

export const heading = (text: string): string =>
    `<h1 style="margin: 0 0 12px 0; color: #f8fafc; font-size: 24px; font-weight: 700;">${escapeHtml(text)}</h1>`;

export const paragraph = (html: string): string =>
    `<p style="margin: 0 0 24px 0; color: #94a3b8; font-size: 15px; line-height: 1.6;">${html}</p>`;

export const note = (html: string): string =>
    `<p style="margin: 0 0 8px 0; color: #64748b; font-size: 13px;">${html}</p>`;

export const codeBox = (code: string): string => `
    <div style="background: #0f172a; border: 2px dashed #6366f1; border-radius: 12px; padding: 18px 24px; display: inline-block; margin-bottom: 32px;">
      <span style="font-family: 'Courier New', Courier, monospace; font-size: 36px; font-weight: 800; color: #38bdf8; letter-spacing: 8px;">${escapeHtml(code)}</span>
    </div>`;
