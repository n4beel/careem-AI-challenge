import type { DeterministicFinding, SourceFile } from "./types.js";

/**
 * Everything in this file is computable from the source text alone.
 *
 * None of it is sent to a model to "check". A model asked whether a function is
 * too long will sometimes say yes and sometimes say no for the same function;
 * counting lines gives the same answer every time. Anything that can be decided
 * by counting belongs here, not in the prompt.
 *
 * These findings are also fed *into* the prompt, so the model does not spend its
 * output budget restating them.
 */

const MAX_FUNC_LINES = 45;
const MAX_NESTING = 4;
const MAX_BRANCHES = 12;
const MAX_PARAMS = 5;

interface FuncSpan {
  name: string;
  start: number;
  end: number;
  params: string;
  exported: boolean;
}

/** Locate top-level func declarations by brace balance. Good enough for review triage. */
export function findFunctions(lines: string[]): FuncSpan[] {
  const out: FuncSpan[] = [];
  const decl = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(([^)]*)\)/;

  for (let i = 0; i < lines.length; i++) {
    const m = decl.exec(lines[i]);
    if (!m) continue;

    let depth = 0;
    let started = false;
    let end = i;
    for (let j = i; j < lines.length; j++) {
      const code = stripStringsAndComments(lines[j]);
      for (const ch of code) {
        if (ch === "{") {
          depth++;
          started = true;
        } else if (ch === "}") depth--;
      }
      if (started && depth <= 0) {
        end = j;
        break;
      }
    }
    out.push({
      name: m[1],
      start: i + 1,
      end: end + 1,
      params: m[2],
      exported: /^[A-Z]/.test(m[1]),
    });
    i = end;
  }
  return out;
}

/** Crude but deterministic: drop string literals and line comments before counting braces. */
function stripStringsAndComments(line: string): string {
  return line
    .replace(/`[^`]*`/g, "")
    .replace(/"(?:[^"\\]|\\.)*"/g, "")
    .replace(/'(?:[^'\\]|\\.)*'/g, "")
    .replace(/\/\/.*$/, "");
}

function countParams(params: string): number {
  const trimmed = params.trim();
  if (!trimmed) return 0;
  return trimmed.split(",").length;
}

function maxNesting(lines: string[], start: number, end: number): number {
  let depth = 0;
  let max = 0;
  for (let i = start - 1; i < end; i++) {
    const code = stripStringsAndComments(lines[i]);
    for (const ch of code) {
      if (ch === "{") {
        depth++;
        max = Math.max(max, depth);
      } else if (ch === "}") depth--;
    }
  }
  return max;
}

function countBranches(lines: string[], start: number, end: number): number {
  let n = 0;
  for (let i = start - 1; i < end; i++) {
    const code = stripStringsAndComments(lines[i]);
    n += (code.match(/\b(if|for|case|select)\b/g) || []).length;
    n += (code.match(/&&|\|\|/g) || []).length;
  }
  return n;
}

export function analyze(file: SourceFile): DeterministicFinding[] {
  const { path, lines } = file;
  const findings: DeterministicFinding[] = [];
  const add = (
    rule: string,
    line: number,
    category: DeterministicFinding["category"],
    severity: DeterministicFinding["severity"],
    message: string,
  ) => findings.push({ rule, file: path, line, category, severity, message });

  for (const fn of findFunctions(lines)) {
    const len = fn.end - fn.start + 1;
    if (len > MAX_FUNC_LINES) {
      add("LONG_FUNC", fn.start, "abstraction", "minor",
        `Function ${fn.name} spans ${len} lines (threshold ${MAX_FUNC_LINES}).`);
    }
    const nest = maxNesting(lines, fn.start, fn.end);
    if (nest > MAX_NESTING) {
      add("DEEP_NESTING", fn.start, "control_flow", "minor",
        `Function ${fn.name} reaches nesting depth ${nest} (threshold ${MAX_NESTING}).`);
    }
    const branches = countBranches(lines, fn.start, fn.end);
    if (branches > MAX_BRANCHES) {
      add("HIGH_BRANCHING", fn.start, "control_flow", "minor",
        `Function ${fn.name} has ${branches} branch points (threshold ${MAX_BRANCHES}).`);
    }
    const params = countParams(fn.params);
    if (params > MAX_PARAMS) {
      add("MANY_PARAMS", fn.start, "api_design", "minor",
        `Function ${fn.name} takes ${params} parameters (threshold ${MAX_PARAMS}).`);
    }
    // Go convention: a doc comment on an exported identifier starts with its name.
    // The comment may span several lines, so walk back to the first of them
    // before checking. Testing only the line directly above reports every
    // multi-line doc comment as a violation.
    if (fn.exported) {
      let i = fn.start - 2;
      if (i < 0 || !lines[i].trim().startsWith("//")) {
        add("MISSING_DOC_COMMENT", fn.start, "documentation", "info",
          `Exported function ${fn.name} has no doc comment.`);
      } else {
        while (i > 0 && lines[i - 1].trim().startsWith("//")) i--;
        const first = lines[i].trim();
        if (!first.startsWith(`// ${fn.name}`)) {
          add("DOC_COMMENT_CONVENTION", fn.start, "documentation", "info",
            `Doc comment for ${fn.name} does not begin with the identifier name.`);
        }
      }
    }
  }

  lines.forEach((raw, idx) => {
    const line = idx + 1;
    const code = stripStringsAndComments(raw);
    // Strings must survive for this one. Stripping "" out of `return ""` leaves
    // `return`, which reads as a naked return and is not one.
    const withStrings = raw.replace(/\/\/.*$/, "");

    if (/(^|[^\w])_\s*(:?=)\s*[^=]/.test(code) && /\berr\b/.test(code)) {
      add("IGNORED_ERROR", line, "error_handling", "major",
        "Error value assigned to _ and discarded.");
    }
    if (/^\s*return\s*$/.test(withStrings)) {
      add("NAKED_RETURN", line, "control_flow", "info",
        "Naked return; named result values make the returned value non-obvious at the call site.");
    }
    if (/\bpanic\(/.test(code)) {
      add("PANIC_IN_LIB", line, "error_handling", "major",
        "panic in library code; prefer returning an error to the caller.");
    }
    if (/\b(TODO|FIXME|XXX|HACK)\b/.test(raw)) {
      add("TODO_MARKER", line, "documentation", "info",
        "Unresolved TODO/FIXME marker.");
    }
  });

  return findings.sort((a, b) => a.line - b.line);
}
