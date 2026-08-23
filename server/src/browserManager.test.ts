import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeBrowserUrl } from "./browserManager.js";

test("embedded browser accepts web URLs and rejects privileged schemes", () => {
  assert.equal(normalizeBrowserUrl("example.com"), "https://example.com/");
  assert.equal(normalizeBrowserUrl("http://127.0.0.1:4173/path"), "http://127.0.0.1:4173/path");
  assert.throws(() => normalizeBrowserUrl("file:///etc/passwd"), /Only http/);
  assert.throws(() => normalizeBrowserUrl("javascript:alert(1)"), /Only http/);
});
