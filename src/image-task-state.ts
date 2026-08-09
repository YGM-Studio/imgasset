import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CliError } from "./errors.js";
import { hasReferenceInputs, imageGenerationPayload } from "./image-request.js";
import type { Runtime } from "./io.js";
import type { PromptJob, ResolvedGenerationOptions } from "./types.js";

export interface AsyncImageTaskCheckpoint {
  out: string;
  taskId: string;
  requestHash: string;
  createdAt: number;
  expiresAt: number;
  status: "processing" | "failed";
  httpStatus?: number;
  error?: string;
  finishedAt?: number;
}

interface AsyncImageTaskState {
  version: 2;
  tasks: AsyncImageTaskCheckpoint[];
}

export function imageTaskCheckpointPath(rawDir: string): string {
  return resolve(dirname(rawDir), ".imgasset-tasks.json");
}

export async function asyncImageRequestHash(
  job: PromptJob,
  options: ResolvedGenerationOptions,
  runtime: Runtime
): Promise<string> {
  const references = [];
  for (const path of job.images || []) {
    references.push({ path, sha256: sha256(await readFile(resolve(runtime.cwd, path))) });
  }
  const mask = job.mask
    ? { path: job.mask, sha256: sha256(await readFile(resolve(runtime.cwd, job.mask))) }
    : undefined;
  const value = {
    kind: hasReferenceInputs(job) ? "edit" : "generation",
    profile: options.profileName,
    baseURL: options.baseURL.replace(/\/+$/, ""),
    rawDir: resolve(options.rawDir),
    payload: imageGenerationPayload(job, options),
    references,
    mask
  };
  return `sha256:${sha256(Buffer.from(JSON.stringify(value)))}`;
}

export async function assertImageTaskStateWritable(path: string): Promise<void> {
  const state = await readState(path);
  await mkdir(dirname(path), { recursive: true });
  const temporary = temporaryPath(path);
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function findActiveImageTask(
  path: string,
  out: string,
  requestHash: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<AsyncImageTaskCheckpoint | null> {
  const state = await readState(path);
  const task = state.tasks.find((item) => item.out === out);
  if (!task || task.status !== "processing" || task.requestHash !== requestHash || task.expiresAt <= nowSeconds) {
    return null;
  }
  return task;
}

export async function readImageTaskCheckpoints(path: string): Promise<AsyncImageTaskCheckpoint[]> {
  return (await readState(path)).tasks;
}

export async function saveImageTask(path: string, task: AsyncImageTaskCheckpoint): Promise<void> {
  const state = await readState(path);
  const tasks = state.tasks.filter((item) => item.out !== task.out);
  tasks.push(task);
  tasks.sort((left, right) => left.out.localeCompare(right.out));
  await writeState(path, { version: 2, tasks });
}

export async function markImageTaskFailed(
  path: string,
  out: string,
  taskId: string,
  failure: { httpStatus?: number; error: string; finishedAt?: number }
): Promise<void> {
  const state = await readState(path);
  let found = false;
  const tasks = state.tasks.map((task) => {
    if (task.out !== out || task.taskId !== taskId) {
      return task;
    }
    found = true;
    return {
      ...task,
      status: "failed" as const,
      httpStatus: failure.httpStatus,
      error: failure.error,
      finishedAt: failure.finishedAt ?? Math.floor(Date.now() / 1000)
    };
  });
  if (!found) {
    throw new CliError(`Async image task checkpoint ${taskId} for ${out} was not found.`);
  }
  await writeState(path, { version: 2, tasks });
}

export async function removeImageTask(path: string, out: string, taskId: string): Promise<void> {
  const state = await readState(path);
  const tasks = state.tasks.filter((item) => item.out !== out || item.taskId !== taskId);
  if (tasks.length === state.tasks.length) {
    return;
  }
  if (tasks.length === 0) {
    await rm(path, { force: true });
    return;
  }
  await writeState(path, { version: 2, tasks });
}

export async function removeImageTasksForOutput(path: string, out: string): Promise<void> {
  const state = await readState(path);
  const tasks = state.tasks.filter((item) => item.out !== out);
  if (tasks.length === state.tasks.length) {
    return;
  }
  if (tasks.length === 0) {
    await rm(path, { force: true });
    return;
  }
  await writeState(path, { version: 2, tasks });
}

async function readState(path: string): Promise<AsyncImageTaskState> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return { version: 2, tasks: [] };
    }
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CliError(`Invalid async image task checkpoint at ${path}.`);
  }
  const state = parseState(value);
  if (!state) {
    throw new CliError(`Invalid async image task checkpoint at ${path}.`);
  }
  return state;
}

async function writeState(path: string, state: AsyncImageTaskState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = temporaryPath(path);
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function temporaryPath(path: string): string {
  return `${path}.${process.pid}.${randomUUID()}.tmp`;
}

function parseState(value: unknown): AsyncImageTaskState | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const state = value as { version?: unknown; tasks?: unknown };
  if (!Array.isArray(state.tasks)) {
    return null;
  }
  if (state.version === 1 && state.tasks.every(isLegacyTask)) {
    return {
      version: 2,
      tasks: state.tasks.map((task) => ({ ...task, status: "processing" }))
    };
  }
  if (state.version === 2 && state.tasks.every(isTask)) {
    return state as AsyncImageTaskState;
  }
  return null;
}

function isTask(value: unknown): value is AsyncImageTaskCheckpoint {
  if (!isLegacyTask(value)) {
    return false;
  }
  const task = value as Record<string, unknown>;
  if (task.status === "processing") {
    return true;
  }
  return (
    task.status === "failed" &&
    typeof task.error === "string" &&
    task.error.length > 0 &&
    typeof task.finishedAt === "number" &&
    Number.isFinite(task.finishedAt) &&
    (task.httpStatus === undefined || (typeof task.httpStatus === "number" && Number.isFinite(task.httpStatus)))
  );
}

function isLegacyTask(value: unknown): value is Omit<AsyncImageTaskCheckpoint, "status"> {
  if (!value || typeof value !== "object") {
    return false;
  }
  const task = value as Record<string, unknown>;
  return (
    typeof task.out === "string" &&
    task.out.length > 0 &&
    typeof task.taskId === "string" &&
    task.taskId.length > 0 &&
    typeof task.requestHash === "string" &&
    task.requestHash.length > 0 &&
    typeof task.createdAt === "number" &&
    Number.isFinite(task.createdAt) &&
    typeof task.expiresAt === "number" &&
    Number.isFinite(task.expiresAt)
  );
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
