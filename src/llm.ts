import type { DeterministicFinding, RawModelFinding, SourceFile } from "./types.js";
import { CATEGORIES, SEVERITIES } from "./types.js";

/**
 * The constrained model pass.
 *
 * Two things matter here and neither is prompt wording.
 *
 * First, the model is asked only for what the deterministic layer cannot decide.
 * Function length is arithmetic. Whether a name misleads is not. Sending both to
 * the model buys nothing and costs consistency.
 *
 * Second, the output shape is fixed and the deterministic findings are supplied
 * as input, so the model does not spend its budget restating them.
 *
 * Nothing returned from here is trusted. It all goes through gates.ts.
 */

const MODEL = "claude-sonnet-4-6";
const MAX_TOKENS = 2000;

function systemPrompt(): string {
  return [
    "You review Go source and return findings as JSON only.",
    "",
    "Report ONLY issues that cannot be determined by counting or pattern matching:",
    "  - names that mislead about what the thing does",
    "  - control flow that is correct but hard to follow",
    "  - error handling that loses context a caller needs",
    "  - a missing abstraction, or one that earns nothing",
    "  - concurrency assumptions that are not stated",
    "  - exported API shape that will be awkward to use or to change",
    "",
    "Do NOT report: line length, function length, nesting depth, parameter count,",
    "formatting, or missing doc comments. Those are handled before you see the file",
    "and are supplied to you as context.",
    "",
    `Valid categories: ${CATEGORIES.join(", ")}`,
    `Valid severities: ${SEVERITIES.join(", ")}`,
    "",
    "Return an object: { \"findings\": [ ... ] }",
    "Each finding:",
    "  line       integer, must exist in the file",
    "  category   one of the valid categories",
    "  severity   one of the valid severities",
    "  identifier the exact Go identifier the finding is about, copied from the source",
    "  message    25-400 chars, what is wrong and why it matters",
    "  suggestion what to do instead",
    "",
    "The identifier must appear verbatim in the source within 3 lines of the line you cite.",
    "If you cannot point at a real identifier, omit the finding.",
    "Return no prose, no markdown fences. JSON only.",
  ].join("\n");
}

function userPrompt(file: SourceFile, deterministic: DeterministicFinding[]): string {
  const numbered = file.lines.map((l, i) => `${String(i + 1).padStart(4)} | ${l}`).join("\n");
  const already = deterministic.length
    ? deterministic.map((d) => `  line ${d.line}: [${d.rule}] ${d.message}`).join("\n")
    : "  (none)";

  return [
    `File: ${file.path} (${file.lines.length} lines)`,
    "",
    "Already reported by deterministic rules, do not repeat:",
    already,
    "",
    "Source:",
    numbered,
  ].join("\n");
}

/** Strip fences a model may add despite instructions, then parse. */
export function parseModelJson(text: string): RawModelFinding[] {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("No JSON object in model response");
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { findings?: unknown };
  if (!Array.isArray(parsed.findings)) throw new Error("Response has no findings array");
  return parsed.findings as RawModelFinding[];
}

export async function reviewFile(
  file: SourceFile,
  deterministic: DeterministicFinding[],
): Promise<RawModelFinding[]> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      temperature: 0,
      system: systemPrompt(),
      messages: [{ role: "user", content: userPrompt(file, deterministic) }],
    }),
  });

  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { content: Array<{ type: string; text?: string }> };
  const text = data.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  return parseModelJson(text);
}

/** Two passes for the self-consistency gate. Temperature 0 both times. */
export async function reviewFileTwice(
  file: SourceFile,
  deterministic: DeterministicFinding[],
): Promise<[RawModelFinding[], RawModelFinding[]]> {
  return [await reviewFile(file, deterministic), await reviewFile(file, deterministic)];
}

/**
 * The comparison baseline: one prompt, free-form output, no gates.
 * This is what most code-review wrappers do. It is here so the difference can be
 * measured rather than asserted.
 */
export function naiveSystemPrompt(): string {
  return "You are a code reviewer. Review this Go file and list the problems you find.";
}
