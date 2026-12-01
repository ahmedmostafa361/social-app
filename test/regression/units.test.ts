import { describe, expect, it } from "vitest";
import { useTestApp } from "../helpers/app.js";
import { assertTransactionsSupported, BackgroundRunner, connectDB } from "../helpers/internals.js";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("M12: BackgroundRunner.drain", () => {
    it("waits for pending tasks, including tasks they start", async () => {
        const runner = new BackgroundRunner();
        const done: string[] = [];

        runner.run(async () => {
            await delay(80);
            done.push("first");
            runner.run(async () => {
                await delay(40);
                done.push("nested");
            });
        });
        runner.run(async () => {
            throw new Error("boom");
        });

        expect(done).toEqual([]);
        expect(await runner.drain(2_000)).toBe(true);
        expect(done).toEqual(["first", "nested"]);
    });

    it("returns immediately when nothing is pending", async () => {
        expect(await new BackgroundRunner().drain(50)).toBe(true);
    });

    it("gives up after the timeout and leaves the task running", async () => {
        const runner = new BackgroundRunner();
        let finished = false;
        runner.run(async () => {
            await delay(400);
            finished = true;
        });

        const startedAt = Date.now();
        expect(await runner.drain(60)).toBe(false);
        expect(Date.now() - startedAt).toBeLessThan(300);
        expect(finished).toBe(false);

        expect(await runner.drain(2_000)).toBe(true);
        expect(finished).toBe(true);
    });
});

describe("replica-set check", () => {
    useTestApp();

    it("connectDB passes on the test replica set", async () => {
        await expect(connectDB()).resolves.toBeDefined();
    });

    it("accepts replica set and mongos hello responses", () => {
        expect(() => assertTransactionsSupported({ setName: "rs0", isWritablePrimary: true })).not.toThrow();
        expect(() => assertTransactionsSupported({ msg: "isdbgrid", isWritablePrimary: true })).not.toThrow();
    });

    it("rejects a standalone hello response", () => {
        expect(() => assertTransactionsSupported({ isWritablePrimary: true, maxBsonObjectSize: 16777216 })).toThrow(
            /replica set/
        );
        expect(() => assertTransactionsSupported({ setName: "" })).toThrow(/transactions are required/);
    });
});
