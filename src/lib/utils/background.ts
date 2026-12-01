import { injectable } from "tsyringe";
import { logger } from "../../pkg/logger/logger.js";

@injectable()
export class BackgroundRunner {
    run(task: () => Promise<unknown>): void {
        void Promise.resolve()
            .then(task)
            .catch((error: unknown) =>
                logger.warn("Background task failed", {
                    error: error instanceof Error ? error.message : String(error),
                })
            );
    }
}
