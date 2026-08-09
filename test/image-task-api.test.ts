import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { generateImages } from "../src/image-api.js";
import { imageTaskPollDelaySeconds, retryAfterHeader } from "../src/image-task-api.js";
import type { Runtime } from "../src/io.js";
import type { ResolvedGenerationOptions } from "../src/types.js";

let tempDir: string | null = null;

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function sink(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    }
  });
}

function runtime(fetchImpl: typeof fetch): Runtime {
  return {
    cwd: tempDir || process.cwd(),
    env: {},
    stdin: process.stdin,
    stdout: sink(),
    stderr: sink(),
    fetchImpl
  };
}

function options(overrides: Partial<ResolvedGenerationOptions> = {}): ResolvedGenerationOptions {
  return {
    profileName: "sub2api",
    baseURL: "https://api.example.com/v1",
    model: "gpt-image-2",
    size: "1536x1024",
    quality: "high",
    outputFormat: "png",
    transport: "async",
    timeoutSeconds: 10,
    taskTimeoutSeconds: 1920,
    retries: 0,
    apiKey: "secret",
    rawDir: resolve(tempDir || process.cwd(), "raw"),
    skipExisting: false,
    force: false,
    ...overrides
  };
}

function accepted(taskId: string): Response {
  const now = Math.floor(Date.now() / 1000);
  return new Response(
    JSON.stringify({
      id: taskId,
      task_id: taskId,
      status: "processing",
      created_at: now - 60,
      expires_at: now + 24 * 60 * 60,
      poll_url: "https://untrusted.example.com/steal-key"
    }),
    { status: 202, headers: { "content-type": "application/json", "retry-after": "0" } }
  );
}

