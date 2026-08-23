import { useCallback, useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import * as api from "../api";
import { EvidenceAgeLine } from "./TaskOutcomeCards";
import type {
  KnowledgeEntry,
  KnowledgeKind,
  KnowledgeOverview,
  KnowledgeScope,
  KnowledgeStatus,
  ModelCompetence,
} from "../types";

interface KnowledgeBaseProps {
  active: boolean;
}

type KnowledgeView = "library" | "models";
type Collection = "all" | "pinned" | "project-notes" | "model-insights" | "comparisons" | "decisions" | "reflections";

const EMPTY_OVERVIEW: KnowledgeOverview = {
  entries: [],
  competencies: [],
  recentObservations: [],
  projects: [],
  totals: { entries: 0, observations: 0, comparisons: 0, models: 0 },
};

const COLLECTIONS: Array<{ id: Collection; label: string; icon: string }> = [
  { id: "all", label: "All knowledge", icon: "◫" },
  { id: "pinned", label: "Pinned", icon: "◆" },
  { id: "project-notes", label: "Project notes", icon: "▤" },
  { id: "model-insights", label: "Model insights", icon: "◉" },
  { id: "comparisons", label: "Comparisons", icon: "⇄" },
  { id: "decisions", label: "Decisions & lessons", icon: "◇" },
  { id: "reflections", label: "Reflections", icon: "✧" },
];

const KNOWLEDGE_KINDS: KnowledgeKind[] = [
  "project-note",
  "model-insight",
  "comparison",
  "decision",
  "lesson",
  "reflection",
];

function collectionMatch(entry: KnowledgeEntry, collection: Collection): boolean {
  switch (collection) {
    case "pinned": return entry.status === "pinned";
    case "project-notes": return entry.kind === "project-note";
    case "model-insights": return entry.kind === "model-insight";
    case "comparisons": return entry.kind === "comparison";
    case "decisions": return entry.kind === "decision" || entry.kind === "lesson";
    case "reflections": return entry.kind === "reflection";
    default: return true;
  }
}

function kindLabel(kind: KnowledgeKind): string {
  return kind.replace(/-/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

function projectLabel(projectKey: string): string {
  const parts = projectKey.split("/").filter(Boolean);
  return parts.at(-1) || projectKey;
}

function relativeTime(timestamp: number): string {
  const delta = Math.max(0, Date.now() - timestamp);
  if (delta < 60_000) return "just now";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
  if (delta < 7 * 86_400_000) return `${Math.floor(delta / 86_400_000)}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function compactDuration(ms: number): string {
  if (!ms) return "—";
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 100) / 10}s`;
  return `${Math.round(ms / 6_000) / 10}m`;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function countFor(entries: KnowledgeEntry[], collection: Collection): number {
  return entries.filter((entry) => collectionMatch(entry, collection) && entry.status !== "archived").length;
}

function KnowledgeEditor(props: {
  entry: KnowledgeEntry | null;
  entries: KnowledgeEntry[];
  project: string;
  onSaved: (entry: KnowledgeEntry) => void;
}) {
  const [draft, setDraft] = useState<KnowledgeEntry | null>(props.entry);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    setDraft(props.entry);
    setDirty(false);
    setStatus("");
    setMode(props.entry?.kind === "project-note" ? "edit" : "preview");
  }, [props.entry?.id]);

  const patch = <K extends keyof KnowledgeEntry>(key: K, value: KnowledgeEntry[K]) => {
    setDraft((current) => current ? { ...current, [key]: value } : current);
    setDirty(true);
    setStatus("");
  };

  const backlinks = useMemo(() => draft
    ? props.entries.filter((entry) => entry.links.includes(draft.id))
    : [], [draft, props.entries]);

  if (!draft) {
    return (
      <section className="knowledge-editor knowledge-empty-detail">
        <div className="empty-glyph">◌</div>
        <h2>Select a record</h2>
        <p>Inspect evidence, edit durable notes, or pin the knowledge that should remain prominent.</p>
      </section>
    );
  }

  const save = async () => {
    setStatus("saving…");
    try {
      const saved = await api.updateKnowledgeEntry(draft.id, {
        scope: draft.scope,
        projectKey: draft.scope === "project" ? draft.projectKey : undefined,
        kind: draft.kind,
        title: draft.title,
        body: draft.body,
        tags: draft.tags,
        links: draft.links,
        confidence: draft.confidence,
        status: draft.status,
      });
      setDraft(saved);
      setDirty(false);
      setStatus("saved");
      props.onSaved(saved);
    } catch (error) {
      setStatus((error as Error).message);
    }
  };

  const setEntryStatus = async (next: KnowledgeStatus) => {
    const saved = await api.updateKnowledgeEntry(draft.id, { status: next });
    setDraft(saved);
    setDirty(false);
    props.onSaved(saved);
  };

  return (
    <section className="knowledge-editor">
      <header className="knowledge-editor-head">
        <div className="knowledge-doc-icon">{draft.kind === "comparison" ? "⇄" : draft.kind === "reflection" ? "✧" : "▤"}</div>
        <div className="knowledge-title-field">
          <span>{kindLabel(draft.kind)} · {draft.scope === "global" ? "Global" : projectLabel(draft.projectKey ?? props.project)}</span>
          <input value={draft.title} onChange={(event) => patch("title", event.target.value)} aria-label="Knowledge title" />
        </div>
        <div className="knowledge-editor-actions">
          <button className={`icon-button${draft.status === "pinned" ? " is-pinned" : ""}`} title={draft.status === "pinned" ? "Unpin" : "Pin"} onClick={() => void setEntryStatus(draft.status === "pinned" ? "active" : "pinned")}>◆</button>
          <button className="button button-primary" disabled={!dirty} onClick={() => void save()}>Save</button>
          <button className="button button-ghost" onClick={() => void setEntryStatus("archived")}>Archive</button>
        </div>
      </header>

      <div className="knowledge-document-meta">
        <label><span>Type</span><select value={draft.kind} onChange={(event) => patch("kind", event.target.value as KnowledgeKind)}>{KNOWLEDGE_KINDS.map((kind) => <option key={kind} value={kind}>{kindLabel(kind)}</option>)}</select></label>
        <label><span>Scope</span><select value={draft.scope} onChange={(event) => {
          const scope = event.target.value as KnowledgeScope;
          setDraft((current) => current ? { ...current, scope, projectKey: scope === "project" ? current.projectKey ?? props.project : undefined } : current);
          setDirty(true);
        }}><option value="project">Project</option><option value="global">Global</option></select></label>
        <label className="confidence-field"><span>Confidence <b>{percent(draft.confidence)}</b></span><input type="range" min="0" max="1" step="0.01" value={draft.confidence} onChange={(event) => patch("confidence", Number(event.target.value))} /></label>
        <div className="knowledge-updated"><span>Updated</span><b>{relativeTime(draft.updatedAt)}</b></div>
      </div>

      {draft.scope === "project" && (
        <label className="knowledge-path-field"><span>Project</span><input value={draft.projectKey ?? ""} placeholder="/absolute/project/path" onChange={(event) => patch("projectKey", event.target.value)} /></label>
      )}

      {draft.evidence && (
        <section className="knowledge-evidence-summary" aria-label="Accumulated evidence">
          <div><span>Occurrences</span><strong>{draft.evidence.occurrences}</strong><small>{draft.evidence.addenda.length} addenda</small></div>
          <div><span>Observed outcomes</span><strong><i className="success">{draft.evidence.successes} success</i><i className="failure">{draft.evidence.failures} failure</i></strong><small>{draft.evidence.neutral} unscored</small></div>
          <div><span>Smoothed estimate</span><strong>{draft.evidence.successRate === undefined ? "Not scored" : percent(draft.evidence.successRate)}</strong><small>Beta(1,1) prior · sample size matters</small></div>
          <div><span>Context</span><strong>{draft.context?.taskCategory ?? "general"}</strong><small>{draft.context ? `${draft.context.projectArea} · ${draft.context.stage ?? "any stage"}` : "legacy unscoped record"}</small></div>
        </section>
      )}

      <div className="knowledge-document-tabs">
        <button className={mode === "edit" ? "active" : ""} onClick={() => setMode("edit")}>Edit</button>
        <button className={mode === "preview" ? "active" : ""} onClick={() => setMode("preview")}>Reading view</button>
        <span />
        {status && <small className={status === "saved" ? "saved" : ""}>{status}</small>}
      </div>

      <div className="knowledge-document-body">
        {mode === "edit" ? (
          <textarea value={draft.body} placeholder="Write durable, project-specific knowledge in Markdown…" onChange={(event) => patch("body", event.target.value)} />
        ) : (
          <article className="knowledge-markdown">
            {draft.body ? <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>{draft.body}</ReactMarkdown> : <p className="knowledge-placeholder">This record has no body yet.</p>}
          </article>
        )}
      </div>

      {draft.evidence?.addenda.length ? (
        <section className="knowledge-addenda">
          <header><div><span>EVIDENCE HISTORY</span><strong>Addenda to this durable record</strong></div><small>Newest first · original text remains intact</small></header>
          <div>
            {[...draft.evidence.addenda].reverse().map((addendum) => (
              <details key={addendum.id}>
                <summary><span className={`addendum-outcome ${addendum.outcome}`}>{addendum.outcome}</span><strong>{addendum.context?.taskCategory ?? draft.context?.taskCategory ?? "context update"}</strong><small>{addendum.context?.projectArea ?? draft.context?.projectArea ?? "project-wide"} · {relativeTime(addendum.createdAt)} · {percent(addendum.confidence)}</small></summary>
                <article className="knowledge-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>{addendum.body}</ReactMarkdown>{addendum.sourceRunId && <footer>Run evidence · <code>{addendum.sourceRunId}</code></footer>}</article>
              </details>
            ))}
          </div>
        </section>
      ) : null}

      <footer className="knowledge-document-footer">
        <label><span>Tags</span><input value={draft.tags.join(", ")} placeholder="architecture, text-code, convention" onChange={(event) => patch("tags", event.target.value.split(",").map((tag) => tag.trim()).filter(Boolean))} /></label>
        <label><span>Links</span><input value={draft.links.join(", ")} placeholder="record ids" onChange={(event) => patch("links", event.target.value.split(",").map((link) => link.trim()).filter(Boolean))} /></label>
        {(backlinks.length > 0 || draft.sourceRunId) && (
          <div className="knowledge-connections">
            <strong>Connections</strong>
            {backlinks.map((entry) => <span key={entry.id}>← {entry.title}</span>)}
            {draft.sourceRunId && <span>Run evidence · <code>{draft.sourceRunId}</code></span>}
          </div>
        )}
      </footer>
    </section>
  );
}

function ModelFitView({ overview }: { overview: KnowledgeOverview }) {
  const categories = useMemo(() => [...new Set(overview.competencies.map((item) => item.taskCategory))].sort(), [overview.competencies]);
  const areas = useMemo(() => [...new Set(overview.competencies.map((item) => item.projectArea))].sort(), [overview.competencies]);
  const stages = useMemo(() => [...new Set(overview.competencies.map((item) => item.stage))].sort(), [overview.competencies]);
  const efforts = useMemo(() => [...new Set(overview.competencies.map((item) => item.effort))].sort(), [overview.competencies]);
  const [category, setCategory] = useState("");
  const [area, setArea] = useState("");
  const [stage, setStage] = useState("");
  const [effort, setEffort] = useState("");
  const rows = overview.competencies.filter((item) => (!category || item.taskCategory === category) && (!area || item.projectArea === area) && (!stage || item.stage === stage) && (!effort || item.effort === effort));
  const observations = overview.recentObservations.filter((item) => (!category || (item.taskCategory ?? item.taskKind) === category) && (!area || (item.projectArea ?? "project-wide") === area) && (!stage || item.stage === stage) && (!effort || (item.effort ?? "default") === effort));

  return (
    <section className="model-fit-view">
      <header className="model-fit-header">
        <div><span className="eyebrow">CONTEXTUAL CAPABILITY LEDGER</span><h1>Model fit</h1><p>Every outcome is scoped to task category, project area, workflow stage, and reasoning level. Exact local evidence leads; related and cross-project evidence is a discounted backoff.</p></div>
        <div className="model-fit-filters">
          <select value={category} onChange={(event) => setCategory(event.target.value)}><option value="">All categories</option>{categories.map((item) => <option key={item} value={item}>{item}</option>)}</select>
          <select value={area} onChange={(event) => setArea(event.target.value)}><option value="">All project areas</option>{areas.map((item) => <option key={item} value={item}>{item}</option>)}</select>
          <select value={stage} onChange={(event) => setStage(event.target.value)}><option value="">All stages</option>{stages.map((item) => <option key={item} value={item}>{item}</option>)}</select>
          <select value={effort} onChange={(event) => setEffort(event.target.value)}><option value="">All reasoning levels</option>{efforts.map((item) => <option key={item} value={item}>{item}</option>)}</select>
        </div>
      </header>

      <div className="knowledge-stats">
        <div><span>EVIDENCE ROWS</span><strong>{overview.totals.observations}</strong><small>execution + judge records</small></div>
        <div><span>JUDGED COMPARISONS</span><strong>{overview.totals.comparisons}</strong><small>selective side-by-side checks</small></div>
        <div><span>MODEL FAMILIES</span><strong>{overview.totals.models}</strong><small>never permanently ejected</small></div>
        <div><span>CONTEXTS</span><strong>{new Set(overview.competencies.map((item) => `${item.taskCategory}/${item.projectArea}/${item.stage}/${item.effort}`)).size}</strong><small>category × area × stage × effort</small></div>
      </div>

      <div className="learning-guardrail">
        <span>◎</span>
        <div><strong>Conservative by design</strong><p>Stage completion and judged quality are separate signals. Estimates use a visible statistical interval, learned influence is capped at ±8 points, cross-project evidence is discounted, and observations decay with a 21-day half-life. No model is permanently ejected.</p></div>
      </div>

      <div className="model-fit-table-wrap">
        <table className="model-fit-table">
          <thead><tr><th>Model / effort</th><th>Category / area</th><th>Evidence</th><th>Stage reliability</th><th>Judged quality</th><th>Confidence</th><th>Routing effect</th><th>Cost profile</th></tr></thead>
          <tbody>
            {rows.map((item: ModelCompetence) => (
              <tr key={`${item.provider}/${item.model}/${item.taskCategory}/${item.projectArea}/${item.stage}/${item.effort}`}>
                <td><span className={`model-provider-dot provider-${item.provider}`} /> <div><strong>{item.model}</strong><small>{item.provider} · reasoning {item.effort}</small></div></td>
                <td><strong>{item.taskCategory}</strong><small>{item.projectArea} · {item.stage} · {item.taskKind}</small></td>
                <td>
                  <strong>{item.exactSamples} exact / {item.samples} total</strong>
                  <small>{item.judgedSamples} judged · {item.projectSamples} local · {item.crossProjectSamples} cross-project</small>
                  <EvidenceAgeLine lastSeenAt={item.lastSeenAt} />
                </td>
                <td><strong>{percent(item.successRate)}</strong><small>{item.successes} completed · {item.failures} failed · range {percent(item.successLow)}–{percent(item.successHigh)}</small></td>
                <td><strong>{item.judgedSamples ? percent(item.quality) : "Prior"}</strong><small>{item.judgedSamples ? "independent score" : "awaiting comparison"}</small></td>
                <td><div className="confidence-meter"><i style={{ width: `${item.confidence * 100}%` }} /></div><small>{percent(item.confidence)} · {item.confidence < 0.35 ? "exploring" : item.confidence < 0.65 ? "learning" : "established"}</small></td>
                <td><b className={item.adjustment > 0 ? "positive" : item.adjustment < 0 ? "negative" : "neutral"}>{item.adjustment > 0 ? "+" : ""}{item.adjustment.toFixed(1)}</b><small>max ±8</small></td>
                <td><strong>{compactDuration(item.averageDurationMs)}</strong><small>{item.averageTokens.toLocaleString()} tokens avg.</small></td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <div className="model-fit-empty"><span>⇄</span><h2>No evidence in this context yet</h2><p>Normal runs create observations. The graph runs side-by-side comparisons only when uncertainty, model ambiguity, and task stakes make the extra cost worthwhile.</p></div>}
      </div>

      <section className="routing-ledger">
        <header><div><span className="eyebrow">RECENT ROUTING PROVENANCE</span><h2>Why each model ran</h2></div><small>{observations.length} visible observation{observations.length === 1 ? "" : "s"}</small></header>
        <div className="routing-ledger-list">
          {observations.slice(0, 40).map((item) => (
            <details key={item.id} className={item.status === "ok" ? "success" : "failure"}>
              <summary>
                <span className={`model-provider-dot provider-${item.provider}`} />
                <div><strong>{item.provider}/{item.model}</strong><small>{item.taskCategory ?? item.taskKind} · {item.projectArea ?? "project-wide"} · {item.stage}</small></div>
                <div><strong>{item.effort ?? "default"}</strong><small>reasoning level</small></div>
                <div><strong>{item.status === "ok" ? "completed" : item.status}</strong><small>{compactDuration(item.durationMs)} · {(item.inputTokens + item.outputTokens).toLocaleString()} tokens</small></div>
                <time>{relativeTime(item.createdAt)}</time>
              </summary>
              <div className="routing-ledger-detail">
                <p><strong>Why this model</strong>{item.selectionReason ?? "Legacy observation: selection rationale was not recorded."}</p>
                <p><strong>Why this reasoning level</strong>{item.effortReason ?? "Legacy observation: reasoning rationale was not recorded."}</p>
                {item.alternatives?.length ? <p><strong>Alternatives considered</strong>{item.alternatives.map((choice) => `${choice.provider}/${choice.model}${choice.effort ? ` · ${choice.effort}` : ""} (${choice.score})`).join(", ")}</p> : null}
                <p><strong>Evidence basis</strong>{item.evidenceKind ?? "execution"}{item.quality === undefined ? "" : ` · judged quality ${percent(item.quality)}`}{item.projectAreaSource ? ` · area from ${item.projectAreaSource.replace(/-/g, " ")}` : ""}</p>
              </div>
            </details>
          ))}
          {observations.length === 0 && <div className="model-fit-empty"><span>◌</span><h2>No observations match these filters</h2><p>Run a task in this context or loosen the category, area, stage, or reasoning filter.</p></div>}
        </div>
      </section>
    </section>
  );
}

export function KnowledgeBase({ active }: KnowledgeBaseProps) {
  const [overview, setOverview] = useState<KnowledgeOverview>(EMPTY_OVERVIEW);
  const [view, setView] = useState<KnowledgeView>("library");
  const [collection, setCollection] = useState<Collection>("all");
  const [project, setProject] = useState("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const next = await api.getKnowledgeOverview(project || undefined);
      setOverview(next);
      setSelectedId((current) => current && next.entries.some((entry) => entry.id === current)
        ? current
        : next.entries.find((entry) => entry.status !== "archived")?.id ?? null);
      setError("");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    if (!active) return;
    setLoading(true);
    void refresh();
    const timer = window.setInterval(() => void refresh(), 8_000);
    return () => window.clearInterval(timer);
  }, [active, refresh]);

  const visibleEntries = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return overview.entries.filter((entry) => {
      if (entry.status === "archived" || !collectionMatch(entry, collection)) return false;
      if (!normalized) return true;
      return [entry.title, entry.body, entry.kind, entry.context?.taskCategory, entry.context?.projectArea, ...entry.tags, ...(entry.evidence?.addenda.map((item) => item.body) ?? [])].filter(Boolean).join(" ").toLowerCase().includes(normalized);
    });
  }, [collection, overview.entries, query]);

  const selected = overview.entries.find((entry) => entry.id === selectedId) ?? null;

  const upsertEntry = (entry: KnowledgeEntry) => {
    setOverview((current) => ({
      ...current,
      entries: [entry, ...current.entries.filter((item) => item.id !== entry.id)],
    }));
    setSelectedId(entry.id);
  };

  const createNote = async () => {
    try {
      const entry = await api.createKnowledgeEntry({
        scope: project ? "project" : "global",
        ...(project ? { projectKey: project } : {}),
        kind: "project-note",
        title: "Untitled note",
        body: "",
        tags: [],
        confidence: 0.7,
      });
      setCollection("all");
      setView("library");
      upsertEntry(entry);
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  return (
    <div className="knowledge-shell">
      <header className="knowledge-topbar">
        <div className="knowledge-heading"><span>KNOWLEDGE</span><strong>Durable project memory</strong></div>
        <div className="knowledge-search"><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search notes, evidence, tags…" /></div>
        <button className="icon-button" title="Refresh knowledge" onClick={() => void refresh()}>↻</button>
        <button className="button button-primary" onClick={() => void createNote()}>＋ New note</button>
      </header>

      <div className="knowledge-body">
        <aside className="knowledge-nav">
          <div className="knowledge-mode-switch">
            <button className={view === "library" ? "active" : ""} onClick={() => setView("library")}><span>▤</span> Library</button>
            <button className={view === "models" ? "active" : ""} onClick={() => setView("models")}><span>◉</span> Model fit</button>
          </div>

          <section>
            <h2>COLLECTIONS</h2>
            {COLLECTIONS.map((item) => (
              <button key={item.id} className={`knowledge-nav-row${collection === item.id && view === "library" ? " active" : ""}`} onClick={() => { setCollection(item.id); setView("library"); }}>
                <span>{item.icon}</span><strong>{item.label}</strong><small>{countFor(overview.entries, item.id)}</small>
              </button>
            ))}
          </section>

          <section className="knowledge-projects">
            <h2>PROJECTS</h2>
            <button className={`knowledge-nav-row${project === "" ? " active" : ""}`} onClick={() => setProject("")}><span>⌂</span><strong>All projects</strong><small>{overview.projects.length}</small></button>
            {overview.projects.map((item) => (
              <button key={item.key} className={`knowledge-nav-row${project === item.key ? " active" : ""}`} title={item.key} onClick={() => setProject(item.key)}>
                <span>⌁</span><strong>{projectLabel(item.key)}</strong><small>{item.entries}</small>
              </button>
            ))}
          </section>

          <div className="knowledge-nav-foot">
            <span><i className={error ? "error" : ""} /> {error ? "Knowledge offline" : "SQLite · durable"}</span>
            <small>{overview.totals.entries} records · {overview.totals.observations} observations</small>
          </div>
        </aside>

        {view === "models" ? <ModelFitView overview={overview} /> : (
          <div className="knowledge-library">
            <section className="knowledge-list">
              <header><div><span>{COLLECTIONS.find((item) => item.id === collection)?.label}</span><small>{visibleEntries.length} records{project ? ` in ${projectLabel(project)}` : ""}</small></div><button className="icon-button" title="Sort: newest first">⇅</button></header>
              <div className="knowledge-list-scroll">
                {loading && overview.entries.length === 0 ? <div className="knowledge-list-empty"><span className="loading-ring" /><p>Loading durable memory…</p></div> : visibleEntries.map((entry) => (
                  <button key={entry.id} className={`knowledge-card${entry.id === selectedId ? " selected" : ""}`} onClick={() => setSelectedId(entry.id)}>
                    <div className="knowledge-card-top"><span className={`knowledge-kind kind-${entry.kind}`}>{kindLabel(entry.kind)}</span>{entry.status === "pinned" && <b title="Pinned">◆</b>}<time>{relativeTime(entry.updatedAt)}</time></div>
                    <strong>{entry.title}</strong>
                    <p>{entry.body.replace(/[#*_`>\[\]]/g, " ").trim() || "Empty note"}</p>
                    <footer>{entry.evidence && <span className="knowledge-occurrences">×{entry.evidence.occurrences} · {entry.evidence.successes}/{entry.evidence.failures}</span>}{entry.tags.slice(0, entry.evidence ? 2 : 3).map((tag) => <span key={tag}>#{tag}</span>)}<i>{percent(entry.confidence)}</i></footer>
                  </button>
                ))}
                {!loading && visibleEntries.length === 0 && <div className="knowledge-list-empty"><span>◌</span><h3>No matching records</h3><p>Change the project or collection, or create a durable note.</p></div>}
              </div>
            </section>
            <KnowledgeEditor entry={selected} entries={overview.entries} project={project} onSaved={upsertEntry} />
          </div>
        )}
      </div>
    </div>
  );
}
