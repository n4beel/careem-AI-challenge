/**
 * The taxonomy is closed on purpose. A model allowed to invent its own
 * categories produces a different vocabulary on every run, which makes the
 * output impossible to track, threshold, or gate on.
 */
export const CATEGORIES = [
  "naming",
  "control_flow",
  "error_handling",
  "abstraction",
  "concurrency",
  "api_design",
  "documentation",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const SEVERITIES = ["info", "minor", "major"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A finding produced by a deterministic rule. Never delegated to the model. */
export interface DeterministicFinding {
  rule: string;
  file: string;
  line: number;
  category: Category;
  severity: Severity;
  message: string;
}

/** A finding as the model emitted it, before any validation. */
export interface RawModelFinding {
  line?: unknown;
  category?: unknown;
  severity?: unknown;
  message?: unknown;
  identifier?: unknown;
  suggestion?: unknown;
}

/** A model finding that survived every gate. */
export interface ValidatedFinding {
  file: string;
  line: number;
  category: Category;
  severity: Severity;
  message: string;
  identifier: string;
  suggestion: string;
}

export type GateId =
  | "G1_SCHEMA"
  | "G2_LINE_RANGE"
  | "G3_CATEGORY"
  | "G4_DUPLICATE"
  | "G5_IDENTIFIER_ANCHOR"
  | "G6_SELF_CONSISTENCY"
  | "G7_BUDGET";

export interface Rejection {
  gate: GateId;
  reason: string;
  finding: RawModelFinding;
}

export interface FileReview {
  file: string;
  lineCount: number;
  deterministic: DeterministicFinding[];
  accepted: ValidatedFinding[];
  rejected: Rejection[];
  rawModelCount: number;
}

export interface SourceFile {
  path: string;
  lines: string[];
}
