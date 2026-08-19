import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceFile } from "./types.js";

/**
 * Repo acquisition.
 *
 * Reviewing an entire repository is not review, it is grep. A human reviewer
 * looks at what changed, so this selects the Go files touched by the most recent
 * commits and caps the count. Everything else in the tree is ignored.
 *
 * Unauthenticated GitHub API calls are rate limited to 60/hour. Set GITHUB_TOKEN
 * to raise it. The demo path in index.ts does not call this at all, so the
 * pipeline is reproducible offline.
 */

const API = "https://api.github.com";

export interface FetchOptions {
  owner: string;
  repo: string;
  maxFiles?: number;
  commitDepth?: number;
  cacheDir?: string;
}

export function parseRepoUrl(url: string): { owner: string; repo: string } {
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) throw new Error(`Not a GitHub repo URL: ${url}`);
  return { owner: m[1], repo: m[2] };
}

function headers(): Record<string, string> {
  const h: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "go-review-gate",
  };
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return h;
}

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: headers() });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status} on ${path}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

/** Go files changed in the last N commits, most recently touched first. */
export async function selectChangedGoFiles(opts: FetchOptions): Promise<string[]> {
  const { owner, repo, commitDepth = 10, maxFiles = 3 } = opts;
  const commits = await api<Array<{ sha: string }>>(
    `/repos/${owner}/${repo}/commits?per_page=${commitDepth}`,
  );

  const seen = new Set<string>();
  for (const { sha } of commits) {
    const detail = await api<{ files?: Array<{ filename: string; status: string }> }>(
      `/repos/${owner}/${repo}/commits/${sha}`,
    );
    for (const f of detail.files ?? []) {
      if (f.status === "removed") continue;
      if (!f.filename.endsWith(".go")) continue;
      if (f.filename.endsWith("_test.go")) continue;
      seen.add(f.filename);
      if (seen.size >= maxFiles) return [...seen];
    }
  }
  return [...seen];
}

export async function fetchFile(
  opts: FetchOptions,
  path: string,
  ref = "HEAD",
): Promise<SourceFile> {
  const url = `https://raw.githubusercontent.com/${opts.owner}/${opts.repo}/${ref}/${path}`;
  const res = await fetch(url, { headers: { "User-Agent": "go-review-gate" } });
  if (!res.ok) throw new Error(`Could not fetch ${url}: ${res.status}`);
  const text = await res.text();

  if (opts.cacheDir) {
    const dest = join(opts.cacheDir, path);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, text);
  }
  return { path, lines: text.split("\n") };
}

export async function fetchRepoFiles(opts: FetchOptions): Promise<SourceFile[]> {
  const paths = await selectChangedGoFiles(opts);
  const out: SourceFile[] = [];
  for (const p of paths) out.push(await fetchFile(opts, p));
  return out;
}
