import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ProxyAgent } from "undici";
import { ImageApiError } from "./errors.js";
import { hasReferenceInputs, imageEditForm, imageGenerationPayload } from "./image-request.js";
import {
  assertImageTaskStateWritable,
  asyncImageRequestHash,
  findActiveImageTask,
  imageTaskCheckpointPath,
  markImageTaskFailed,
  removeImageTask,
  removeImageTasksForOutput,
  saveImageTask
} from "./image-task-state.js";
import { writeLine } from "./io.js";
import { USER_AGENT } from "./package-info.js";
import type { AsyncImageTaskCheckpoint } from "./image-task-state.js";
import type { Runtime } from "./io.js";
import type { PromptJob, ResolvedGenerationOptions } from "./types.js";

interface AsyncTaskResponse {
  status: "processing" | "completed" | "failed";
  httpStatus?: number;
  result?: unknown;
  error?: unknown;
  retryAfter?: number;
}

interface SubmissionResult {
  checkpoint: AsyncImageTaskCheckpoint;
  retryAfter?: number;
}

export async function discardImageTaskForOutput(rawDir: string, out: string): Promise<void> {
  await removeImageTasksForOutput(imageTaskCheckpointPath(rawDir), out);
}

export async function generateImageWithTask({
  job,
  options,
  runtime,
  outputPath
}: {
  job: PromptJob;
  options: ResolvedGenerationOptions;
  runtime: Runtime;
  outputPath: string;
}): Promise<void> {
  const statePath = imageTaskCheckpointPath(options.rawDir);
  const requestHash = await asyncImageRequestHash(job, options, runtime);
  await assertImageTaskStateWritable(statePath);
  let checkpoint = await findActiveImageTask(statePath, job.out, requestHash);
  let initialRetryAfter: number | undefined;
  let terminalRetries = 0;

  for (;;) {
    if (checkpoint) {
      writeLine(runtime.stderr, `resuming async image task ${checkpoint.taskId} for ${job.out}`);
    } else {
      const submitted = await submitImageTask(job, options, runtime, requestHash);
      checkpoint = submitted.checkpoint;
      initialRetryAfter = submitted.retryAfter;
      try {
        await saveImageTask(statePath, checkpoint);
      } catch (error) {
        throw new ImageApiError(
          `Async image task ${checkpoint.taskId} was accepted but its checkpoint could not be saved: ${errorMessage(error)} Do not resubmit until the task state has been checked.`,
          { retryable: false }
        );
      }
      writeLine(runtime.stderr, `submitted async image task ${checkpoint.taskId} for ${job.out}`);
    }

    const terminal = await waitForImageTask(checkpoint, initialRetryAfter, options, runtime);
    initialRetryAfter = undefined;
    if (terminal.status === "completed") {
      const bytes = await imageResultBytes(terminal.result, options, runtime);
      await writeFileAtomic(outputPath, bytes, options.force);
      await removeImageTask(statePath, job.out, checkpoint.taskId);
      return;
    }

    const error = taskFailure(checkpoint.taskId, terminal);
    try {
      await markImageTaskFailed(statePath, job.out, checkpoint.taskId, {
        httpStatus: terminal.httpStatus,
        error: taskErrorMessage(terminal.error)
      });
    } catch (stateError) {
      throw new ImageApiError(
        `${error.message} The terminal failure could not be saved to the checkpoint: ${errorMessage(stateError)}`,
        { status: error.status, retryable: false }
      );
    }
    if (terminalRetries >= options.retries || !isRetryable(error)) {
      throw error;
    }
    terminalRetries += 1;
    const delay = retryDelaySeconds(error, terminalRetries);
    writeLine(runtime.stderr, `async image task ${checkpoint.taskId} failed: ${error.message}; submitting a new task in ${delay}s`);
    await sleep(delay * 1000);
    checkpoint = null;
  }
}

export function imageTaskPollDelaySeconds(elapsedSeconds: number, firstPoll: boolean, retryAfter?: number): number {
  let scheduled: number;
  if (firstPoll) {
    scheduled = Math.max(0, 60 - elapsedSeconds);
  } else if (elapsedSeconds < 150) {
    scheduled = 30;
  } else if (elapsedSeconds < 210) {
    scheduled = 20;
  } else if (elapsedSeconds < 300) {
    scheduled = 10;
  } else {
    scheduled = 5;
  }
  return Math.max(scheduled, retryAfter ?? 0);
}

