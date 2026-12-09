import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../../..");
const dir = resolve(root, ".github/workflows");

export interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  "timeout-minutes"?: number;
}
export interface Job {
  needs?: string | string[];
  uses?: string;
  steps?: Step[];
  permissions?: unknown;
  services?: unknown;
  environment?: unknown;
  "timeout-minutes"?: number;
}
export interface Workflow {
  name?: string;
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": boolean | string };
  jobs: Record<string, Job>;
}

export const workflowFiles = (): string[] =>
  readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

export const readWorkflowText = (file: string): string => readFileSync(resolve(dir, file), "utf8");

export const loadWorkflow = (file: string): Workflow => parse(readWorkflowText(file)) as Workflow;

export const allSteps = (wf: Workflow): Step[] => Object.values(wf.jobs).flatMap((j) => j.steps ?? []);
