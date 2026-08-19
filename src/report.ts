import type { FileReview, GateId, Rejection } from "./types.js";

const GATE_NAMES: Record<GateId, string> = {
  G1_SCHEMA: "Schema",
  G2_LINE_RANGE: "Line exists",
  G3_CATEGORY: "Category in taxonomy",
  G4_DUPLICATE: "Not already found deterministically",
  G5_IDENTIFIER_ANCHOR: "Identifier anchored in source",
  G6_SELF_CONSISTENCY: "Present in both passes",
  G7_BUDGET: "Within per-file budget",
};

export interface Stats {
  files: number;
  deterministicFindings: number;
  rawModelFindings: number;
  accepted: number;
  rejectedByGate: Record<string, number>;
  survivalRate: string;
}

export function computeStats(reviews: FileReview[]): Stats {
  const rejectedByGate: Record<string, number> = {};
  let raw = 0, accepted = 0, det = 0;

  for (const r of reviews) {
    raw += r.rawModelCount;
    accepted += r.accepted.length;
    det += r.deterministic.length;
    for (const rej of r.rejected) {
      rejectedByGate[rej.gate] = (rejectedByGate[rej.gate] ?? 0) + 1;
    }
  }
  return {
    files: reviews.length,
    deterministicFindings: det,
    rawModelFindings: raw,
    accepted,
    rejectedByGate,
    survivalRate: raw ? `${Math.round((accepted / raw) * 100)}%` : "n/a",
  };
}

function rejectionTable(rejected: Rejection[]): string {
  if (!rejected.length) return "_No findings were rejected._\n";
  const rows = rejected.map((r) => {
    const f = r.finding;
    const msg = String(f.message ?? "").replace(/\|/g, "\\|").slice(0, 90);
    return `| ${GATE_NAMES[r.gate]} | ${String(f.line ?? "?")} | ${String(f.identifier ?? "?")} | ${r.reason} | ${msg} |`;
  });
  return [
    "| Gate | Line | Identifier | Why it was dropped | Model's comment |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

export function renderReport(reviews: FileReview[], stats: Stats): string {
  const out: string[] = [];
  out.push("# Review report", "");
  out.push(
    `${stats.files} file(s). ` +
      `${stats.deterministicFindings} deterministic finding(s). ` +
      `${stats.rawModelFindings} raw model finding(s), of which **${stats.accepted} survived the gates** (${stats.survivalRate}).`,
    "",
  );

  out.push("## Dropped by gate", "");
  const entries = Object.entries(stats.rejectedByGate).sort((a, b) => b[1] - a[1]);
  if (!entries.length) out.push("_Nothing dropped._", "");
  else {
    out.push("| Gate | Dropped |", "| --- | --- |");
    for (const [gate, n] of entries) out.push(`| ${GATE_NAMES[gate as GateId]} | ${n} |`);
    out.push("");
  }

  for (const r of reviews) {
    out.push(`## ${r.file}`, "");

    out.push(`### Deterministic (${r.deterministic.length})`, "");
    if (!r.deterministic.length) out.push("_Clean._", "");
    else {
      for (const d of r.deterministic) {
        out.push(`- **L${d.line}** \`${d.rule}\` (${d.severity}) — ${d.message}`);
      }
      out.push("");
    }

    out.push(`### Model, post-gate (${r.accepted.length} of ${r.rawModelCount})`, "");
    if (!r.accepted.length) out.push("_Nothing survived._", "");
    else {
      for (const a of r.accepted) {
        out.push(
          `- **L${a.line}** \`${a.identifier}\` — ${a.category} / ${a.severity}`,
          `  - ${a.message}`,
          `  - _Suggested:_ ${a.suggestion}`,
        );
      }
      out.push("");
    }

    out.push(`### Rejected (${r.rejected.length})`, "");
    out.push(rejectionTable(r.rejected));
  }

  return out.join("\n");
}
