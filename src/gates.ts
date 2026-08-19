import {
  CATEGORIES,
  SEVERITIES,
  type Category,
  type DeterministicFinding,
  type RawModelFinding,
  type Rejection,
  type Severity,
  type SourceFile,
  type ValidatedFinding,
} from "./types.js";

/**
 * The gate layer.
 *
 * A language model asked to review code produces output that reads like a review
 * whether or not it corresponds to the file. The failure is not that the model is
 * wrong often; it is that the wrong output is indistinguishable from the right
 * output by inspection. Fluency is not correctness, and a reviewer cannot tell
 * them apart without going back to the source, which defeats the point of the tool.
 *
 * So nothing the model says is trusted. Every finding is checked against the file
 * it claims to describe, and anything that fails is dropped rather than shown.
 * A tool that emits fewer, verified comments is more useful than one that emits
 * more, unverifiable ones.
 */

const MAX_FINDINGS_PER_FILE = 8;
const MIN_MESSAGE_CHARS = 25;
const MAX_MESSAGE_CHARS = 400;
/** How far from the cited line the named identifier may appear. */
const ANCHOR_WINDOW = 3;

export interface GateResult {
  accepted: ValidatedFinding[];
  rejected: Rejection[];
}

/**
 * G1 — Schema.
 * Shape, types, and enum membership. A finding that does not parse cannot be
 * checked by any later gate, so this one runs first and is fatal for the finding.
 */
function gateSchema(f: RawModelFinding): string | null {
  if (typeof f.line !== "number" || !Number.isInteger(f.line) || f.line < 1) {
    return "line is not a positive integer";
  }
  if (typeof f.message !== "string" || f.message.length < MIN_MESSAGE_CHARS) {
    return `message shorter than ${MIN_MESSAGE_CHARS} chars`;
  }
  if ((f.message as string).length > MAX_MESSAGE_CHARS) {
    return `message longer than ${MAX_MESSAGE_CHARS} chars`;
  }
  if (typeof f.identifier !== "string" || !f.identifier.trim()) {
    return "identifier missing";
  }
  if (typeof f.suggestion !== "string" || !f.suggestion.trim()) {
    return "suggestion missing";
  }
  if (typeof f.severity !== "string" || !SEVERITIES.includes(f.severity as Severity)) {
    return `severity not in [${SEVERITIES.join(", ")}]`;
  }
  return null;
}

/**
 * G3 — Category.
 * Closed taxonomy. Invented categories are silently discarded rather than
 * widening the vocabulary run over run.
 */
function gateCategory(f: RawModelFinding): string | null {
  if (typeof f.category !== "string" || !CATEGORIES.includes(f.category as Category)) {
    return `category "${String(f.category)}" not in taxonomy`;
  }
  return null;
}

/**
 * G2 — Line range.
 * The cited line must exist. Models routinely cite lines past the end of a file,
 * particularly on the second half of a long input.
 */
function gateLineRange(f: RawModelFinding, file: SourceFile): string | null {
  const line = f.line as number;
  if (line > file.lines.length) {
    return `line ${line} exceeds file length ${file.lines.length}`;
  }
  return null;
}

/**
 * G5 — Identifier anchor. The important one.
 *
 * The finding must name an identifier, and that identifier must actually appear
 * within a few lines of the location it cites. This is what catches the
 * characteristic LLM review failure: a fluent, plausible, well-argued comment
 * about a variable or function that is not there.
 *
 * It is a cheap check. It is also the only one that tests whether the model was
 * looking at the file rather than at the shape of code in general.
 */
