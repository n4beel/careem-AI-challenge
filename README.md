# go-review-gate

An AI code reviewer for Go that validates the model's output against the file before a human sees it.

```bash
npm install
npm start                                        # replay committed fixtures, no API key
npm start -- https://github.com/gorilla/mux      # live: fetch, review, gate
```

The replay run needs no key and no network. It reviews two real files from
[gorilla/mux](https://github.com/gorilla/mux) and writes `output/report.md`.

---

## The problem

Ask a language model to review a file and it returns something that reads like a review.
It is fluent, it is specific, it cites line numbers, and some fraction of it describes code
that is not in the file.

The failure mode is not that the model is wrong sometimes. It is that **wrong output is
indistinguishable from right output by reading it.** A comment about a race on a mutex is
equally convincing whether or not the file has a mutex. A reviewer cannot tell without going
back to the source and checking, and if they have to do that, the tool has cost them time
instead of saving it.

So the interesting question is not how to prompt the model better. It is what to do with
output you have decided not to trust.

## The approach

Three layers. The model is only in the middle one, and nothing it says reaches a human unchecked.

**1. Deterministic first.** Anything decidable by counting is counted, never asked.
Function length, nesting depth, branch count, parameter count, discarded errors, `panic` in
library code, exported functions missing the doc comment Go convention requires. A model asked
whether a function is too long will answer differently on different runs; `end - start` will not.
These findings are also fed *into* the prompt so the model does not spend its budget restating them.

**2. Constrained model pass.** The model is asked only for what the first layer cannot decide:
names that mislead, control flow that is correct but hard to follow, error handling that drops
context, missing abstractions, unstated concurrency assumptions, awkward exported API shape.
Output is forced to a fixed JSON schema with a closed category enum. Temperature 0.

**3. Gates.** Every finding is checked against the file it claims to describe. Failures are
dropped, not displayed.

| Gate | Check |
| --- | --- |
| G1 Schema | Types, field presence, severity in enum |
| G2 Line range | The cited line exists in the file |
| G3 Category | Category is in the closed taxonomy |
| G4 Duplicate | Not already reported by a deterministic rule |
| **G5 Identifier anchor** | **The named identifier appears within 3 lines of the cited line** |
| G6 Self-consistency | Present in both of two temperature-0 passes |
| G7 Budget | Capped per file, most severe kept |

**G5 is the one that matters.** Every finding must name an identifier, and that identifier must
actually be in the source near the line it cites. It is a cheap string check and it is the only
gate that tests whether the model was looking at *this file* rather than at the shape of Go code
in general. It is what catches the confident, well-argued comment about something that is not there.

## What the committed run shows

Two real files from gorilla/mux, 506 lines:

```
7  deterministic findings
14 raw model findings
5  survived the gates            (36%)

dropped:  identifier anchor  3
          duplicate          2
          line range         1
          category           1
          schema             1
          self-consistency   1
```

The three anchor failures are the ones worth looking at in `output/report.md`. One of them reads:

> *r.middlewares is appended without holding `mu`, so a Use call concurrent with request handling
> races on the slice header and can drop a middleware.*

That is a well-formed, plausible, useful-sounding concurrency review comment. `mu` does not exist
in `middleware.go`. Nothing in the sentence tells you that. The gate does, in one string match.

Meanwhile the findings that survive are real. The error from `getAllMethodsForRoute` genuinely is
swallowed: when it is non-nil the CORS header is silently not set. `useInterface`'s doc comment
genuinely does describe a different parameter type than the signature takes.

**Fewer, verified comments beat more, unverifiable ones.** A 36% survival rate is the tool working,
not the tool failing.

## Layout

```
src/deterministic.ts   rule-based analysis, no model involved
src/llm.ts             constrained prompt + schema, and the naive baseline for comparison
src/gates.ts           the validation layer
src/fetch.ts           GitHub acquisition: Go files from recent commits, capped
src/report.ts          markdown + stats
fixtures/              gorilla-mux sources and the replay model output
```

## Honest notes

`fixtures/model-output.sample.json` is hand-authored rather than captured from a live run, and the
tool says so when it replays it. It exists so the gate layer is demonstrable without an API key, and
so every gate has a worked example instead of whichever subset one particular call happened to trip.
The failure shapes in it are real ones. Set `ANTHROPIC_API_KEY` and pass a repo URL to run it for real.

The deterministic layer is regex and brace-balance over source text, not a parser. It is right on
ordinary Go and will mis-handle pathological formatting. Two false positives found while building it
against real code, both fixed and both commented in `deterministic.ts`: multi-line doc comments were
being read from the wrong line, and `return ""` was being counted as a naked return because string
literals were stripped before the check. That is the argument for the deterministic layer in
miniature. The bugs were findable and fixable because the rules are inspectable. The equivalent
mistake inside a model is neither.

## Where this goes next

- **Parse instead of match.** `go/ast` via a subprocess, or tree-sitter, replaces the regex layer
  and makes G5 exact rather than proximity-based: resolve the identifier in scope at that line.
- **Diff-scoped review.** Review the patch, not the file, with surrounding context. Closer to what
  a reviewer does and much cheaper per PR.
- **Gate telemetry as a model eval.** Survival rate per gate, tracked over time, is a live quality
  signal for the prompt and the model. A drop in anchor-gate survival means the model has started
  hallucinating more, and you find out from the dashboard rather than from a reviewer's complaint.
- **Confidence from agreement.** G6 currently drops disagreements. Running N passes and reporting
  agreement as a confidence score is more useful than a binary.
- **CI integration.** Non-zero exit on any surviving `major`, findings posted as PR review comments.
# careem-AI-challenge
