/**
 * Exact-match secret scrubbing for persisted/broadcast run events. Every
 * string in the event tree is compared against the loaded config secrets by
 * exact substring; matches are replaced wholesale. Pattern-based detection is
 * deliberately out of scope.
 */

export const CONFIG_SECRET_PLACEHOLDER = "<redacted:config-secret>";

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    // includes() first: no allocation unless a secret is actually present.
    if (!secrets.some((secret) => value.includes(secret))) return value;
    let redacted = value;
    for (const secret of secrets) {
      if (redacted.includes(secret)) redacted = redacted.split(secret).join(CONFIG_SECRET_PLACEHOLDER);
    }
    return redacted;
  }
  if (Array.isArray(value)) {
    let mutated = false;
    const items = value.map((item) => {
      const next = redactValue(item, secrets);
      if (next !== item) mutated = true;
      return next;
    });
    return mutated ? items : value;
  }
  if (value !== null && typeof value === "object") {
    let mutated = false;
    const entries: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const next = redactValue(item, secrets);
      if (next !== item) mutated = true;
      entries[key] = next;
    }
    return mutated ? entries : value;
  }
  return value;
}

/**
 * Deep-walk a plain event object and replace every exact occurrence of each
 * secret. Returns the same reference when nothing matched so large events are
 * never cloned on the hot path.
 */
export function redactSecrets(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value;
  return redactValue(value, secrets);
}
