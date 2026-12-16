import { cpSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { git, makeGrant } from "./source.mjs";
export const adr = {
  id: "v1",
  state: "accepted",
  symbol: "encode",
  reason: "stable-order",
  previous: null,
};
export function write(root, path, body) {
  writeFileSync(
    join(root, path),
    typeof body === "string" ? body : JSON.stringify(body) + "\n",
  );
}
export function commit(root) {
  git(root, "add", "--all");
  git(
    root,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
}
export function repository(root, name = "alpha") {
  mkdirSync(root, { mode: 0o700 });
  git(root, "init", "-q", "-b", "main");
  for (const dir of ["docs", "src", "test"]) mkdirSync(join(root, dir));
  write(root, "package.json", {
    name,
    type: "module",
    version: "1.0.0",
    dependencies: name === "alpha" ? { beta: "1.0.0" } : {},
  });
  write(
    root,
    "AGENTS.md",
    "Use named exports.\nRun the codec regression before handoff.\n",
  );
  write(root, "docs/adr.json", [adr]);
  write(
    root,
    "src/codec.js",
    "export function encode(value) {\n  return JSON.stringify(value);\n}\n",
  );
  write(
    root,
    "test/codec.test.js",
    "import { encode } from '../src/codec.js';\nimport assert from 'node:assert/strict';\nassert.equal(encode({a:1}), '{\"a\":1}');\n",
  );
  commit(root);
}
export function fixture(folder) {
  const [alpha, beta, fork, linked, home, store, clone] = [
    "alpha",
    "beta",
    "fork",
    "linked",
    "codex",
    "store",
    "clone",
  ].map((p) => join(folder, p));
  repository(alpha);
  repository(beta, "beta");
  cpSync(alpha, fork, { recursive: true });
  cpSync(alpha, clone, { recursive: true });
  write(fork, "AGENTS.md", "Use named exports.\n");
  commit(fork);
  git(alpha, "worktree", "add", "-q", "-b", "second", linked);
  for (const dir of [home, store]) mkdirSync(dir, { mode: 0o700 });
  const grants = {
    alpha: makeGrant("alpha", alpha),
    beta: makeGrant("beta", beta),
    linked: makeGrant("linked", linked),
  };
  const save = () => {
    write(folder, "register.json", grants);
    chmodSync(join(folder, "register.json"), 0o600);
  };
  save();
  return {
    alpha,
    beta,
    fork,
    clone,
    linked,
    home,
    store,
    grants,
    save,
    folder,
  };
}
