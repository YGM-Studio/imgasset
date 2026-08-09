import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";

let tempDir: string | null = null;

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function capture(): { stream: Writable; text: () => string } {
  const chunks: Buffer[] = [];
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      }
    }),
    text: () => Buffer.concat(chunks).toString("utf8")
  };
}

describe("CLI", () => {
  it("reports persisted async task failures as JSON", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-task-status-"));
    const stdout = capture();
    const stderr = capture();
    await writeFile(
      resolve(tempDir, ".imgasset-tasks.json"),
      JSON.stringify({
        version: 2,
        tasks: [
          {
            out: "hero.png",
            taskId: "imgtask_failed",
            requestHash: "sha256:request",
            createdAt: 100,
            expiresAt: 200,
            status: "failed",
            httpStatus: 400,
            error: "prompt rejected",
            finishedAt: 150
          }
        ]
      })
    );

    await expect(
      runCli(["task", "status", "--raw-dir", "raw", "--json"], {
        cwd: tempDir,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(0);

    expect(JSON.parse(stdout.text())).toMatchObject({
      checkpointPath: resolve(tempDir, ".imgasset-tasks.json"),
      tasks: [{ taskId: "imgtask_failed", status: "failed", httpStatus: 400, error: "prompt rejected" }]
    });
    expect(stderr.text()).toBe("");
  });

  it("reads version 1 async task checkpoints as processing", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-task-status-v1-"));
    const stdout = capture();
    await writeFile(
      resolve(tempDir, ".imgasset-tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            out: "legacy.png",
            taskId: "imgtask_legacy",
            requestHash: "sha256:legacy",
            createdAt: 100,
            expiresAt: 200
          }
        ]
      })
    );

    await expect(
      runCli(["task", "status", "--raw-dir", "raw", "--json"], { cwd: tempDir, stdout: stdout.stream })
    ).resolves.toBe(0);

    expect(JSON.parse(stdout.text()).tasks).toMatchObject([{ taskId: "imgtask_legacy", status: "processing" }]);
  });

  it("can initialize config and save a profile", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };

    await expect(runCli(["config", "init"], { env, stdout: stdout.stream, stderr: stderr.stream })).resolves.toBe(0);
    await expect(
      runCli(
        [
          "profile",
          "set",
          "default",
          "--base-url",
          "https://api.example.com/v1",
          "--model",
          "gpt-image-2",
          "--transport",
          "async",
          "--task-timeout-seconds",
          "1920",
          "--default"
        ],
        { env, stdout: stdout.stream, stderr: stderr.stream }
      )
    ).resolves.toBe(0);

    const config = JSON.parse(await readFile(resolve(tempDir, "config/config.json"), "utf8"));
    expect(config.defaultProfile).toBe("default");
    expect(config.profiles.default.model).toBe("gpt-image-2");
    expect(config.profiles.default.transport).toBe("async");
    expect(config.profiles.default.taskTimeoutSeconds).toBe(1920);
  });

  it("renders a prompt template into a JSONL file", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-"));
    const stdout = capture();
    const stderr = capture();
    await writeFile(resolve(tempDir, "flow.mmd"), "flowchart LR\n  A[写 prompts.jsonl] --> B[imgasset generate]\n");

    await expect(
      runCli(
        [
          "template",
          "use",
          "mermaid-infographic",
          "--var",
          "content=@flow.mmd",
          "--out",
          "article/flow.png",
          "--append",
          "prompts.jsonl"
        ],
        { cwd: tempDir, stdout: stdout.stream, stderr: stderr.stream }
      )
    ).resolves.toBe(0);

    const line = (await readFile(resolve(tempDir, "prompts.jsonl"), "utf8")).trim();
    const job = JSON.parse(line) as { out: string; prompt: string; size: string };
    expect(job.out).toBe("article/flow.png");
    expect(job.size).toBe("1536x1024");
    expect(job.prompt).toContain("flowchart LR");
  });

  it("can save planners, secrets, and list masked secret status", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };

    await expect(
      runCli(["planner", "set", "deepseek", "--provider", "deepseek", "--default"], {
        env,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(0);
    await expect(
      runCli(["planner", "secret", "set", "deepseek", "--key", "sk-deepseek"], {
        env,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(0);
    await expect(runCli(["planner", "list"], { env, stdout: stdout.stream, stderr: stderr.stream })).resolves.toBe(0);

    const config = JSON.parse(await readFile(resolve(tempDir, "config/config.json"), "utf8"));
    const secrets = JSON.parse(await readFile(resolve(tempDir, "config/secrets.json"), "utf8"));
    expect(config.defaultPlanner).toBe("deepseek");
    expect(config.planners.deepseek.provider).toBe("deepseek");
    expect(secrets.planners.deepseek.apiKey).toBe("sk-deepseek");
    expect(stdout.text()).toContain("deepseek (default): provider=deepseek");
    expect(stdout.text()).toContain("secret=yes");
  });

  it("uploads and publishes a showcase with idempotent metadata", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-showcase-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };
    await writeFile(resolve(tempDir, "inspiration.png"), Buffer.from("png-image"));

    await runCli(["config", "init"], { env, stdout: stdout.stream, stderr: stderr.stream });
    await runCli(
      ["showcase", "profile", "set", "production", "--base-url", "https://apis.example.com", "--default"],
      { env, stdout: stdout.stream, stderr: stderr.stream }
    );
    await runCli(["showcase", "secret", "set", "production", "--token", "showcase-secret"], {
      env,
      stdout: stdout.stream,
      stderr: stderr.stream
    });

    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    const fetchImpl = (async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            created: true,
            item: {
              code: "show_123",
              title: "持剑冲刺",
              imageUrl: "https://cos-aiart.lihuanyu.com/showcase/inspiration.png",
              status: "published"
            }
          }
        }),
        { status: 201, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    await expect(
      runCli(
        [
          "showcase",
          "publish",
          "inspiration.png",
          "--title",
          "持剑冲刺",
          "--alt-text",
          "女性持剑迎面高速冲刺",
          "--slot",
          "wechat.home.inspiration",
          "--order",
          "5",
          "--tag",
          "真人",
          "--tag",
          "动作",
          "--model-code",
          "gpt-image-2",
          "--aspect-ratio",
          "9:16",
          "--quality",
          "high",
          "--image-width",
          "1008",
          "--image-height",
          "1792"
        ],
        { env, cwd: tempDir, stdout: stdout.stream, stderr: stderr.stream, fetchImpl }
      )
    ).resolves.toBe(0);

    expect(requestUrl).toBe("https://apis.example.com/integrations/imgasset/showcases");
    expect((requestInit?.headers as Record<string, string>).authorization).toBe("Bearer showcase-secret");
    expect((requestInit?.headers as Record<string, string>)["content-type"]).toBeUndefined();
    const form = requestInit?.body as FormData;
    expect(form.get("file")).toBeInstanceOf(Blob);
    const metadata = JSON.parse(String(form.get("metadata")));
    expect(metadata).toMatchObject({
      title: "持剑冲刺",
      contentType: "decorative",
      imageWidth: 1008,
      imageHeight: 1792,
      tags: ["真人", "动作"],
      placements: [{ slot: "wechat.home.inspiration", order: 5 }],
      generationMeta: { modelCode: "gpt-image-2", aspectRatio: "9:16", quality: "high" },
      publish: true
    });
    expect(metadata.sourceReference).toMatch(/^imgasset:sha256:[a-f0-9]{64}$/);
    expect(stdout.text()).toContain("Created showcase show_123 (published)");
  });

  it("falls back to local template suggestions when no planner is configured", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };

    await expect(
      runCli(["template", "suggest", "flowchart LR A --> B", "--json"], {
        env,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(0);

    const result = JSON.parse(stdout.text()) as { mode: string; fallbackReason: string; recommendations: Array<{ id: string }> };
    expect(result.mode).toBe("local");
    expect(result.fallbackReason).toContain("No default planner");
    expect(result.recommendations[0]?.id).toBe("mermaid-infographic");
    expect(stderr.text()).toContain("Using local template rules");
  });

  it("fails for an explicit planner without a key", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };

    await expect(
      runCli(["planner", "set", "openai", "--provider", "openai"], {
        env,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(0);
    await expect(
      runCli(["template", "suggest", "Agent 架构头图", "--planner", "openai"], {
        env,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(1);
    expect(stderr.text()).toContain('No API key found for planner "openai"');
  });

  it("composes a prompt job and appends it to JSONL", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            templateId: "info-visual",
            prompt: "Create a premium editorial information visual about imgasset prompt workflows.",
            size: "1536x1024",
            reason: "The brief asks for an editorial visual."
          })
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    await expect(
      runCli(["planner", "set", "openai", "--provider", "openai", "--default"], {
        env,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(0);
    await expect(
      runCli(["template", "compose", "imgasset prompt workflows", "--out", "article/visual.png", "--append", "prompts.jsonl"], {
        env: { ...env, OPENAI_API_KEY: "secret" },
        cwd: tempDir,
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetchImpl
      })
    ).resolves.toBe(0);

    const line = (await readFile(resolve(tempDir, "prompts.jsonl"), "utf8")).trim();
    const job = JSON.parse(line) as { out: string; prompt: string; size: string };
    expect(job.out).toBe("article/visual.png");
    expect(job.prompt).toContain("premium editorial information visual");
    expect(job.size).toBe("1536x1024");
  });

  it("requires a planner for compose", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };

    await expect(
      runCli(["template", "compose", "Agent 架构头图", "--out", "article/agent.png"], {
        env,
        stdout: stdout.stream,
        stderr: stderr.stream
      })
    ).resolves.toBe(1);
    expect(stderr.text()).toContain("No planner selected");
  });

  it("can override a synchronous profile with async transport", async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), "imgasset-cli-async-"));
    const stdout = capture();
    const stderr = capture();
    const env = { IMGASSET_CONFIG_HOME: resolve(tempDir, "config") };
    await writeFile(resolve(tempDir, "prompts.jsonl"), '{"out":"hero.png","prompt":"Hero"}\n');

    await runCli(["config", "init"], { env, stdout: stdout.stream, stderr: stderr.stream });
    await runCli(
      ["profile", "set", "default", "--base-url", "https://api.example.com/v1", "--model", "gpt-image-2", "--default"],
      { env, stdout: stdout.stream, stderr: stderr.stream }
    );
    await runCli(["secret", "set", "default", "--key", "secret"], { env, stdout: stdout.stream, stderr: stderr.stream });

    const requests: string[] = [];
    const fetchImpl = (async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/images/generations/async")) {
        const now = Math.floor(Date.now() / 1000);
        return new Response(
          JSON.stringify({ task_id: "imgtask_cli", status: "processing", created_at: now - 60, expires_at: now + 86400 }),
          { status: 202, headers: { "retry-after": "0" } }
        );
      }
      return new Response(
        JSON.stringify({ status: "completed", result: { data: [{ b64_json: Buffer.from("cli-async-image").toString("base64") }] } }),
        { status: 200 }
      );
    }) as typeof fetch;

    await expect(
      runCli(["generate", "prompts.jsonl", "--raw-dir", "raw", "--transport", "async"], {
        env,
        cwd: tempDir,
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetchImpl
      })
    ).resolves.toBe(0);

    expect(requests[0]).toBe("https://api.example.com/v1/images/generations/async");
    await expect(readFile(resolve(tempDir, "raw/hero.png"), "utf8")).resolves.toBe("cli-async-image");
  });
});
