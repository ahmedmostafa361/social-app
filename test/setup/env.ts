import "reflect-metadata";
import path from "node:path";
import { inject } from "vitest";

const runId = inject("runId");

export const TEST_WEBHOOK_SECRET = "test-webhook-secret-0123456789abcdefghij";

const values: Record<string, string> = {
    DOTENV_CONFIG_PATH: path.resolve(import.meta.dirname, "no-dotenv-in-tests.env"),
    DOTENV_CONFIG_QUIET: "true",

    NODE_ENV: "test",
    PORT: "3000",
    APP_NAME: "Social App Test",
    CORS_ORIGINS: "http://localhost:4200",
    TRUST_PROXY: "false",

    DB_URL: inject("mongoUri"),

    ACCESS_TOKEN_SECRET: "test-access-secret-0123456789abcdefghijklmnop",
    ACCESS_TOKEN_EXPIRES_MINUTES: "15",
    REFRESH_TOKEN_EXPIRES_DAYS: "7",
    OTP_SECRET: "test-otp-secret-0123456789abcdefghijklmnopqrs",

    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: "6379",
    REDIS_PASSWORD: "",
    REDIS_KEY_PREFIX: `social-test:${runId}:`,
    UPSTASH_REDIS_REST_URL: "",
    UPSTASH_REDIS_REST_TOKEN: "",

    EMAIL_PROVIDER: "nodemailer",
    MAIL_HOST: "smtp.test.invalid",
    MAIL_PORT: "587",
    MAIL_SECURE: "false",
    MAIL_USER: "mailer@test.invalid",
    MAIL_PASS: "test-mail-password",
    MAIL_FROM_NAME: "Social App Test",
    MAILJET_API_KEY: "",
    MAILJET_SECRET_KEY: "",
    MAILJET_FROM_EMAIL: "",

    GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",

    S3_REGION: "us-east-1",
    S3_BUCKET_NAME: "test-bucket",
    S3_ACCESS_KEY: "test-access-key",
    S3_SECRET_KEY: "test-secret-key",
    S3_ENDPOINT: "",
    S3_KEY_PREFIX: "social-app",
    S3_UPLOAD_URL_EXPIRES_SECONDS: "300",
    UPLOAD_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,

    FIREBASE_PROJECT_ID: "test-project",
    FIREBASE_CLIENT_EMAIL: "firebase@test-project.iam.test.invalid",
    FIREBASE_PRIVATE_KEY: "test-private-key",
};

Object.assign(process.env, values);
