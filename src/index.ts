import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { analyze } from "./deterministic.js";
import { runGates, selfConsistencyFilter } from "./gates.js";
import { computeStats, renderReport } from "./report.js";
import { parseRepoUrl, fetchRepoFiles } from "./fetch.js";
import { reviewFileTwice } from "./llm.js";
import type { FileReview, RawModelFinding, SourceFile } from "./types.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Two paths.
 *
 *   npm start                       replay: committed fixtures, no network, no key
 *   npm start -- <github repo url>  live:   fetch, call the model, run the gates
 *
 * The replay path exists so the result is reproducible by anyone, including a
 * reader with no API key. The gate layer is identical in both; only the source of
 * the model output differs.
 */

interface Fixture {
  file: string;
  passA: RawModelFinding[];
  passB: RawModelFinding[];
}

function loadSource(path: string): SourceFile {
  return { path, lines: readFileSync(join(root, path), "utf8").split("\n") };
}

function reviewOne(
  file: SourceFile,
  passA: RawModelFinding[],
  passB: RawModelFinding[],
): FileReview {
  const deterministic = analyze(file);

  // G6 first: a finding that is not stable across passes is not worth gating.
  const { agreed, dropped } = selfConsistencyFilter(passA, passB);
  const { accepted, rejected } = runGates(agreed, file, deterministic);

  for (const f of dropped) {
    rejected.push({
      gate: "G6_SELF_CONSISTENCY",
      reason: "present in pass A, absent in pass B",
      finding: f,
    });
  }

  return {
    file: file.path,
    lineCount: file.lines.length,
    deterministic,
    accepted,
    rejected,
    rawModelCount: passA.length,
  };
}

async function replay(): Promise<FileReview[]> {
  const fixtures = JSON.parse(
    readFileSync(join(root, "fixtures/model-output.sample.json"), "utf8"),
  ) as { note: string; runs: Fixture[] };

  console.log(`replay mode — ${fixtures.note}\n`);
  return fixtures.runs.map((f) => reviewOne(loadSource(f.file), f.passA, f.passB));
}

async function live(url: string): Promise<FileReview[]> {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set; omit the URL to run in replay mode.");
  }
  const { owner, repo } = parseRepoUrl(url);
  console.log(`live mode — ${owner}/${repo}\n`);

  const files = await fetchRepoFiles({ owner, repo, maxFiles: 3 });
  if (!files.length) throw new Error("No Go files found in recent commits.");

  const reviews: FileReview[] = [];
  for (const file of files) {
    console.log(`  reviewing ${file.path} (${file.lines.length} lines)`);
    const [passA, passB] = await reviewFileTwice(file, analyze(file));
    reviews.push(reviewOne(file, passA, passB));
  }
  return reviews;
}

async function main(): Promise<void> {
  const url = process.argv[2];
  const reviews = url ? await live(url) : await replay();

  const stats = computeStats(reviews);
  const report = renderReport(reviews, stats);

  mkdirSync(join(root, "output"), { recursive: true });
  writeFileSync(join(root, "output/report.md"), report);
  writeFileSync(join(root, "output/stats.json"), JSON.stringify(stats, null, 2));

  console.log(report);
  console.log("\nWritten: output/report.md, output/stats.json");
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