describe("async image tasks", () => {
  it("uses the configured slow-start polling schedule", () => {
    expect(imageTaskPollDelaySeconds(0, true)).toBe(60);
    expect(imageTaskPollDelaySeconds(55, true)).toBe(5);
    expect(imageTaskPollDelaySeconds(60, true)).toBe(0);
    expect(imageTaskPollDelaySeconds(60, false)).toBe(30);
    expect(imageTaskPollDelaySeconds(149, false)).toBe(30);
    expect(imageTaskPollDelaySeconds(150, false)).toBe(20);
    expect(imageTaskPollDelaySeconds(209, false)).toBe(20);
    expect(imageTaskPollDelaySeconds(210, false)).toBe(10);
    expect(imageTaskPollDelaySeconds(299, false)).toBe(10);
    expect(imageTaskPollDelaySeconds(300, false)).toBe(5);
    expect(imageTaskPollDelaySeconds(300, false, 45)).toBe(45);
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    expect(retryAfterHeader("30")).toBe(30);
    expect(retryAfterHeader("Thu, 01 Jan 2026 00:00:30 GMT", Date.parse("Thu, 01 Jan 2026 00:00:00 GMT"))).toBe(30);
    expect(retryAfterHeader("invalid")).toBeUndefined();
  });

  it("submits, polls, downloads, and clears a generation checkpoint", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-"));
    const requests: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const fetchImpl = (async (input, init) => {
      const url = String(input);
      requests.push({ url, authorization: new Headers(init?.headers).get("authorization"), body: init?.body });
      if (url.endsWith("/images/generations/async")) {
        return accepted("imgtask_generate");
      }
      if (url.endsWith("/images/tasks/imgtask_generate")) {
        return new Response(
          JSON.stringify({
            task_id: "imgtask_generate",
            status: "completed",
            http_status: 200,
            result: { data: [{ url: "https://storage.example.com/generated.png" }] }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://storage.example.com/generated.png") {
        return new Response("async-image-bytes", { status: 200, headers: { "content-type": "image/png" } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const generation = options();
    await generateImages({
      jobs: [{ out: "article/hero.png", prompt: "A high-quality hero" }],
      options: generation,
      runtime: runtime(fetchImpl)
    });

    await expect(readFile(resolve(generation.rawDir, "article/hero.png"), "utf8")).resolves.toBe("async-image-bytes");
    const submit = requests[0];
    expect(submit?.url).toBe("https://api.example.com/v1/images/generations/async");
    expect(JSON.parse(String(submit?.body))).toMatchObject({ model: "gpt-image-2", quality: "high" });
    expect(requests[1]?.url).toBe("https://api.example.com/v1/images/tasks/imgtask_generate");
    expect(requests[1]?.authorization).toBe("Bearer secret");
    expect(requests[2]?.authorization).toBeNull();
    await expect(access(resolve(tempDir, ".imgasset-tasks.json"))).rejects.toThrow();
  });

  it("uses the async edits endpoint and multipart request body", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-edit-"));
    await writeFile(resolve(tempDir, "reference.png"), "reference-image");
    let submittedBody: unknown;
    const fetchImpl = (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/images/edits/async")) {
        submittedBody = init?.body;
        return accepted("imgtask_edit");
      }
      if (url.endsWith("/images/tasks/imgtask_edit")) {
        return new Response(
          JSON.stringify({ status: "completed", result: { data: [{ b64_json: Buffer.from("edited-bytes").toString("base64") }] } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const generation = options();
    await generateImages({
      jobs: [{ out: "edited.png", prompt: "Edit it", images: ["reference.png"] }],
      options: generation,
      runtime: runtime(fetchImpl)
    });

    expect(submittedBody).toBeInstanceOf(FormData);
    expect((submittedBody as FormData).get("image")).toBeInstanceOf(File);
    await expect(readFile(resolve(generation.rawDir, "edited.png"), "utf8")).resolves.toBe("edited-bytes");
  });

  it("keeps the checkpoint and no final file when result download fails", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-download-failure-"));
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        return accepted("imgtask_download_failure");
      }
      if (url.endsWith("/images/tasks/imgtask_download_failure")) {
        return new Response(
          JSON.stringify({ status: "completed", result: { data: [{ url: "https://storage.example.com/missing.png" }] } }),
          { status: 200 }
        );
      }
      return new Response("storage unavailable", { status: 503 });
    }) as typeof fetch;
    const generation = options();

    await expect(
      generateImages({
        jobs: [{ out: "missing.png", prompt: "Missing" }],
        options: generation,
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("failed to download async image result");

    await expect(access(resolve(generation.rawDir, "missing.png"))).rejects.toThrow();
    expect(JSON.parse(await readFile(resolve(tempDir, ".imgasset-tasks.json"), "utf8")).tasks[0].taskId).toBe(
      "imgtask_download_failure"
    );
  });

  it("resumes a checkpoint without submitting a duplicate task", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-resume-"));
    let submitCount = 0;
    let allowCompletion = false;
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        submitCount += 1;
        return accepted("imgtask_resume");
      }
      if (url.endsWith("/images/tasks/imgtask_resume")) {
        if (!allowCompletion) {
          return new Response('{"error":{"message":"temporary credentials issue"}}', { status: 401 });
        }
        return new Response(
          JSON.stringify({ status: "completed", result: { data: [{ url: "https://storage.example.com/resumed.png" }] } }),
          { status: 200 }
        );
      }
      if (url === "https://storage.example.com/resumed.png") {
        return new Response("resumed-image", { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;
    const generation = options();
    const jobs = [{ out: "resume.png", prompt: "Resume me" }];

    await expect(generateImages({ jobs, options: generation, runtime: runtime(fetchImpl) })).rejects.toThrow("HTTP 401");
    expect(submitCount).toBe(1);
    expect(JSON.parse(await readFile(resolve(tempDir, ".imgasset-tasks.json"), "utf8")).tasks[0].taskId).toBe("imgtask_resume");

    allowCompletion = true;
    await generateImages({ jobs, options: generation, runtime: runtime(fetchImpl) });
    expect(submitCount).toBe(1);
    await expect(readFile(resolve(generation.rawDir, "resume.png"), "utf8")).resolves.toBe("resumed-image");
  });

  it("clears a leftover checkpoint when an async output is skipped", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-skip-"));
    let allowCompletion = false;
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        return accepted("imgtask_skip");
      }
      if (!allowCompletion) {
        return new Response("unauthorized", { status: 401 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;
    const generation = options();
    const jobs = [{ out: "skip.png", prompt: "Skip me" }];

    await expect(generateImages({ jobs, options: generation, runtime: runtime(fetchImpl) })).rejects.toThrow("HTTP 401");
    await mkdir(generation.rawDir, { recursive: true });
    await writeFile(resolve(generation.rawDir, "skip.png"), "already-written");
    allowCompletion = true;
    const results = await generateImages({
      jobs,
      options: { ...generation, skipExisting: true },
      runtime: runtime(fetchImpl)
    });

    expect(results[0]?.status).toBe("skipped");
    await expect(access(resolve(tempDir, ".imgasset-tasks.json"))).rejects.toThrow();
  });

  it("reports a disabled async endpoint without synchronous fallback", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-disabled-"));
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return new Response('{"error":{"message":"async image tasks are not enabled"}}', { status: 404 });
    }) as typeof fetch;

    await expect(
      generateImages({
        jobs: [{ out: "hero.png", prompt: "Hero" }],
        options: options(),
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("No synchronous fallback was attempted");
    expect(requests).toBe(1);
  });

  it("does not submit when an existing checkpoint is invalid", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-invalid-state-"));
    await writeFile(resolve(tempDir, ".imgasset-tasks.json"), "not-json");
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return accepted("imgtask_should_not_exist");
    }) as typeof fetch;

    await expect(
      generateImages({
        jobs: [{ out: "hero.png", prompt: "Hero" }],
        options: options(),
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("Invalid async image task checkpoint");
    expect(requests).toBe(0);
  });

  it("keeps a non-expired checkpoint when polling returns 404", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-missing-"));
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        return accepted("imgtask_missing");
      }
      return new Response('{"error":{"message":"image task not found"}}', { status: 404 });
    }) as typeof fetch;

    await expect(
      generateImages({
        jobs: [{ out: "hero.png", prompt: "Hero" }],
        options: options(),
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("was not found before its recorded expiry");
    expect(JSON.parse(await readFile(resolve(tempDir, ".imgasset-tasks.json"), "utf8")).tasks[0].taskId).toBe("imgtask_missing");
  });

  it("polls once after a local timeout and keeps a processing checkpoint", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-timeout-"));
    let polls = 0;
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        return accepted("imgtask_timeout");
      }
      polls += 1;
      return new Response(JSON.stringify({ status: "processing" }), { status: 200 });
    }) as typeof fetch;

    await expect(
      generateImages({
        jobs: [{ out: "hero.png", prompt: "Hero" }],
        options: options({ taskTimeoutSeconds: 30 }),
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("checkpoint was kept");
    expect(polls).toBe(1);
    expect(JSON.parse(await readFile(resolve(tempDir, ".imgasset-tasks.json"), "utf8")).tasks[0].taskId).toBe("imgtask_timeout");
  });

  it("fails immediately for a malformed successful poll response", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-malformed-"));
    let requests = 0;
    const fetchImpl = (async (input) => {
      requests += 1;
      if (String(input).endsWith("/images/generations/async")) {
        return accepted("imgtask_malformed");
      }
      return new Response("not-json", { status: 200 });
    }) as typeof fetch;

    await expect(
      generateImages({
        jobs: [{ out: "hero.png", prompt: "Hero" }],
        options: options(),
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("response is not valid JSON");
    expect(requests).toBe(2);
  });

  it("does not retry an ambiguous submission failure", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-ambiguous-"));
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      throw new Error("connection reset");
    }) as typeof fetch;

    await expect(
      generateImages({
        jobs: [{ out: "hero.png", prompt: "Hero" }],
        options: options({ retries: 3 }),
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("submission result is unknown");
    expect(requests).toBe(1);
  });

  it("surfaces a terminal task error with its task ID", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-failed-"));
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        return accepted("imgtask_failed");
      }
      return new Response(
        JSON.stringify({ status: "failed", http_status: 400, error: { type: "invalid_request_error", message: "prompt rejected" } }),
        { status: 200 }
      );
    }) as typeof fetch;

    await expect(
      generateImages({
        jobs: [{ out: "hero.png", prompt: "Hero" }],
        options: options(),
        runtime: runtime(fetchImpl)
      })
    ).rejects.toThrow("Async image task imgtask_failed failed (HTTP 400): prompt rejected");

    expect(JSON.parse(await readFile(resolve(tempDir, ".imgasset-tasks.json"), "utf8"))).toMatchObject({
      version: 2,
      tasks: [
        {
          taskId: "imgtask_failed",
          status: "failed",
          httpStatus: 400,
          error: "prompt rejected",
          finishedAt: expect.any(Number)
        }
      ]
    });
  });

  it("submits a new task instead of resuming a terminal failure", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-failed-retry-"));
    let submissions = 0;
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        submissions += 1;
        return accepted(`imgtask_attempt_${submissions}`);
      }
      if (url.endsWith("/images/tasks/imgtask_attempt_1")) {
        return new Response(JSON.stringify({ status: "failed", http_status: 400, error: { message: "prompt rejected" } }), {
          status: 200
        });
      }
      if (url.endsWith("/images/tasks/imgtask_attempt_2")) {
        return new Response(
          JSON.stringify({ status: "completed", result: { data: [{ b64_json: Buffer.from("second-attempt").toString("base64") }] } }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;
    const generation = options();
    const jobs = [{ out: "hero.png", prompt: "Hero" }];

    await expect(generateImages({ jobs, options: generation, runtime: runtime(fetchImpl) })).rejects.toThrow("prompt rejected");
    await generateImages({ jobs, options: generation, runtime: runtime(fetchImpl) });

    expect(submissions).toBe(2);
    await expect(readFile(resolve(generation.rawDir, "hero.png"), "utf8")).resolves.toBe("second-attempt");
    await expect(access(resolve(tempDir, ".imgasset-tasks.json"))).rejects.toThrow();
  });

  it("submits a new task after an explicitly retryable terminal failure", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-async-terminal-retry-"));
    let submissions = 0;
    const fetchImpl = (async (input) => {
      const url = String(input);
      if (url.endsWith("/images/generations/async")) {
        submissions += 1;
        return accepted(`imgtask_retry_${submissions}`);
      }
      if (url.endsWith("/images/tasks/imgtask_retry_1")) {
        return new Response(
          JSON.stringify({ status: "failed", http_status: 503, error: { message: "upstream overloaded" } }),
          { status: 200, headers: { "retry-after": "0" } }
        );
      }
      return new Response(
        JSON.stringify({ status: "completed", result: { data: [{ b64_json: Buffer.from("retried-image").toString("base64") }] } }),
        { status: 200 }
      );
    }) as typeof fetch;
    const generation = options({ retries: 1 });

    await generateImages({
      jobs: [{ out: "hero.png", prompt: "Hero" }],
      options: generation,
      runtime: runtime(fetchImpl)
    });

    expect(submissions).toBe(2);
    await expect(readFile(resolve(generation.rawDir, "hero.png"), "utf8")).resolves.toBe("retried-image");
  });
});