async function submitImageTask(
  job: PromptJob,
  options: ResolvedGenerationOptions,
  runtime: Runtime,
  requestHash: string
): Promise<SubmissionResult> {
  const editing = hasReferenceInputs(job);
  const endpoint = `${trimBaseURL(options.baseURL)}/images/${editing ? "edits" : "generations"}/async`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.apiKey}`,
    accept: "application/json",
    "user-agent": USER_AGENT
  };
  let body: string | FormData;
  if (editing) {
    body = await imageEditForm(job, options, runtime);
  } else {
    headers["content-type"] = "application/json";
    body = JSON.stringify(imageGenerationPayload(job, options));
  }

  let response: Response;
  let text: string;
  try {
    ({ response, text } = await requestText(endpoint, { method: "POST", headers, body }, options, runtime, "Async image task submission"));
  } catch (error) {
    if (error instanceof ImageApiError && !error.status) {
      throw new ImageApiError(
        `Async image task submission result is unknown: ${error.message} The request was not retried because the server may already have accepted it.`
      );
    }
    throw error;
  }

  if (response.status !== 202) {
    if (response.status === 404) {
      throw new ImageApiError(
        `HTTP 404: asynchronous image tasks are unavailable. Enable Sub2API image object storage and verify that the API key group supports image generation. No synchronous fallback was attempted.`,
        { status: 404, retryAfter: responseRetryAfter(response, text) }
      );
    }
    throw responseError(response, text);
  }

  const value = parseJsonObject(text, "Async image task submission response is not valid JSON.");
  const taskId = stringValue(value.task_id) || stringValue(value.id);
  if (!taskId) {
    throw new ImageApiError(
      "Async image task was accepted but the response did not contain task_id. The request cannot be retried safely.",
      { status: 202 }
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const createdAt = integerValue(value.created_at) ?? now;
  const expiresAt = integerValue(value.expires_at) ?? createdAt + 24 * 60 * 60;
  return {
    checkpoint: { out: job.out, taskId, requestHash, createdAt, expiresAt, status: "processing" },
    retryAfter: responseRetryAfter(response, text)
  };
}

async function waitForImageTask(
  checkpoint: AsyncImageTaskCheckpoint,
  initialRetryAfter: number | undefined,
  options: ResolvedGenerationOptions,
  runtime: Runtime
): Promise<AsyncTaskResponse & { status: "completed" | "failed" }> {
  const endpoint = `${trimBaseURL(options.baseURL)}/images/tasks/${encodeURIComponent(checkpoint.taskId)}`;
  const deadline = checkpoint.createdAt * 1000 + options.taskTimeoutSeconds * 1000;
  let firstPoll = true;
  let retryAfter = initialRetryAfter;
  let pollFailures = 0;

  for (;;) {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, Math.floor((now - checkpoint.createdAt * 1000) / 1000));
    if (!firstPoll && now >= deadline) {
      throw taskTimeout(checkpoint.taskId, options.taskTimeoutSeconds);
    }
    let delay = imageTaskPollDelaySeconds(elapsedSeconds, firstPoll, retryAfter);
    if (firstPoll && elapsedSeconds >= options.taskTimeoutSeconds) {
      delay = 0;
    } else {
      delay = Math.min(delay, Math.max(0, Math.ceil((deadline - now) / 1000)));
    }
    if (delay > 0) {
      writeLine(runtime.stderr, `async image task ${checkpoint.taskId} is processing; next poll in ${delay}s`);
      await sleep(delay * 1000);
    }

    let response: AsyncTaskResponse;
    try {
      response = await pollImageTask(endpoint, checkpoint, options, runtime);
      pollFailures = 0;
    } catch (error) {
      if (error instanceof ImageApiError && error.status === 404 && checkpoint.expiresAt > Math.floor(Date.now() / 1000)) {
        throw new ImageApiError(
          `Async image task ${checkpoint.taskId} was not found before its recorded expiry. Verify that the same API key and Sub2API instance are still configured. The task was not resubmitted.`,
          { status: 404 }
        );
      }
      if (!isRetryable(error) || Date.now() >= deadline) {
        throw error;
      }
      pollFailures += 1;
      firstPoll = false;
      retryAfter = retryDelaySeconds(error, pollFailures);
      writeLine(runtime.stderr, `polling async image task ${checkpoint.taskId} failed: ${errorMessage(error)}; retrying`);
      continue;
    }

    firstPoll = false;
    retryAfter = response.retryAfter;
    if (response.status === "processing") {
      continue;
    }
    return response as AsyncTaskResponse & { status: "completed" | "failed" };
  }
}

async function pollImageTask(
  endpoint: string,
  checkpoint: AsyncImageTaskCheckpoint,
  options: ResolvedGenerationOptions,
  runtime: Runtime
): Promise<AsyncTaskResponse> {
  const { response, text } = await requestText(
    endpoint,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        accept: "application/json",
        "user-agent": USER_AGENT
      }
    },
    options,
    runtime,
    `Polling async image task ${checkpoint.taskId}`
  );
  if (!response.ok) {
    throw responseError(response, text);
  }
  const value = parseJsonObject(text, "Async image task response is not valid JSON.");
  const status = stringValue(value.status);
  if (status !== "processing" && status !== "completed" && status !== "failed") {
    throw new ImageApiError(`Async image task ${checkpoint.taskId} returned an unknown status.`);
  }
  return {
    status,
    httpStatus: integerValue(value.http_status),
    result: value.result,
    error: value.error,
    retryAfter: responseRetryAfter(response, text)
  };
}

async function imageResultBytes(result: unknown, options: ResolvedGenerationOptions, runtime: Runtime): Promise<Buffer> {
  if (!result || typeof result !== "object" || !("data" in result) || !Array.isArray(result.data)) {
    throw new ImageApiError("Completed async image task does not contain result.data.");
  }
  const first = result.data[0] as unknown;
  if (!first || typeof first !== "object") {
    throw new ImageApiError("Completed async image task does not contain an image result.");
  }
  if ("b64_json" in first && typeof first.b64_json === "string") {
    return Buffer.from(first.b64_json, "base64");
  }
  if (!("url" in first) || typeof first.url !== "string") {
    throw new ImageApiError("Completed async image task does not contain data[0].url.");
  }
  return await downloadImage(first.url, options, runtime);
}

async function downloadImage(urlText: string, options: ResolvedGenerationOptions, runtime: Runtime): Promise<Buffer> {
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new ImageApiError("Async image result URL is invalid.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ImageApiError(`Async image result URL uses unsupported protocol ${url.protocol}`);
  }

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= options.retries + 1; attempt += 1) {
    try {
      const { response, bytes } = await requestBytes(
        url,
        { method: "GET", headers: { accept: "image/*", "user-agent": USER_AGENT } },
        options,
        runtime,
        "Async image download"
      );
      if (!response.ok) {
        throw new ImageApiError(`HTTP ${response.status}: failed to download async image result.`, {
          status: response.status,
          retryAfter: retryAfterHeader(response.headers.get("retry-after"))
        });
      }
      if (bytes.length === 0) {
        throw new ImageApiError("Async image download returned an empty body.", { retryable: true });
      }
      return bytes;
    } catch (error) {
      lastError = error;
      if (attempt > options.retries || !isRetryable(error)) {
        break;
      }
      const delay = retryDelaySeconds(error, attempt);
      writeLine(runtime.stderr, `async image download failed: ${errorMessage(error)}; retrying in ${delay}s`);
      await sleep(delay * 1000);
    }
  }
  throw lastError;
}

async function writeFileAtomic(path: string, bytes: Buffer, overwrite: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes);
    if (overwrite) {
      await rm(path, { force: true });
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function requestText(
  input: string | URL,
  init: RequestInit,
  options: ResolvedGenerationOptions,
  runtime: Runtime,
  phase: string
): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutSeconds * 1000);
  const dispatcher = options.proxy ? new ProxyAgent(options.proxy) : undefined;
  const request = dispatcher
    ? ({ ...init, signal: controller.signal, dispatcher } as unknown as RequestInit)
    : { ...init, signal: controller.signal };
  try {
    const response = await runtime.fetchImpl(input, request);
    return { response, text: await response.text() };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new ImageApiError(`${phase} timed out after ${options.timeoutSeconds}s.`, { retryable: true });
    }
    if (error instanceof ImageApiError) {
      throw error;
    }
    throw new ImageApiError(`${phase} failed: ${errorMessage(error)}`, { retryable: true });
  } finally {
    clearTimeout(timeout);
    await dispatcher?.close().catch(() => {});
  }
}

async function requestBytes(
  input: string | URL,
  init: RequestInit,
  options: ResolvedGenerationOptions,
  runtime: Runtime,
  phase: string
): Promise<{ response: Response; bytes: Buffer }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutSeconds * 1000);
  const dispatcher = options.proxy ? new ProxyAgent(options.proxy) : undefined;
  const request = dispatcher
    ? ({ ...init, signal: controller.signal, dispatcher } as unknown as RequestInit)
    : { ...init, signal: controller.signal };
  try {
    const response = await runtime.fetchImpl(input, request);
    return { response, bytes: Buffer.from(await response.arrayBuffer()) };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new ImageApiError(`${phase} timed out after ${options.timeoutSeconds}s.`, { retryable: true });
    }
    if (error instanceof ImageApiError) {
      throw error;
    }
    throw new ImageApiError(`${phase} failed: ${errorMessage(error)}`, { retryable: true });
  } finally {
    clearTimeout(timeout);
    await dispatcher?.close().catch(() => {});
  }
}

function responseError(response: Response, text: string): ImageApiError {
  return new ImageApiError(`HTTP ${response.status}: ${text}`, {
    status: response.status,
    retryAfter: responseRetryAfter(response, text)
  });
}

function responseRetryAfter(response: Response, text: string): number | undefined {
  return retryAfterHeader(response.headers.get("retry-after")) ?? retryAfterBody(text);
}

export function retryAfterHeader(value: string | null, now = Date.now()): number | undefined {
  if (!value) {
    return undefined;
  }
  if (/^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  const date = Date.parse(value);
  if (!Number.isFinite(date)) {
    return undefined;
  }
  return Math.max(0, Math.ceil((date - now) / 1000));
}

function retryAfterBody(text: string): number | undefined {
  try {
    const body = JSON.parse(text) as { retry_after?: unknown };
    if (typeof body.retry_after === "number" && Number.isFinite(body.retry_after)) {
      return Math.max(0, Math.floor(body.retry_after));
    }
    if (typeof body.retry_after === "string" && /^\d+$/.test(body.retry_after)) {
      return Number(body.retry_after);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function taskFailure(taskId: string, task: AsyncTaskResponse): ImageApiError {
  const message = taskErrorMessage(task.error);
  const status = task.httpStatus;
  return new ImageApiError(`Async image task ${taskId} failed${status ? ` (HTTP ${status})` : ""}: ${message}`, {
    status,
    retryAfter: task.retryAfter
  });
}

function taskTimeout(taskId: string, seconds: number): ImageApiError {
  return new ImageApiError(
    `Async image task ${taskId} did not finish within ${seconds}s. Its checkpoint was kept; run the command again to resume polling.`
  );
}

function taskErrorMessage(value: unknown): string {
  if (value && typeof value === "object" && "message" in value && typeof value.message === "string") {
    return value.message;
  }
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return "image generation failed";
}

function parseJsonObject(text: string, message: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Use the stable protocol error below.
  }
  throw new ImageApiError(message);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function integerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : undefined;
}

function trimBaseURL(value: string): string {
  return value.replace(/\/+$/, "");
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof ImageApiError)) {
    return false;
  }
  if (error.retryable !== undefined) {
    return error.retryable;
  }
  if (!error.status) {
    return false;
  }
  return error.status === 408 || error.status === 409 || error.status === 425 || error.status === 429 || error.status >= 500;
}

function retryDelaySeconds(error: unknown, attempt: number): number {
  const retryAfter = error instanceof ImageApiError ? error.retryAfter : undefined;
  return Math.min(180, retryAfter ?? Math.max(2, 2 ** attempt));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
