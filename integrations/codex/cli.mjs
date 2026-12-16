#!/usr/bin/env node
// The caller chooses whether to request a handoff. No automatic hook installation.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { HiveMem } from "../../sdks/typescript/dist/index.js";
import { adapter } from "./adapter.mjs";

async function run() {
  const env = process.env;
  if (!["assist", "observe"].includes(env.ENGINEERING_MODE)) return;
  const {
    positionals: [command],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      task: { type: "string" },
      topic: { type: "string" },
      target: { type: "string" },
      budget: { type: "string" },
      context: { type: "boolean" },
    },
  });
  const url = new URL(env.HIVEMEM_API_URL);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw Error();
  if (!env.HIVEMEM_TOKEN || !env.HIVEMEM_WORKSPACE_ID) throw Error();
  const client = new HiveMem({
    baseUrl: url.origin,
    workspaceId: env.HIVEMEM_WORKSPACE_ID,
    token: env.HIVEMEM_TOKEN,
    maxRetries: 0,
    timeoutMs: 3000,
    fetchImpl: (target, init) => fetch(target, { ...init, redirect: "error" }),
  });
  const api = adapter({
    register: env.ENGINEERING_REGISTER,
    project: env.ENGINEERING_PROJECT,
    root: process.cwd(),
    mode: env.ENGINEERING_MODE,
    client,
    destination: values.context ? "synthetic-codex" : "local",
  });
  if (command === "refresh") return api.refresh();
  if (command === "inspect")
    return api.read("inspect", values.task ? { task: values.task } : {});
  if (command === "preview" || command === "resume") {
    const output = await api.preview({
      topic: command === "resume" ? "resume" : values.topic,
      task: values.task,
      target: values.target,
      budget: Number(values.budget ?? 600),
      includeLessons: !!env.ENGINEERING_SYMPTOM,
      symptom: env.ENGINEERING_SYMPTOM,
      cause: env.ENGINEERING_CAUSE,
      environment: env.ENGINEERING_ENVIRONMENT,
    });
    return values.context ? output?.packet : output;
  }
  if (
    ![
      "checkpoint",
      "pause",
      "complete",
      "forget",
      "propose",
      "amend",
      "approve",
      "reject",
      "withdraw",
      "expire",
      "erase",
    ].includes(command) ||
    values.context
  )
    throw Error();
  const data = JSON.parse(readFileSync(0, "utf8"));
  const id = values.task ?? data.id;
  if (command === "checkpoint")
    return api.checkpoint(id, data.task, data.expected, data.operation);
  return api.save({ ...data, id, action: command });
}
try {
  const value = await run();
  if (value != null)
    console.log(typeof value === "string" ? value : JSON.stringify(value));
} catch {
  console.error(
    "Engineering memory unavailable. Check the grant, revision and worktree.",
  );
  process.exitCode = 1;
}
