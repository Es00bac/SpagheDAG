// Top status bar: one pill per provider (green configured / gray not),
// with model count. Tolerates the backend being down.

import type { ProviderInfo, ProviderSchedule } from "../types";

interface ProviderBarProps {
  providers: ProviderInfo[];
  schedule: ProviderSchedule[];
  error: string | null;
  onRefresh: () => void;
  onClearCooldown: (provider: string) => Promise<void>;
}

export function ProviderBar({
  providers,
  schedule,
  error,
  onRefresh,
  onClearCooldown,
}: ProviderBarProps) {
  const scheduled = new Map<string, ProviderSchedule>(
    schedule.map((item) => [item.provider, item]),
  );
  return (
    <div className="provider-bar">
      <div className="app-title" aria-label="SpagheDAG — adaptive agent orchestration">
        <span className="brand-wordmark">Spaghe<strong>DAG</strong></span>
        <span className="brand-tagline">adaptive agent orchestration</span>
      </div>
      {error && <span className="provider-error">providers: {error}</span>}
      {!error && providers.length === 0 && (
        <span className="provider-error">no providers reported</span>
      )}
      {providers.map((p) => {
        const state = scheduled.get(p.id);
        const cooling = state?.available === false;
        const title = cooling
          ? `${state?.lastLimitMessage ?? "usage limit"}\nCooldown until ${new Date(state!.cooldownUntil!).toLocaleString()}`
          : [
              p.note ?? (p.configured ? "configured" : "not configured"),
              `${p.models.length} models`,
              `reasoning: ${p.reasoningLevels.join(", ") || "provider default"}`,
            ].join("\n");
        return (
          <span
            key={p.id}
            className={`provider-pill ${!p.configured ? "off" : cooling ? "cooling" : "ok"}`}
            title={title}
          >
            <span className="dot" />
            {p.id}
            <span className="pill-count">
              {p.models.length}m · {state ? `${state.active}/${state.maxConcurrent}` : "—"}
              {state?.queued ? `+${state.queued}` : ""}
            </span>
            {cooling && (
              <button
                className="quota-clear"
                title="clear cooldown and retry this provider"
                onClick={() => void onClearCooldown(p.id)}
              >
                ×
              </button>
            )}
          </span>
        );
      })}
      <button className="btn btn-small" onClick={onRefresh} title="refresh providers">
        ↻
      </button>
    </div>
  );
}
