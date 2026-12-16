import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  realpathSync,
  lstatSync,
  readFileSync,
  existsSync,
  openSync,
  closeSync,
  fstatSync,
  constants,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

export const hash = (x) => createHash("sha256").update(x).digest("hex");
export function requireSafe(ok) {
  if (!ok) throw new Error("unavailable");
}
export const paths = [
  "package.json",
  "AGENTS.md",
  "docs/adr.json",
  "src/codec.js",
  "test/codec.test.js",
];
const maxBytes = 32768;
export function git(root, ...args) {
  return execFileSync(
    "/usr/bin/git",
    [
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      root,
      ...args,
    ],
    {
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "C",
        GIT_NO_LAZY_FETCH: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
        GIT_OPTIONAL_LOCKS: "0",
      },
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 262144,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trimEnd();
}
function identity(path) {
  const st = lstatSync(path, { bigint: true });
  requireSafe(
    st.isDirectory() &&
      realpathSync(path) === path &&
      st.uid === BigInt(process.getuid()),
  );
  return [path, st.dev, st.ino, st.birthtimeNs].join("|");
}
export function binding(root) {
  const worktree = identity(root);
  requireSafe(!lstatSync(join(root, ".git")).isSymbolicLink());
  const [top, common, admin] = git(
    root,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
    "--git-dir",
  ).split("\n");
  requireSafe(top === root);
  return {
    repository: hash(identity(common)),
    tree: hash(worktree + identity(admin)),
  };
}
export function head(root) {
  const [oid, branch] = git(
    root,
    "rev-parse",
    "HEAD",
    "--abbrev-ref",
    "HEAD",
  ).split("\n");
  requireSafe(/^[a-f0-9]{40}$/.test(oid) && !!branch);
  return { oid, branch: hash(branch), detached: branch === "HEAD" };
}
export function makeGrant(id, root, ttl = 3600000) {
  requireSafe(["alpha", "beta", "linked"].includes(id));
  const { oid } = head(root);
  return {
    id,
    root,
    ...binding(root),
    owner: process.getuid(),
    epoch: randomUUID(),
    base: oid,
    expires: Date.now() + ttl,
    sources: paths,
    history: "enrolled-to-head",
    classification: "synthetic",
    purpose: "engineering",
    destinations: ["local", "synthetic-codex"],
    edges: id === "alpha" ? ["beta"] : [],
    retention: "fixture lifetime",
    enabled: true,
  };
}
export function verify(g, destination) {
  requireSafe(
    g?.enabled === true &&
      g.expires > Date.now() &&
      g.owner === process.getuid() &&
      g.classification === "synthetic" &&
      g.purpose === "engineering" &&
      JSON.stringify(g.sources) === JSON.stringify(paths) &&
      g.history === "enrolled-to-head" &&
      ["local", "synthetic-codex"].includes(destination) &&
      g.destinations.includes(destination),
  );
  const here = binding(g.root);
  requireSafe(here.repository === g.repository && here.tree === g.tree);
  const h = head(g.root);
  // A replaced history needs explicit reenrollment.
  git(g.root, "merge-base", "--is-ancestor", g.base, h.oid);
  return h;
}
export function working(root, path) {
  requireSafe(paths.includes(path));
  const name = join(root, path);
  for (const prefix of path.split("/").slice(0, -1))
    requireSafe(realpathSync(join(root, prefix)) === join(root, prefix));
  if (!existsSync(name)) return null;
  requireSafe(realpathSync(name) === name);
  const fd = openSync(
    name,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = fstatSync(fd);
    requireSafe(st.isFile() && st.size <= maxBytes && st.nlink === 1);
    return hash(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}
export function snapshot(g) {
  const h = verify(g, "local");
  const files = paths.map((p) => working(g.root, p));
  const index = git(g.root, "ls-files", "--stage", "--", ...paths);
  return { ...h, files, dirty: hash(JSON.stringify([index, files])) };
}
const choice = z.enum(["encode", "serialize"]);
const decision = z.strictObject({
  id: z.enum(["v1", "v2", "v3"]),
  state: z.enum(["accepted", "withdrawn"]),
  symbol: choice,
  reason: z.enum(["wire-compatibility", "bounded-allocation", "stable-order"]),
  previous: z.enum(["v1", "v2"]).nullable(),
});
const manifest = z.strictObject({
  name: z.enum(["alpha", "beta"]),
  version: z.literal("1.0.0"),
  type: z.literal("module"),
  dependencies: z.strictObject({ beta: z.literal("1.0.0").optional() }),
});
function extract(path, body, g) {
  switch (path) {
    case "package.json": {
      const m = manifest.parse(JSON.parse(body));
      requireSafe(m.name === (g.id === "linked" ? "alpha" : g.id));
      return { name: m.name, dependencies: Object.keys(m.dependencies) };
    }
    case "AGENTS.md": {
      const allowed = [
        "Use named exports.",
        "Run the codec regression before handoff.",
        "Preserve object insertion order.",
      ];
      requireSafe(body.trimStart() === body);
      const rules = body.trim().split("\n");
      requireSafe(
        rules.length > 0 && rules.every((rule) => allowed.includes(rule)),
      );
      return { rules };
    }
    case "docs/adr.json": {
      requireSafe(!body.trim().includes("\n"));
      const list = z.array(decision).min(1).max(3).parse(JSON.parse(body));
      const ids = new Set();
      for (const [i, item] of list.entries()) {
        requireSafe(
          !ids.has(item.id) && item.previous === (list[i - 1]?.id ?? null),
        );
        ids.add(item.id);
      }
      requireSafe(
        list.every((x, i) => x.state === "accepted" || i === list.length - 1),
      );
      return { list };
    }
    default: {
      // Never forward code, comments, test output or arbitrary document prose.
      const lines = body.split("\n");
      const pattern = path.startsWith("src/")
        ? /^export function (encode|serialize)\(value\) \{$/
        : /^import \{ (encode|serialize) \} from '\.\.\/src\/codec\.js';$/;
      const hits = lines.flatMap((s, i) => {
        const m = pattern.exec(s);
        return m ? [{ symbol: m[1], line: i + 1 }] : [];
      });
      requireSafe(hits.length === 1);
      return hits[0];
    }
  }
}
export function scan(g, previous) {
  const h = verify(g, "local");
  const files = {};
  let parsed = 0;
  for (const line of git(g.root, "ls-tree", h.oid, "--", ...paths)
    .split("\n")
    .filter(Boolean)) {
    const m = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
    requireSafe(m && paths.includes(m[2]));
    const [, blob, path] = m;
    if (previous?.files[path]?.blob === blob) {
      files[path] = previous.files[path];
      continue;
    }
    const size = Number(git(g.root, "cat-file", "-s", blob));
    requireSafe(size > 0 && size <= maxBytes);
    const raw = execFileSync(
      "/usr/bin/git",
      ["--no-replace-objects", "-C", g.root, "cat-file", "blob", blob],
      {
        maxBuffer: maxBytes + 1,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ALLOW_PROTOCOL: "",
          GIT_NO_LAZY_FETCH: "1",
        },
        timeout: 3000,
      },
    );
    requireSafe(raw.length === size);
    const body = new TextDecoder("utf8", { fatal: true }).decode(raw);
    files[path] = { blob, digest: hash(raw), ...extract(path, body, g) };
    parsed++;
  }
  requireSafe(verify(g, "local").oid === h.oid);
  if (Object.keys(files).length !== paths.length)
    return { files: {}, parsed, revision: h.oid, incomplete: true };
  return { files, parsed, revision: h.oid, created: Date.now() };
}
