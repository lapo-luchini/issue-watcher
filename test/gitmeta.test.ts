import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { describeFromDisk } from "../src/core/gitmeta.ts";

// Independent of the checkout's refs, object packing, tags and installed git binary.
const write = (path: string, value: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
};
const objectPath = (gitDir: string, hash: string) => join(gitDir, "objects", hash.slice(0, 2), hash.slice(2));
function looseObject(gitDir: string, type: string, body: string): string {
  const content = Buffer.from(body);
  const object = Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content]);
  const hash = createHash("sha1").update(object).digest("hex");
  write(objectPath(gitDir, hash), deflateSync(object));
  return hash;
}

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "watcher-gitmeta-"));
  bases.push(base);
  const gitDir = join(base, ".git");
  const tree = looseObject(gitDir, "tree", "");
  const who = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const root = looseObject(gitDir, "commit", `tree ${tree}\nauthor ${who}\ncommitter ${who}\n\nRoot\n`);
  const head = looseObject(gitDir, "commit", `tree ${tree}\nparent ${root}\nauthor ${who}\ncommitter ${who}\n\nSecond\n`);
  write(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  write(join(gitDir, "refs/heads/main"), head + "\n");
  return { base, gitDir, root, head };
}

test("a linear loose history with a lightweight tag", () => {
  const { base, gitDir, root, head } = fixture();
  write(join(gitDir, "refs/tags/v1.0.0"), root + "\n");
  expect(describeFromDisk(base)).toBe(`v1.0.0-1-g${head.slice(0, 7)}`);
});

test("loose annotated tags and packed tag refs with peeled commits", () => {
  const { base, gitDir, root, head } = fixture();
  const tag = looseObject(gitDir, "tag", `object ${root}\ntype commit\ntag v1.0.0\ntagger Fixture <fixture@example.invalid> 1700000000 +0000\n\nRelease\n`);
  const tagPath = join(gitDir, "refs/tags/v1.0.0");
  write(tagPath, tag + "\n");
  expect(describeFromDisk(base)).toBe(`v1.0.0-1-g${head.slice(0, 7)}`);
  rmSync(tagPath);
  rmSync(objectPath(gitDir, tag));
  write(join(gitDir, "packed-refs"), `# pack-refs with: peeled fully-peeled\n${tag} refs/tags/v1.0.0\n^${root}\n`);
  expect(describeFromDisk(base)).toBe(`v1.0.0-1-g${head.slice(0, 7)}`);
});

test("an unavailable loose object (packed history) falls back to the abbreviated HEAD", () => {
  const { base, gitDir, root, head } = fixture();
  write(join(gitDir, "refs/tags/v1.0.0"), root + "\n");
  rmSync(objectPath(gitDir, head));
  expect(describeFromDisk(base)).toBe(head.slice(0, 7));
});

test("a tag-free history falls back to the abbreviated HEAD", () => {
  const { base, head } = fixture();
  expect(describeFromDisk(base)).toBe(head.slice(0, 7));
});

test("a detached linked worktree resolves the common object and tag directory", () => {
  const { base, gitDir, root, head } = fixture();
  write(join(gitDir, "refs/tags/v1.0.0"), root + "\n");
  const linked = join(base, "linked");
  const worktreeGit = join(gitDir, "worktrees/linked");
  write(join(linked, ".git"), "gitdir: ../.git/worktrees/linked\n");
  write(join(worktreeGit, "HEAD"), head + "\n");
  write(join(worktreeGit, "commondir"), "../..\n");
  expect(describeFromDisk(linked)).toBe(`v1.0.0-1-g${head.slice(0, 7)}`);
});

test("missing refs, corrupt objects and missing git directories give an empty string", () => {
  const { base, gitDir, head } = fixture();
  write(objectPath(gitDir, head), "not a zlib object");
  expect(describeFromDisk(base)).toBe("");
  rmSync(join(gitDir, "refs/heads/main"));
  expect(describeFromDisk(base)).toBe("");
  const noGit = join(base, "no-git");
  mkdirSync(noGit);
  expect(describeFromDisk(noGit)).toBe("");
});
