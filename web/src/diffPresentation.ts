export type DiffLineTone = "context" | "addition" | "deletion" | "empty" | "meta";

export interface SideBySideDiffRow {
  id: string;
  kind: "content" | "meta";
  oldLine?: number;
  newLine?: number;
  oldText?: string;
  newText?: string;
  oldTone: DiffLineTone;
  newTone: DiffLineTone;
  meta?: string;
}

export interface SideBySideAssessment {
  supported: boolean;
  reason?: string;
}

interface PendingLine {
  line: number;
  text: string;
}

/**
 * Conservatively decide whether a patch can be represented without implying
 * content that the server did not return. Unified view remains authoritative.
 */
export function assessSideBySideDiff(patch: string, truncated: boolean): SideBySideAssessment {
  if (truncated) return { supported: false, reason: "Side-by-side is unavailable because this server preview is truncated." };
  if (/^(?:GIT binary patch|Binary files .* differ)$/m.test(patch)) {
    return { supported: false, reason: "Binary changes have no line-level side-by-side representation." };
  }
  if (/^(?:rename from|rename to|similarity index) /m.test(patch)) {
    return { supported: false, reason: "Rename metadata is shown in authoritative unified view." };
  }
  if (!/^@@ /m.test(patch)) {
    return { supported: false, reason: "This patch has metadata only and no line hunks to align." };
  }
  return { supported: true };
}

/** Align deletion/addition runs within unified hunks for a review-only view. */
export function sideBySideRows(patch: string): SideBySideDiffRow[] {
  const rows: SideBySideDiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let serial = 0;
  let deletions: PendingLine[] = [];
  let additions: PendingLine[] = [];

  const push = (row: Omit<SideBySideDiffRow, "id">) => {
    serial += 1;
    rows.push({ id: `diff-row-${serial}`, ...row });
  };
  const flushChanges = () => {
    const count = Math.max(deletions.length, additions.length);
    for (let index = 0; index < count; index += 1) {
      const deletion = deletions[index];
      const addition = additions[index];
      push({
        kind: "content",
        ...(deletion ? { oldLine: deletion.line, oldText: deletion.text } : {}),
        ...(addition ? { newLine: addition.line, newText: addition.text } : {}),
        oldTone: deletion ? "deletion" : "empty",
        newTone: addition ? "addition" : "empty",
      });
    }
    deletions = [];
    additions = [];
  };

  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      flushChanges();
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      push({ kind: "meta", oldTone: "meta", newTone: "meta", meta: line });
      continue;
    }
    if (!inHunk || line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("# ")) {
      flushChanges();
      if (line || rows.length) push({ kind: "meta", oldTone: "meta", newTone: "meta", meta: line || " " });
      if (line.startsWith("diff ") || line.startsWith("# ")) inHunk = false;
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      deletions.push({ line: oldLine, text: line.slice(1) });
      oldLine += 1;
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions.push({ line: newLine, text: line.slice(1) });
      newLine += 1;
      continue;
    }
    flushChanges();
    if (line.startsWith(" ")) {
      push({
        kind: "content",
        oldLine,
        newLine,
        oldText: line.slice(1),
        newText: line.slice(1),
        oldTone: "context",
        newTone: "context",
      });
      oldLine += 1;
      newLine += 1;
    } else {
      push({ kind: "meta", oldTone: "meta", newTone: "meta", meta: line || " " });
    }
  }
  flushChanges();
  return rows;
}
