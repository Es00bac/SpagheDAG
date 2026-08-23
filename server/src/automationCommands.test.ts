import assert from "node:assert/strict";
import test from "node:test";
import type { AutomationCommandRecord } from "./types.js";
import {
  AutomationContractError,
  automationCommandMatches,
  automationPublicError,
  parseAutomationCommandEnvelope,
  parseAutomationDefinitionInput,
} from "./automationCommands.js";

const taskId = "10000000-0000-4000-8000-000000000001";

function definition(prompt: string, name = "Nightly check") {
  return {
    name,
    schedule: { kind: "cron" as const, expression: "*/5 * * * *", timezone: "UTC" },
    target: {
      kind: "existing_task" as const,
      taskId,
      nodeId: "agent",
      prompt,
    },
  };
}

test("automation prompt bytes round trip while labels remain single-line", () => {
  const prompt = "\n\t```ts\nconst exact = true;\n```\n";
  const parsed = parseAutomationDefinitionInput(definition(prompt), 0);
  assert.equal(parsed.target.prompt, prompt);
  assert.throws(
    () => parseAutomationDefinitionInput(definition(prompt, "bad\nname"), 0),
    (error) => error instanceof AutomationContractError && error.code === "automation_input_invalid",
  );
});

test("automation prompt rejects hostile C0 controls but retains tab, LF, and CR", () => {
  assert.throws(
    () => parseAutomationDefinitionInput(definition("safe\u0001unsafe"), 0),
    (error) => error instanceof AutomationContractError && error.code === "automation_input_invalid",
  );
  assert.equal(parseAutomationDefinitionInput(definition("a\tb\r\nc"), 0).target.prompt, "a\tb\r\nc");
});

test("automation command parser preserves the raw definition for exact replay matching", () => {
  const command = parseAutomationCommandEnvelope({
    protocol: "spaghedag.automation-commands",
    version: 1,
    commandId: "20000000-0000-4000-8000-000000000001",
    automationId: "30000000-0000-4000-8000-000000000001",
    expectedRevision: 0,
    actor: "operator:test",
    intent: { type: "automation.create", definition: definition("  exact prompt  ") },
  });
  assert.equal(command.intent.type, "automation.create");
  if (command.intent.type === "automation.create") {
    assert.equal(command.intent.definition.target.prompt, "  exact prompt  ");
  }
});

test("automation replay matching is insensitive to JSON object key order", () => {
  const envelope = parseAutomationCommandEnvelope({
    protocol: "spaghedag.automation-commands",
    version: 1,
    commandId: "20000000-0000-4000-8000-000000000002",
    automationId: "30000000-0000-4000-8000-000000000002",
    expectedRevision: 0,
    actor: "operator:test",
    intent: { type: "automation.create", definition: definition("same") },
  });
  assert.equal(envelope.intent.type, "automation.create");
  if (envelope.intent.type !== "automation.create") return;
  const reordered = {
    ...envelope,
    intent: {
      type: "automation.create" as const,
      definition: {
        target: envelope.intent.definition.target,
        schedule: envelope.intent.definition.schedule,
        name: "Nightly check",
      },
    },
  };
  const record: AutomationCommandRecord = {
    ...reordered,
    status: "applied",
    createdAt: 1,
  };
  assert.equal(automationCommandMatches(record, envelope), true);
});

test("existing-task automation concurrency is exactly one active occurrence", () => {
  assert.throws(
    () => parseAutomationDefinitionInput({
      ...definition("scheduled"),
      concurrencyPolicy: { maxActive: 2, overlap: "coalesce_latest", maxPending: 1 },
    }, 0),
    (error) => error instanceof AutomationContractError
      && error.code === "automation_existing_task_concurrency_invalid",
  );
});

test("automation public errors never expose filesystem paths", () => {
  const result = automationPublicError(new Error(
    "ENOENT: no such file or directory, realpath '/private/operator/project/secret'",
  ));
  assert.deepEqual(result, {
    code: "automation_request_failed",
    message: "automation request could not be completed",
    httpStatus: 400,
  });
  assert.equal(JSON.stringify(result).includes("/private/operator"), false);
});
