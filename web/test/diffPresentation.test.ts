import assert from "node:assert/strict";
import test from "node:test";
import { assessSideBySideDiff, sideBySideRows } from "../src/diffPresentation";

const patch = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -4,4 +4,5 @@
 same
-old one
-old two
+new one
+new two
+new three
 tail`;

test("side-by-side rows preserve hunk line numbers and align change runs", () => {
  const rows = sideBySideRows(patch).filter((row) => row.kind === "content");
  assert.deepEqual(rows.map((row) => [row.oldLine, row.newLine, row.oldTone, row.newTone]), [
    [4, 4, "context", "context"],
    [5, 5, "deletion", "addition"],
    [6, 6, "deletion", "addition"],
    [undefined, 7, "empty", "addition"],
    [7, 8, "context", "context"],
  ]);
  assert.equal(rows[3]?.newText, "new three");
});

test("side-by-side mode fails closed for lossy or metadata-only previews", () => {
  assert.deepEqual(assessSideBySideDiff(patch, false), { supported: true });
  assert.match(assessSideBySideDiff(patch, true).reason ?? "", /truncated/i);
  assert.match(assessSideBySideDiff("Binary files a/x and b/x differ", false).reason ?? "", /binary/i);
  assert.match(assessSideBySideDiff("similarity index 100%\nrename from a\nrename to b", false).reason ?? "", /rename/i);
  assert.match(assessSideBySideDiff("new file mode 100644", false).reason ?? "", /no line hunks/i);
});
