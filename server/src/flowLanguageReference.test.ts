import assert from "node:assert/strict";
import test from "node:test";
import { describeRoutingLanguage, routingLanguageReferenceNode, routingLanguageReferenceStructure } from "./flowLanguageReference.js";
import { POSTURE_PATCH_KEYS } from "./graphPostures.js";
import { ROUTING_CONFIG_ROOT_KEYS, ROUTING_NODE_TYPES, getRoutingConfigReference, getRoutingPorts, routingDataTypeKey } from "./routingLanguage.js";

test("generated flow-language reference covers the exact routing node catalog", () => {
  const reference = routingLanguageReferenceStructure();
  assert.deepEqual(reference.nodeTypes.map((item) => item.type), ROUTING_NODE_TYPES);
  assert.deepEqual(reference.posturePatchKeys, [...POSTURE_PATCH_KEYS].sort());
  const documentedRoots = new Set([...reference.commonConfig, ...reference.nodeTypes.flatMap((item) => item.config)]
    .flatMap((field) => field.path.split("/").map((part) => part.split(".")[0]!)));
  assert.deepEqual([...documentedRoots].sort(), [...ROUTING_CONFIG_ROOT_KEYS].sort());
  assert.ok(reference.edgeRules.some((rule) => /single-writer/i.test(rule)));
  assert.ok(reference.edgeRules.some((rule) => /Loop Regions/i.test(rule)));
  assert.ok(Buffer.byteLength(describeRoutingLanguage(), "utf8") <= 96 * 1024);
});

test("reference structure is regenerated from ports and validator-owned config fields", () => {
  const reference = routingLanguageReferenceStructure();
  for (const item of reference.nodeTypes) {
    const node = routingLanguageReferenceNode(item.type);
    const actualPortShape = getRoutingPorts(node).map((port) => ({
      id: port.id ?? "default",
      direction: port.direction,
      channel: port.channel,
      dataType: routingDataTypeKey(port.dataType),
      required: port.required === true,
      ...(port.maxConnections === undefined ? {} : { maxConnections: port.maxConnections }),
    }));
    // Dynamic nodes may expose more ports under the bounded reference fixture,
    // but every default validator port must remain documented verbatim.
    for (const port of actualPortShape) {
      assert.ok(item.ports.some((candidate) => JSON.stringify(candidate) === JSON.stringify(port)), `${item.type} is missing ${port.id}`);
    }
    assert.deepEqual(item.config, getRoutingConfigReference(item.type));
  }
});
