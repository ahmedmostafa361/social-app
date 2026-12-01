import { injectable } from "tsyringe";
import { logger } from "../../pkg/logger/logger.js";

@injectable()
export class BackgroundRunner {
    private readonly pending = new Set<Promise<void>>();

    run(task: () => Promise<unknown>): void {
        const tracked: Promise<void> = Promise.resolve()
            .then(task)
            .then(
                () => undefined,
                (error: unknown) =>
                    logger.warn("Background task failed", {
                        error: error instanceof Error ? error.message : String(error),
                    })
            )
            .finally(() => {
                this.pending.delete(tracked);
            });
        this.pending.add(tracked);
    }

    async drain(timeoutMs: number): Promise<boolean> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
        });
        const settled = (async (): Promise<true> => {
            while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
            return true;
        })();

        try {
            const drained = await Promise.race([settled, timeout]);
            if (!drained) logger.warn("Background tasks still running at shutdown", { pending: this.pending.size });
            return drained;
        } finally {
            clearTimeout(timer);
        }
    }
}
