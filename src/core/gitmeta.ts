// Read just enough git metadata to produce a `git describe --tags --long` style version string
// ("1.0.0-36-g5ef3d72") without executing the git binary: HEAD, refs (loose + packed-refs), and
// loose object files (zlib-inflated, header-parsed). Anything that can't be resolved (packed
// objects, shallow clones, missing files) degrades to the abbreviated HEAD hash or to "": the
// watcher never requires git to run. Ported from rssmart's src/gitmeta.js.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { inflateSync } from "node:zlib";

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

interface GitDirs {
  head: string; // where HEAD lives (per worktree)
  refs: string; // where refs and objects live (the common directory)
}

/**
 * Locates the git directory for a working tree; handles the `.git` file form used by worktrees
 * ("gitdir: <path>") and the commondir indirection of linked worktrees.
 */
function locateGitDir(base: string): GitDirs | null {
  const dotGit = join(base, ".git");
  if (!existsSync(dotGit)) return null;
  if (statSync(dotGit).isDirectory()) return { head: dotGit, refs: dotGit };
  const gitdir = readText(dotGit)?.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!gitdir) return null;
  const resolved = isAbsolute(gitdir) ? gitdir : join(base, gitdir);
  const commondir = readText(join(resolved, "commondir"))?.trim();
  return { head: resolved, refs: commondir ? (isAbsolute(commondir) ? commondir : join(resolved, commondir)) : resolved };
}

/** Parses a loose object file: "<type> <size>\0<zlib payload>". */
function readLooseObject(gitDir: string, hash: string): { type: string; data: Buffer } | null {
  const path = join(gitDir, "objects", hash.slice(0, 2), hash.slice(2));
  if (!existsSync(path)) return null;
  const raw = inflateSync(readFileSync(path));
  const nul = raw.indexOf(0);
  const header = raw.subarray(0, nul).toString(); // e.g. "commit 245"
  return { type: header.slice(0, header.indexOf(" ")), data: raw.subarray(nul + 1) };
}

/**
 * Commit hash → tag name, from loose refs and packed-refs. Annotated tags point at a tag object,
 * not the commit: loose tag objects are read and their `object <hash>` line resolved (packed-refs
 * carries the peeled commit as the following `^<hash>` line directly).
 */
function readTagCommits(gitDir: string): Map<string, string> {
  const out = new Map<string, string>(); // first wins
  const add = (name: string, hash: string | undefined) => {
    if (hash && !out.has(hash)) out.set(hash, name);
  };

  const tagsDir = join(gitDir, "refs", "tags");
  if (existsSync(tagsDir)) {
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, `${prefix}${entry.name}/`);
        else add(prefix + entry.name, readText(full)?.trim());
      }
    };
    walk(tagsDir, "");
  }

  const packed = readText(join(gitDir, "packed-refs"));
  if (packed) {
    let lastName: string | null = null;
    for (const line of packed.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("^")) { // the peeled commit of the previous annotated tag
        if (lastName) add(lastName, trimmed.slice(1).trim());
        lastName = null;
        continue;
      }
      const sp = trimmed.indexOf(" ");
      lastName = null;
      if (sp < 0) continue;
      const name = trimmed.slice(sp + 1);
      if (name.startsWith("refs/tags/")) {
        lastName = name.slice("refs/tags/".length);
        add(lastName, trimmed.slice(0, sp)); // a lightweight tag points straight at the commit
      }
    }
  }

  // Annotated tag refs name a tag object whose body ("object <commit>\ntype commit\n...") names the commit.
  for (const [hash, name] of [...out]) {
    const obj = readLooseObject(gitDir, hash);
    if (obj?.type === "tag") add(name, obj.data.toString().match(/^object ([0-9a-f]{40})$/m)?.[1]);
  }
  return out;
}

function headHash(gitDir: string): string | null {
  const head = readText(join(gitDir, "HEAD"))?.trim();
  if (!head) return null;
  if (!head.startsWith("ref: ")) return head; // detached HEAD
  return readText(join(gitDir, head.slice(5)))?.trim() ?? null;
}

const parentsOf = (commit: Buffer) => [...commit.toString().matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1]!);

/**
 * The `git describe --tags --long --abbrev=7 --always` equivalent: "<nearest tag>-<commits since
 * it>-g<abbreviated HEAD hash>", or the abbreviated HEAD hash alone when no tag is reachable, or ""
 * when anything can't be resolved from disk.
 */
export function describeFromDisk(base: string): string {
  try {
    const located = locateGitDir(base);
    if (!located) return "";
    const gitDir = located.refs;
    const tagCommits = readTagCommits(gitDir);
    const head = headHash(located.head);
    if (!head) return "";

    // Breadth-first from HEAD: the first tagged commit met sits at the minimum distance, matching
    // git's choice on linear history.
    let frontier = [head];
    const seen = new Set<string>();
    for (let depth = 0; frontier.length; depth++) {
      const tagged = frontier.find((h) => tagCommits.has(h));
      if (tagged != null) return `${tagCommits.get(tagged)}-${depth}-g${head.slice(0, 7)}`;
      const next: string[] = [];
      for (const h of frontier) {
        if (seen.has(h)) continue;
        seen.add(h);
        const obj = readLooseObject(gitDir, h);
        if (!obj || obj.type !== "commit") continue;
        for (const parent of parentsOf(obj.data)) if (!seen.has(parent)) next.push(parent);
      }
      frontier = next;
    }
    return head.slice(0, 7); // no tag reachable: git's --always fallback
  } catch {
    return "";
  }
}
