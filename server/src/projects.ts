import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findProjectByRoot, getProject, listProjects, saveProject } from "./store.js";
import type { ProjectIsolation, ProjectRecord } from "./types.js";
import { safeGitText } from "./safeGit.js";

const COLORS = ["#68a4ff", "#55c7a5", "#c693ff", "#f19a66", "#e36f8d", "#d3b34f"];

function canonicalDirectory(root: string): string {
  if (!root.trim() || !path.isAbsolute(root)) {
    throw new Error("project root must be an absolute path");
  }
  const canonical = fs.realpathSync(root);
  if (!fs.statSync(canonical).isDirectory()) throw new Error(`project root is not a directory: ${root}`);
  return canonical;
}

function gitValue(root: string, args: string[]): string | undefined {
  try {
    const value = safeGitText(root, args).trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function defaultName(root: string): string {
  return path.basename(root) || root;
}

function projectColor(root: string): string {
  let hash = 0;
  for (const character of root) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length]!;
}

export function registerProject(input: {
  root: string;
  name?: string;
  trusted: boolean;
  defaultGraphId?: string;
  isolation?: ProjectIsolation;
}): ProjectRecord {
  if (input.trusted !== true) throw new Error("project root must be explicitly trusted");
  const root = canonicalDirectory(input.root);
  const existing = findProjectByRoot(root);
  const now = Date.now();
  if (existing) {
    const reopened: ProjectRecord = {
      ...existing,
      archived: false,
      lastOpenedAt: now,
      updatedAt: now,
    };
    saveProject(reopened);
    return reopened;
  }
  const name = input.name?.trim() || defaultName(root);
  const repositoryRoot = gitValue(root, ["rev-parse", "--show-toplevel"]);
  const branch = repositoryRoot ? gitValue(root, ["branch", "--show-current"]) : undefined;
  const project: ProjectRecord = {
    id: `${defaultName(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "project"}-${crypto.randomUUID().slice(0, 8)}`,
    name,
    root,
    trust: "trusted",
    trustedAt: now,
    ...(input.defaultGraphId ? { defaultGraphId: input.defaultGraphId } : {}),
    flowEvolution: "tuned",
    flowStewardDueRuns: 5,
    flowStewardMaxAgeDays: 30,
    flowStewardCadenceHours: 24,
    isolation: input.isolation ?? "shared",
    ...(repositoryRoot ? { repositoryRoot } : {}),
    ...(branch ? { branch } : {}),
    color: projectColor(root),
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: now,
  };
  saveProject(project);
  return project;
}

export function projects(includeArchived = false): ProjectRecord[] {
  return listProjects(includeArchived);
}

export function projectForRun(id: string): ProjectRecord {
  const project = getProject(id);
  if (!project) throw new Error("project not found");
  if (project.archived) throw new Error("project is archived; restore it before starting a new task");
  if (!fs.existsSync(project.root)) throw new Error(`project root is missing: ${project.root}`);
  const canonical = canonicalDirectory(project.root);
  if (canonical !== project.root) throw new Error("project root has moved; register the new canonical path");
  const now = Date.now();
  const touched = { ...project, lastOpenedAt: now, updatedAt: now };
  saveProject(touched);
  return touched;
}

export function updateProject(
  id: string,
  patch: Partial<Pick<ProjectRecord,
    "name" | "defaultGraphId" | "isolation" | "color" | "pinned" | "archived" | "mcpInheritance"
    | "flowEvolution" | "flowStewardDueRuns" | "flowStewardMaxAgeDays" | "flowStewardCadenceHours"
  >>,
): ProjectRecord | undefined {
  const current = getProject(id);
  if (!current) return undefined;
  const name = patch.name?.trim();
  if (patch.name !== undefined && !name) throw new Error("project name cannot be empty");
  if (patch.flowEvolution !== undefined && !["manual", "tuned", "autonomous"].includes(patch.flowEvolution)) {
    throw new Error("flow evolution policy must be manual, tuned, or autonomous");
  }
  for (const [label, value, minimum, maximum] of [
    ["flowStewardDueRuns", patch.flowStewardDueRuns, 1, 100],
    ["flowStewardMaxAgeDays", patch.flowStewardMaxAgeDays, 1, 365],
    ["flowStewardCadenceHours", patch.flowStewardCadenceHours, 1, 24 * 30],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > maximum)) {
      throw new Error(`${label} must be an integer from ${minimum} through ${maximum}`);
    }
  }
  const updated: ProjectRecord = {
    ...current,
    ...patch,
    ...(name ? { name } : {}),
    root: current.root,
    trust: "trusted",
    trustedAt: current.trustedAt,
    updatedAt: Date.now(),
  };
  saveProject(updated);
  return updated;
}
