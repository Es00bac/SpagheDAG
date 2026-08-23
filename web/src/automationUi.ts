import { parseAutomationDefinitionInput } from "./automations";
import { prepareAutomationDraft, type AutomationEditorDraft } from "./automationDrafts";
import type {
  AutomationDefinitionInput,
  AutomationOccurrenceRecord,
  AutomationRecord,
  AutomationTarget,
} from "./types";

function localInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function automationProjectId(record: AutomationRecord): string {
  return record.definition.target.projectId;
}

export function draftFromAutomation(record: AutomationRecord): AutomationEditorDraft {
  const { definition } = record;
  const target = definition.target;
  const schedule = definition.schedule;
  return prepareAutomationDraft({
    name: definition.name,
    scheduleKind: schedule.kind,
    atLocal: schedule.kind === "at" ? localInputValue(schedule.at) : "",
    cronExpression: schedule.kind === "cron" ? schedule.expression : "0 9 * * 1-5",
    timezone: schedule.kind === "cron" ? schedule.timezone : (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
    targetKind: target.kind,
    projectId: target.projectId,
    graphId: target.kind === "fresh_task" ? target.graphId ?? target.graph?.id ?? "" : "",
    existingTaskId: target.kind === "existing_task" ? target.taskId : "",
    nodeId: target.kind === "existing_task" ? target.nodeId : "",
    prompt: target.prompt,
    workspaceMode: target.kind === "fresh_task" ? target.workspace.mode : "shared_read_only",
    misfireMode: definition.misfirePolicy.mode,
    graceMs: definition.misfirePolicy.mode === "skip" ? "3600000" : String(definition.misfirePolicy.graceMs),
    maxOccurrences: definition.misfirePolicy.mode === "catch_up" ? String(definition.misfirePolicy.maxOccurrences) : "3",
    maxActive: String(definition.concurrencyPolicy.maxActive),
    overlap: definition.concurrencyPolicy.overlap,
    maxPending: String(definition.concurrencyPolicy.maxPending),
    notifyOn: [...definition.notifications.notifyOn],
    references: structuredClone(target.references ?? []),
    ...(target.extensions ? { extensions: structuredClone(target.extensions) } : {}),
    ...(target.kind === "fresh_task" && target.mcp ? { mcp: structuredClone(target.mcp) } : {}),
    ...(target.kind === "fresh_task" && target.plugins ? { plugins: structuredClone(target.plugins) } : {}),
  });
}

function integer(value: string, label: string, minimum = 0): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error(`${label} must be a whole number of at least ${minimum}.`);
  return parsed;
}

export function definitionFromAutomationDraft(draft: AutomationEditorDraft): AutomationDefinitionInput {
  let schedule: AutomationDefinitionInput["schedule"];
  if (draft.scheduleKind === "at") {
    const at = Date.parse(draft.atLocal);
    if (!Number.isFinite(at)) throw new Error("Choose a valid one-time date and time.");
    schedule = { kind: "at", at };
  } else {
    schedule = {
      kind: "cron",
      expression: draft.cronExpression,
      timezone: draft.timezone,
      dialect: "numeric-vixie-5",
      dstPolicy: { gap: "skip", overlap: "first" },
    };
  }

  let target: AutomationDefinitionInput["target"];
  if (draft.targetKind === "fresh_task") {
    target = {
      kind: "fresh_task",
      projectId: draft.projectId,
      prompt: draft.prompt,
      ...(draft.graphId ? { graphId: draft.graphId } : {}),
      ...(draft.references.length ? { references: structuredClone(draft.references) } : {}),
      ...(draft.extensions ? { extensions: structuredClone(draft.extensions) } : {}),
      ...(draft.mcp ? { mcp: structuredClone(draft.mcp) } : {}),
      ...(draft.plugins ? { plugins: structuredClone(draft.plugins) } : {}),
      workspace: { mode: draft.workspaceMode },
    };
  } else {
    target = {
      kind: "existing_task",
      taskId: draft.existingTaskId,
      nodeId: draft.nodeId,
      prompt: draft.prompt,
      ...(draft.references.length ? { references: structuredClone(draft.references) } : {}),
      ...(draft.extensions ? { extensions: structuredClone(draft.extensions) } : {}),
    };
  }

  const graceMs = draft.misfireMode === "skip" ? undefined : integer(draft.graceMs, "Misfire grace", 1);
  return parseAutomationDefinitionInput({
    name: draft.name,
    schedule,
    target,
    misfirePolicy: draft.misfireMode === "skip"
      ? { mode: "skip" }
      : draft.misfireMode === "fire_once"
        ? { mode: "fire_once", graceMs }
        : { mode: "catch_up", graceMs, maxOccurrences: integer(draft.maxOccurrences, "Catch-up limit", 1) },
    concurrencyPolicy: {
      maxActive: integer(draft.maxActive, "Maximum active occurrences", 1),
      overlap: draft.overlap,
      maxPending: integer(draft.maxPending, "Maximum pending occurrences"),
    },
    unattendedPolicy: { approvalPolicy: "deny", uncertainEffect: "needs_attention" },
    notifications: { notifyOn: [...draft.notifyOn] },
  });
}

export function targetSummary(target: AutomationTarget): string {
  if (target.kind === "fresh_task") {
    return `${target.graphId ?? target.graph?.name ?? "inline workflow"} · ${target.workspace.mode.replace(/_/g, " ")}`;
  }
  return `Continue task ${target.taskId.slice(0, 8)} · node ${target.nodeId}`;
}

export function occurrenceTone(status: AutomationOccurrenceRecord["status"]): "active" | "success" | "warning" | "danger" | "muted" {
  if (status === "queued" || status === "preparing" || status === "admitted" || status === "running" || status === "cancelling") return "active";
  if (status === "succeeded") return "success";
  if (status === "needs_attention" || status === "skipped") return "warning";
  if (status === "failed" || status === "interrupted") return "danger";
  return "muted";
}

export function occurrenceCanCancel(status: AutomationOccurrenceRecord["status"]): boolean {
  return status === "queued" || status === "preparing" || status === "admitted" || status === "running" || status === "cancelling";
}