function gateIdentifierAnchor(f: RawModelFinding, file: SourceFile): string | null {
  const identifier = (f.identifier as string).trim();
  const line = f.line as number;

  const lo = Math.max(0, line - 1 - ANCHOR_WINDOW);
  const hi = Math.min(file.lines.length, line + ANCHOR_WINDOW);
  const window = file.lines.slice(lo, hi).join("\n");

  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b${escaped}\\b`).test(window)) return null;

  // Absent from the window: is it anywhere in the file at all?
  const whole = file.lines.join("\n");
  if (new RegExp(`\\b${escaped}\\b`).test(whole)) {
    return `identifier "${identifier}" exists in file but not within ${ANCHOR_WINDOW} lines of cited line ${line}`;
  }
  return `identifier "${identifier}" does not appear anywhere in ${file.path}`;
}

/**
 * G4 — Duplicate.
 * If a deterministic rule already reported this line and category, the model adds
 * nothing. The rule is the better source: it is reproducible and it is cheap.
 */
function gateDuplicate(f: RawModelFinding, deterministic: DeterministicFinding[]): string | null {
  const hit = deterministic.find(
    (d) => d.line === (f.line as number) && d.category === (f.category as Category),
  );
  return hit ? `duplicates deterministic rule ${hit.rule} at line ${hit.line}` : null;
}

/** Stable key for cross-run comparison. */
export function findingKey(f: RawModelFinding): string {
  return `${String(f.line)}|${String(f.category)}|${String(f.identifier)}`.toLowerCase();
}

/**
 * G6 — Self-consistency.
 * Two passes at temperature 0. A finding present in one run and absent from the
 * other is not a finding, it is sampling noise. A review tool that returns
 * different results on the same input is not usable in a pipeline.
 */
export function selfConsistencyFilter(
  passA: RawModelFinding[],
  passB: RawModelFinding[],
): { agreed: RawModelFinding[]; dropped: RawModelFinding[] } {
  const keysB = new Set(passB.map(findingKey));
  const agreed: RawModelFinding[] = [];
  const dropped: RawModelFinding[] = [];
  for (const f of passA) {
    (keysB.has(findingKey(f)) ? agreed : dropped).push(f);
  }
  return { agreed, dropped };
}

/**
 * Run every per-finding gate in order. Order matters: schema first, because the
 * later gates read fields the schema gate is what guarantees.
 */
export function runGates(
  raw: RawModelFinding[],
  file: SourceFile,
  deterministic: DeterministicFinding[],
): GateResult {
  const accepted: ValidatedFinding[] = [];
  const rejected: Rejection[] = [];

  for (const f of raw) {
    let reason = gateSchema(f);
    if (reason) {
      rejected.push({ gate: "G1_SCHEMA", reason, finding: f });
      continue;
    }
    reason = gateCategory(f);
    if (reason) {
      rejected.push({ gate: "G3_CATEGORY", reason, finding: f });
      continue;
    }
    reason = gateLineRange(f, file);
    if (reason) {
      rejected.push({ gate: "G2_LINE_RANGE", reason, finding: f });
      continue;
    }
    reason = gateIdentifierAnchor(f, file);
    if (reason) {
      rejected.push({ gate: "G5_IDENTIFIER_ANCHOR", reason, finding: f });
      continue;
    }
    reason = gateDuplicate(f, deterministic);
    if (reason) {
      rejected.push({ gate: "G4_DUPLICATE", reason, finding: f });
      continue;
    }

    accepted.push({
      file: file.path,
      line: f.line as number,
      category: f.category as Category,
      severity: f.severity as Severity,
      message: f.message as string,
      identifier: (f.identifier as string).trim(),
      suggestion: f.suggestion as string,
    });
  }

  /**
   * G7 — Budget.
   * A review with forty comments does not get read. Keep the most severe, and
   * record what was cut so the number is visible rather than silently lost.
   */
  const rank: Record<Severity, number> = { major: 0, minor: 1, info: 2 };
  accepted.sort((a, b) => rank[a.severity] - rank[b.severity] || a.line - b.line);
  if (accepted.length > MAX_FINDINGS_PER_FILE) {
    for (const cut of accepted.slice(MAX_FINDINGS_PER_FILE)) {
      rejected.push({
        gate: "G7_BUDGET",
        reason: `over per-file budget of ${MAX_FINDINGS_PER_FILE}`,
        finding: cut as unknown as RawModelFinding,
      });
    }
    accepted.length = MAX_FINDINGS_PER_FILE;
  }

  return { accepted, rejected };
}
