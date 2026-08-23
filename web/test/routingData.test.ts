import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Inspector } from "../src/components/Inspector";
import { defaultConfig, makeNode, NODE_TYPE_META, toFlowNode } from "../src/graph";
import {
  getRoutingPorts,
  routingDataTypeKey,
  routingDataTypesCompatible,
  routingValueMatchesType,
  validateRoutingGraph,
} from "../src/routingLanguage";
import type { Graph, GraphNode } from "../src/types";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

test("agent data containers expose recursive structural type contracts", () => {
  const nested = { kind: "envelope", item: { kind: "list", item: "model-candidate" } } as const;
  assert.equal(routingDataTypeKey(nested), "envelope<list<model-candidate>>");
  assert.equal(routingDataTypesCompatible(
    { kind: "list", item: "work-item" },
    { kind: "list", item: "any" },
  ), true);
  assert.equal(routingDataTypesCompatible(
    { kind: "list", item: "work-item" },
    { kind: "list", item: "model-candidate" },
  ), false);
  assert.equal(routingValueMatchesType({ objective: "Fix tests" }, "work-item"), true);
  assert.equal(routingValueMatchesType("Fix tests", "work-item"), false);
});

test("new collection nodes have visible agent-specific defaults and port contracts", () => {
  assert.deepEqual(defaultConfig("typed-list"), { typedList: { itemType: "work-item", items: [] } });
  assert.match(NODE_TYPE_META["typed-list"].hint, /work set/);
  const list = makeNode("typed-list", { x: 10, y: 20 });
  const update = makeNode("list-update", { x: 300, y: 20 });
  assert.equal(routingDataTypeKey(getRoutingPorts(list)[0]!.dataType), "list<work-item>");
  assert.deepEqual(getRoutingPorts(update).map((port) => port.label), ["list", "item", "when", "updated list", "changed", "length"]);
});

test("web compiler rejects a list whose configured values violate its item type", () => {
  const graph: Graph = {
    id: "bad-list",
    name: "Bad list",
    nodes: [
      { id: "input", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      {
        id: "list",
        type: "typed-list",
        label: "Work items",
        config: { typedList: { itemType: "work-item", items: [{ id: "item-1", value: "not an object" }] } },
        position: { x: 0, y: 100 },
      },
      { id: "output", type: "output", label: "Output", config: {}, position: { x: 0, y: 200 } },
    ],
    edges: [{ id: "control", from: "input", to: "output", kind: "success", channel: "control" }],
  };
  assert.ok(validateRoutingGraph(graph).some((diagnostic) => diagnostic.code === "data-collection-config" && diagnostic.nodeId === "list"));
});

test("typed-list inspector explains and exposes the empty runtime working set", () => {
  const graphNode: GraphNode = {
    id: "candidate-list",
    type: "typed-list",
    label: "Candidate models",
    config: { typedList: { itemType: "model-candidate", items: [] } },
    position: { x: 0, y: 0 },
  };
  const markup = renderToStaticMarkup(React.createElement(Inspector, {
    node: toFlowNode(graphNode),
    edge: null,
    providers: [],
    onUpdateNode: () => undefined,
    onUpdateConfig: () => undefined,
    onUpdateEdge: () => undefined,
    onDeleteEdge: () => undefined,
    onDeleteNode: () => undefined,
  }));
  assert.match(markup, /Initial working set/);
  assert.match(markup, /Empty is a valid initial state/);
  assert.match(markup, /model candidate/);
  assert.match(markup, /list&lt;model-candidate&gt;/);
});
