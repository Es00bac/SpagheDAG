// Direct mode: pick provider + model + effort, type a prompt, run.
// Builds the single-model-node Direct graph client-side and posts it inline
// via the run console — never saved.

import { useState } from "react";
import { buildDirectGraph } from "../graph";
import { type Graph, type ProviderInfo } from "../types";

interface DirectPanelProps {
  providers: ProviderInfo[];
  onRun: (graph: Graph, prompt: string) => void;
  onClose: () => void;
}

export function DirectPanel({ providers, onRun, onClose }: DirectPanelProps) {
  const configured = providers.filter((p) => p.configured);
  const list = configured.length > 0 ? configured : providers;
  const [provider, setProvider] = useState(list[0]?.id ?? "");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("medium");
  const [prompt, setPrompt] = useState("");

  const models = providers.find((p) => p.id === provider)?.models ?? [];
  const effectiveModel = model || models[0] || "";
  const selectedProvider = providers.find((p) => p.id === provider);
  const efforts = selectedProvider?.modelProfiles.find((profile) => profile.id === effectiveModel)?.reasoningLevels
    ?? selectedProvider?.reasoningLevels
    ?? [];
  const canRun = provider !== "" && effectiveModel !== "" && prompt.trim() !== "";

  return (
    <div className="direct-panel">
      <div className="direct-head">
        <strong>Direct run</strong>
        <span className="direct-sub">single model node, unsaved graph</span>
        <button className="btn btn-small" onClick={onClose}>
          close
        </button>
      </div>
      <div className="direct-controls">
        <select
          value={provider}
          onChange={(e) => {
            setProvider(e.target.value);
            setModel("");
            setEffort("");
          }}
        >
          {list.length === 0 && <option value="">no providers</option>}
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {p.id}
            </option>
          ))}
        </select>
        <select value={effectiveModel} onChange={(e) => { setModel(e.target.value); setEffort(""); }}>
          {models.length === 0 && <option value="">no models</option>}
          {models.map((m) => (
            <option key={m} value={m}>
              {selectedProvider?.modelProfiles.find((profile) => profile.id === m)?.label ?? m}
            </option>
          ))}
        </select>
        <select value={effort} onChange={(e) => setEffort(e.target.value)}>
          <option value="">(default effort)</option>
          {efforts.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      </div>
      <textarea
        className="prompt-input"
        rows={3}
        placeholder="prompt…"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
      />
      <button
        className="btn btn-run"
        disabled={!canRun}
        onClick={() => onRun(buildDirectGraph(provider, effectiveModel, effort), prompt)}
      >
        run ▶
      </button>
    </div>
  );
}
