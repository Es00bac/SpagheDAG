import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { transitionWorkspacePanel } from "../src/workspacePanels";

test("compact workspace panels are mutually exclusive while desktop panels remain independent", () => {
  assert.deepEqual(
    transitionWorkspacePanel({ library: false, inspector: false }, "library", true),
    { library: true, inspector: false },
  );
  assert.deepEqual(
    transitionWorkspacePanel({ library: true, inspector: false }, "inspector", true),
    { library: false, inspector: true },
  );
  assert.deepEqual(
    transitionWorkspacePanel({ library: false, inspector: true }, "inspector", true),
    { library: false, inspector: false },
  );
  assert.deepEqual(
    transitionWorkspacePanel({ library: true, inspector: false }, "inspector", false),
    { library: true, inspector: true },
  );
});

test("the compact graph workspace exposes real labelled sheets and keyboard dismissal", () => {
  const editor = readFileSync(new URL("../src/components/GraphEditor.tsx", import.meta.url), "utf8");
  assert.match(editor, /aria-controls="workspace-node-library-panel"/);
  assert.match(editor, /aria-controls="workspace-inspector-panel"/);
  assert.match(editor, /aria-expanded=\{showLibrary\}/);
  assert.match(editor, /aria-expanded=\{showInspector\}/);
  assert.match(editor, /id="workspace-node-library-panel"/);
  assert.match(editor, /id="workspace-inspector-panel"/);
  assert.match(editor, /role=\{compactPanels \? "dialog" : undefined\}/);
  assert.match(editor, /Close node library/);
  assert.match(editor, /Close inspector/);
  assert.match(editor, /event\.key === "Escape"/);
  assert.match(editor, /\.focus\(\)/);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width: 650px\)[\s\S]*?\.editor \.workspace-panel-sheet\s*\{[^}]*position:\s*fixed/);
  assert.match(css, /\.editor \.workspace-panel-scrim\s*\{[^}]*display:\s*block/);
  assert.match(css, /\.editor \.workspace-panel-sheet-close\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/);
});
