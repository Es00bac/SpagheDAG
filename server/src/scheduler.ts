import type { ProviderId } from "./types.js";
import type { ProviderStateRecord } from "./durableStore.js";
import { listProviderStates, saveProviderState } from "./store.js";

interface Waiter {
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  onAbort: () => void;
}

interface ProviderState {
  active: number;
  waiters: Waiter[];
  cooldownUntil?: number;
  lastLimitAt?: number;
  lastLimitMessage?: string;
  lastSuccessAt?: number;
}

export interface ProviderScheduleSnapshot {
  provider: ProviderId;
  active: number;
  queued: number;
  maxConcurrent: number;
  available: boolean;
  cooldownUntil?: number;
  lastLimitAt?: number;
  lastLimitMessage?: string;
  lastSuccessAt?: number;
}

export class ProviderLimitError extends Error {
  constructor(provider: ProviderId, cooldownUntil: number, detail?: string) {
    super(
      `${provider} usage limit is cooling down until ${new Date(cooldownUntil).toISOString()}` +
        (detail ? `: ${detail}` : ""),
    );
    this.name = "ProviderLimitError";
  }
}

const PROVIDERS: ProviderId[] = ["claude", "codex", "kimi", "kimi-api", "glm"];

function envLimit(provider: ProviderId): number {
  const key = `SPAGHEDAG_${provider.replace("-", "_").toUpperCase()}_CONCURRENCY`;
  const fallback = provider === "kimi" || provider === "kimi-api" ? 1 : 2;
  const value = Number(process.env[key] ?? fallback);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export class ProviderScheduler {
  private readonly states = new Map<ProviderId, ProviderState>();
  private readonly limits = new Map<ProviderId, number>();
  private readonly cooldownMs: number;
  private readonly persist?: (record: ProviderStateRecord) => void;
  private readonly loadInitial?: () => ProviderStateRecord[];
  private initialized: boolean;

  constructor(options?: {
    limits?: Partial<Record<ProviderId, number>>;
    cooldownMs?: number;
    initial?: ProviderStateRecord[] | (() => ProviderStateRecord[]);
    persist?: (record: ProviderStateRecord) => void;
  }) {
    this.cooldownMs =
      options?.cooldownMs ?? Number(process.env.SPAGHEDAG_LIMIT_COOLDOWN_MS ?? 5 * 60 * 1000);
    for (const provider of PROVIDERS) {
      this.states.set(provider, { active: 0, waiters: [] });
      this.limits.set(provider, options?.limits?.[provider] ?? envLimit(provider));
    }
    this.persist = options?.persist;
    this.loadInitial = typeof options?.initial === "function" ? options.initial : undefined;
    this.initialized = this.loadInitial === undefined;
    if (Array.isArray(options?.initial)) this.applyInitial(options.initial);
  }

  private applyInitial(records: ProviderStateRecord[]): void {
    for (const record of records) {
      const state = this.states.get(record.provider);
      if (!state) continue;
      state.cooldownUntil = record.cooldownUntil;
      state.lastLimitAt = record.lastLimitAt;
      state.lastLimitMessage = record.lastLimitMessage;
      state.lastSuccessAt = record.lastSuccessAt;
      this.expireCooldown(record.provider, state);
    }
  }

  private ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      this.applyInitial(this.loadInitial?.() ?? []);
    } catch (error) {
      this.initialized = false;
      throw error;
    }
  }

  acquire(provider: ProviderId, signal: AbortSignal): Promise<() => void> {
    this.ensureInitialized();
    const state = this.states.get(provider)!;
    this.expireCooldown(provider, state);
    if (state.cooldownUntil) {
      return Promise.reject(
        new ProviderLimitError(provider, state.cooldownUntil, state.lastLimitMessage),
      );
    }
    if (signal.aborted) return Promise.reject(new Error("provider wait cancelled"));
    if (state.active < this.limits.get(provider)!) {
      state.active += 1;
      return Promise.resolve(this.releaseOnce(provider));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        onAbort: () => {
          const index = state.waiters.indexOf(waiter);
          if (index >= 0) state.waiters.splice(index, 1);
          reject(new Error("provider wait cancelled"));
        },
      };
      state.waiters.push(waiter);
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    });
  }

  recordLimit(provider: ProviderId, message?: string): void {
    this.ensureInitialized();
    const state = this.states.get(provider)!;
    const now = Date.now();
    state.cooldownUntil = now + this.cooldownMs;
    state.lastLimitAt = now;
    state.lastLimitMessage = message;
    this.persistState(provider, state);
    for (const waiter of state.waiters.splice(0)) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.reject(new ProviderLimitError(provider, state.cooldownUntil, message));
    }
  }

  recordSuccess(provider: ProviderId): void {
    this.ensureInitialized();
    const state = this.states.get(provider)!;
    state.lastSuccessAt = Date.now();
    this.expireCooldown(provider, state);
    this.persistState(provider, state);
  }

  clear(provider: ProviderId): void {
    this.ensureInitialized();
    const state = this.states.get(provider)!;
    delete state.cooldownUntil;
    delete state.lastLimitMessage;
    this.persistState(provider, state);
    this.drain(provider);
  }

  snapshot(): ProviderScheduleSnapshot[] {
    this.ensureInitialized();
    return PROVIDERS.map((provider) => {
      const state = this.states.get(provider)!;
      this.expireCooldown(provider, state);
      return {
        provider,
        active: state.active,
        queued: state.waiters.length,
        maxConcurrent: this.limits.get(provider)!,
        available: state.cooldownUntil === undefined,
        ...(state.cooldownUntil ? { cooldownUntil: state.cooldownUntil } : {}),
        ...(state.lastLimitAt ? { lastLimitAt: state.lastLimitAt } : {}),
        ...(state.lastLimitMessage ? { lastLimitMessage: state.lastLimitMessage } : {}),
        ...(state.lastSuccessAt ? { lastSuccessAt: state.lastSuccessAt } : {}),
      };
    });
  }

  private releaseOnce(provider: ProviderId): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const state = this.states.get(provider)!;
      state.active = Math.max(0, state.active - 1);
      this.drain(provider);
    };
  }

  private drain(provider: ProviderId): void {
    const state = this.states.get(provider)!;
    this.expireCooldown(provider, state);
    if (state.cooldownUntil) return;
    const limit = this.limits.get(provider)!;
    while (state.active < limit && state.waiters.length > 0) {
      const waiter = state.waiters.shift()!;
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal.aborted) {
        waiter.reject(new Error("provider wait cancelled"));
        continue;
      }
      state.active += 1;
      waiter.resolve(this.releaseOnce(provider));
    }
  }

  private expireCooldown(provider: ProviderId, state: ProviderState): void {
    if (state.cooldownUntil && state.cooldownUntil <= Date.now()) {
      delete state.cooldownUntil;
      delete state.lastLimitMessage;
      this.persistState(provider, state);
    }
  }

  private persistState(provider: ProviderId, state: ProviderState): void {
    this.persist?.({
      provider,
      cooldownUntil: state.cooldownUntil,
      lastLimitAt: state.lastLimitAt,
      lastLimitMessage: state.lastLimitMessage,
      lastSuccessAt: state.lastSuccessAt,
    });
  }
}

export const providerScheduler = new ProviderScheduler({
  initial: listProviderStates,
  persist: saveProviderState,
});
