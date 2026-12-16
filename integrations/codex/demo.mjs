import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  appendFileSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { lab, proof, task, disposableBackend } from "./lab.mjs";
import { hash } from "./source.mjs";
import { pathToFileURL } from "node:url";

export async function populate(l) {
  const metrics = {};
  async function timed(name, fn) {
    const start = performance.now();
    const result = await fn();
    metrics[name] =
      (metrics[name] || 0) +
      Math.round((performance.now() - start) * 100) / 100;
    return result;
  }
  const a = l.open();
  const { revision } = await timed("cold_index_ms", () => a.refresh());
  assert.equal(
    (await timed("incremental_refresh_ms", () => a.refresh())).parsed,
    0,
  );
  const current = await a.read();
  const approveProof = (x) => {
    x.proof = proof(x);
    l.grants[0].proofs.push(x.proof);
    l.sync();
  };
  const check = task(a.snapshot());
  check.completed = ["baseline-test"];
  execFileSync(process.execPath, ["--test", "test/codec.test.js"], {
    cwd: l.f.alpha,
    stdio: "pipe",
    env: { PATH: "/usr/bin:/bin" },
  });
  approveProof(check);
  await timed("checkpoint_write_ms", () =>
    a.checkpoint("codec-task", check, current.sequence),
  );
  const src = current.facts.find((x) => x.relation === "implements").source;
  const repair = {
    kind: "repair",
    symptom: "missing-fields",
    cause: "undefined-value",
    fix: "encode-null",
    environment: "node",
    counterexample: "invalid-json",
    source: {
      ...src,
      kind: "regression",
      locator: "regression",
      digest: hash("reproduced:undefined;verified:null"),
    },
    applies: src.digest,
  };
  const sample = readFileSync(join(l.f.alpha, "src/codec.js"), "utf8");
  const checkRepair = (text) =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        text + '\nif(encode(undefined)!=="null")process.exit(1)',
      ],
      { stdio: "pipe", env: { PATH: "/usr/bin:/bin" } },
    );
  assert.throws(() => checkRepair(sample));
  checkRepair(
    sample.replace("JSON.stringify(value)", "JSON.stringify(value ?? null)"),
  );
  approveProof(repair);
  const convention = {
    kind: "convention",
    symptom: "output-order",
    cause: "review",
    fix: "sorted-keys",
    environment: "node",
    counterexample: "invalid-json",
    source: {
      ...src,
      kind: "correction",
      locator: "instructions",
      digest: hash("explicit fixture correction"),
    },
    applies: src.digest,
  };
  for (const [id, lesson] of [
    ["repair", repair],
    ["previous-order", convention],
    [
      "new-order",
      {
        ...convention,
        supersedes: "previous-order",
        fix: "preserve-insertion",
      },
    ],
  ]) {
    await timed("proposal_write_ms", async () =>
      a.save({
        id,
        action: "propose",
        lesson,
        expected: (await a.read()).sequence,
      }),
    );
    await timed("owner_review_ms", async () => {
      const pending = await a.read();
      const version = pending.lessons.find((x) => x.id === id).version;
      return a.save({
        action: "approve",
        id,
        version,
        expected: pending.sequence,
      });
    });
  }
  const remote = l.open("alpha", { destination: "synthetic-codex" });
  const get = async (key, extra) => {
    const output = await timed(key + "_read_ms", () => remote.preview(extra));
    return output.packet;
  };
  const args = { topic: "resume", task: "codec-task" };
  const repository = await get("repository", {});
  const continuity = await get("continuity", args);
  const repairOpts = {
    ...args,
    includeLessons: true,
    symptom: "missing-fields",
    cause: "undefined-value",
    environment: "node",
    budget: 1200,
  };
  const correctionOpts = {
    ...repairOpts,
    symptom: "output-order",
    cause: "review",
  };
  const full = await get("full", {
    ...repairOpts,
    second: { symptom: "output-order", cause: "review" },
  });
  const repairPacket = await get("repair", repairOpts);
  const correction = await get("correction", correctionOpts);
  assert.ok(repository && continuity && full && repairPacket && correction);
  assert.match(full, /encode-null/);
  assert.match(full, /preserve-insertion/);
  const state = await a.read();
  metrics.logical_bytes = Buffer.byteLength(JSON.stringify(state));
  return {
    root: l.f.alpha,
    revision,
    repository,
    continuity,
    full,
    repair: repairPacket,
    correction,
    metrics,
  };
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const folder = process.argv[2];
  mkdirSync(folder, { mode: 0o700 });
  const l = await lab(folder, disposableBackend());
  try {
    const generated = await populate(l);
    const file = join(l.f.alpha, "src/codec.js"),
      before = readFileSync(file);
    appendFileSync(file, "// intervening edit\n");
    const stale = await l
      .open()
      .preview({ topic: "resume", task: "codec-task" });
    assert.equal(stale.outcome, "drift");
    assert.equal(stale.packet, null);
    generated.drift =
      "Checkpoint invalidated. Verify changed worktree before resuming.";
    writeFileSync(file, before);
    console.log(JSON.stringify(generated));
  } finally {
    l.close();
  }
}
