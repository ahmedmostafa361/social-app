import type { ICacheProvider } from "../../src/pkg/cache/cache.interface.js";
import { assertTestPrefix } from "../../src/pkg/cache/prefix-guard.js";

interface Entry {
    value: string;
    expiresAt: number | null;
}

const store = new Map<string, Entry>();
const state = { ready: true, failing: false, prefix: "" };

const live = (fullKey: string): Entry | undefined => {
    const entry = store.get(fullKey);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
        store.delete(fullKey);
        return undefined;
    }
    return entry;
};

export class FakeCacheProvider implements ICacheProvider {
    private readonly prefix: string;

    constructor(config: { keyPrefix?: string | undefined }) {
        this.prefix = config.keyPrefix ?? "";
        state.prefix = this.prefix;
    }

    private k(key: string): string {
        if (state.failing) throw new Error("fake cache failure");
        return `${this.prefix}${key}`;
    }

    async connect(): Promise<void> {
        state.ready = true;
    }

    isReady(): boolean {
        return state.ready;
    }

    async get(key: string): Promise<string | null> {
        return live(this.k(key))?.value ?? null;
    }

    async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
        store.set(this.k(key), { value, expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null });
    }

    async setIfNotExists(key: string, value: string, ttlSeconds: number): Promise<boolean> {
        const full = this.k(key);
        if (live(full)) return false;
        store.set(full, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
        return true;
    }

    async del(...keys: string[]): Promise<number> {
        let removed = 0;
        for (const key of keys) {
            const full = this.k(key);
            if (live(full)) {
                store.delete(full);
                removed += 1;
            }
        }
        return removed;
    }

    async increment(key: string): Promise<number> {
        const full = this.k(key);
        const entry = live(full);
        const next = Number(entry?.value ?? 0) + 1;
        store.set(full, { value: String(next), expiresAt: entry?.expiresAt ?? null });
        return next;
    }

    async expire(key: string, ttlSeconds: number): Promise<boolean> {
        const entry = live(this.k(key));
        if (!entry) return false;
        entry.expiresAt = Date.now() + ttlSeconds * 1000;
        return true;
    }

    async ttl(key: string): Promise<number> {
        const entry = live(this.k(key));
        if (!entry) return -2;
        if (entry.expiresAt === null) return -1;
        return Math.max(Math.ceil((entry.expiresAt - Date.now()) / 1000), 0);
    }

    async deleteByPrefix(prefix: string): Promise<number> {
        const full = assertTestPrefix(this.prefix, prefix);
        let removed = 0;
        for (const key of [...store.keys()]) {
            if (key.startsWith(full) && live(key)) {
                store.delete(key);
                removed += 1;
            }
        }
        return removed;
    }

    async disconnect(): Promise<void> {
        state.ready = false;
    }
}

export const fakeCache = {
    get keyPrefix(): string {
        return state.prefix;
    },
    keys(): string[] {
        return [...store.keys()].filter((key) => live(key)).map((key) => key.slice(state.prefix.length));
    },
    rawKeys(): string[] {
        return [...store.keys()].filter((key) => live(key));
    },
    has(key: string): boolean {
        return Boolean(live(`${state.prefix}${key}`));
    },
    value(key: string): string | null {
        return live(`${state.prefix}${key}`)?.value ?? null;
    },
    setReady(ready: boolean): void {
        state.ready = ready;
    },
    setFailing(failing: boolean): void {
        state.failing = failing;
    },
    reset(): void {
        store.clear();
        state.ready = true;
        state.failing = false;
    },
};
