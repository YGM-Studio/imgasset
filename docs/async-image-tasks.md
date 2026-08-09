# Asynchronous Image Tasks

This document defines how `imgasset` integrates with asynchronous image APIs such as Sub2API's image task endpoints.

Upstream references:

- [Sub2API asynchronous image task API](https://github.com/Wei-Shaw/sub2api/blob/main/docs/ASYNC_IMAGE_TASKS.md)
- [Sub2API v0.1.157, the first release with async image tasks](https://github.com/Wei-Shaw/sub2api/releases/tag/v0.1.157)

Sub2API v0.1.162 or newer is recommended because it includes the environment-configuration fixes and live admin configuration for async image object storage.

## Motivation

High-quality, large image generation can take several minutes. A synchronous request keeps one HTTP connection open for the entire generation and can fail when a client network, proxy, or CDN connection is interrupted even though the upstream generation may still finish.

Asynchronous transport separates submission from result retrieval:

1. submit the image request and receive a task ID;
2. persist the task ID locally;
3. poll the task through short GET requests;
4. download the completed image from object storage;
5. atomically publish it to the raw output path.

The first implementation keeps the existing sequential job order. Async transport solves long-lived connection reliability; bounded parallel submission is a separate future feature.

## Server Contract

Sub2API exposes both `/v1` endpoints and no-prefix aliases:

```text
POST /v1/images/generations/async
POST /v1/images/edits/async
GET  /v1/images/tasks/{task_id}
```

Generation requests use the existing JSON payload. Edit requests use the existing multipart payload. A successful submission returns `202 Accepted`, a `task_id`, and normally a `Retry-After` header.

Task states are:

- `processing`: generation is still running;
- `completed`: `result` contains an OpenAI-compatible image response whose first `data[].url` points to object storage;
- `failed`: `error` contains the upstream-compatible failure and `http_status` describes the terminal status.

Sub2API executes a task for at most 30 minutes and keeps its latest state for 24 hours. The same API key that submitted a task must poll it. There is no cancellation endpoint.

Asynchronous image tasks are disabled unless the Sub2API deployment has S3-compatible image storage configured. A disabled deployment returns `404`; clients must report this rather than silently falling back to synchronous generation.

## Configuration

Async transport is explicit and backwards-compatible:

```json
{
  "profiles": {
    "sub2api": {
      "baseURL": "https://api.example.com/v1",
      "transport": "async",
      "taskTimeoutSeconds": 1920
    }
  }
}
```

Supported values:

- `transport`: `sync` or `async`; default `sync`;
- `taskTimeoutSeconds`: maximum end-to-end async wait, default 1920 seconds (32 minutes).

`timeoutSeconds` remains the timeout for an individual submit, poll, or download request. The CLI option `--transport sync|async` overrides the profile/project setting for one `generate` or `run` invocation.

No `auto` mode is provided. A `404` can mean unsupported routing, missing permissions, or disabled object storage, and automatic fallback would hide the deployment problem while restoring the long-lived connection behavior async mode is intended to avoid.

## Polling Schedule

Polling deliberately starts slowly because high-quality, large generations rarely finish immediately:

| Elapsed time since submission | Behavior after a `processing` response |
| --- | --- |
| less than 60 seconds | do not poll |
| 60 to less than 150 seconds | poll every 30 seconds |
| 150 to less than 210 seconds | poll every 20 seconds |
| 210 to less than 300 seconds | poll every 10 seconds |
| 300 seconds or more | poll every 5 seconds |

The first poll is therefore made 60 seconds after submission. A resumed task uses its persisted server `created_at` time, so restarting the CLI does not reset the slow-start window. `Retry-After`, when present, is treated as a minimum delay and can make the next poll later than this schedule.

## Checkpoint And Resume

Active tasks are stored in an atomic JSON checkpoint adjacent to the raw directory. The default raw directory `temp/imgasset/<task>/raw` therefore uses `temp/imgasset/<task>/.imgasset-tasks.json`, outside the directory passed to image compression.

Each record contains only:

```json
{
  "out": "article/hero.png",
  "taskId": "imgtask_0123456789abcdef",
  "requestHash": "sha256:...",
  "createdAt": 1784092800,
  "expiresAt": 1784179200,
  "status": "processing"
}
```

The current checkpoint schema is version 2. Version 1 checkpoints are read as `processing` and migrated on the next write. A terminal failure is retained with `status: "failed"`, `httpStatus`, `error`, and `finishedAt` so another process can distinguish it from interrupted work.

API keys and signed result URLs must never be written to the checkpoint.

The request hash covers the effective endpoint kind, profile/base URL, model, prompt, generation options, and hashes of reference image/mask bytes. On startup:

- an unexpired `processing` checkpoint with a matching output and request hash is resumed without another POST;
- a `failed` checkpoint is never resumed; rerunning the job replaces it with a newly submitted task;
- a matching checkpoint that has definitely expired can be replaced by a new submission;
- a non-expired task that returns `404` fails with an actionable error because it may indicate a changed API key or server state;
- a record with a different request hash is replaced only when a new task is deliberately submitted for the changed job;
- a processing record is removed only after the final image has been written atomically; a terminal failure remains available for diagnosis until the next submission replaces it.

`--force` controls existing output files; it does not force resubmission of an identical active task.

## Retry Semantics

Retries differ by phase:

- **submit POST:** an ambiguous network error or timeout is not automatically retried because the server does not document an idempotency key and the task may already have been accepted;
- **poll GET:** transient network errors, `408`, `409`, `425`, `429`, and `5xx` responses are safe to retry within the task deadline;
- **result download:** transient failures are safe to retry within the configured retry limit;
- **terminal failed task:** a new task may be submitted only when its `http_status` is retryable and the configured retry count has not been exhausted.

An async timeout leaves the checkpoint intact so the next invocation can continue polling. A definite completed/failed state is surfaced with its task ID for diagnosis.

Use `imgasset task status --raw-dir <dir> --json` to inspect these records without making a network request. This is intended for scripts and agents recovering after an interrupted command.

## Result Download And Security

The completed task's `result.data[0].url` is fetched without the image API `Authorization` header because it may point at a different object-storage origin. Only HTTP(S) URLs are accepted. The configured proxy and per-request timeout apply to the download.

The image is written to a temporary sibling path and renamed to the requested output only after the complete body has been received. Failed downloads leave no partial final output and keep the task checkpoint available for another run.

The polling URL is derived from the configured API base URL and the validated task ID rather than trusting an arbitrary absolute `poll_url`, preventing API key disclosure to another origin.

## Implementation Boundaries

- `src/image-api.ts`: common job orchestration and existing synchronous transport;
- `src/image-request.ts`: shared generation payload and multipart edit construction;
- `src/image-task-api.ts`: async submit, adaptive polling, terminal parsing, and result download;
- `src/image-task-state.ts`: request hashing plus atomic checkpoint read/write/update;
- `src/types.ts`, `src/config.ts`, and `src/cli.ts`: configuration and CLI resolution;
- `README.md` and `docs/requirements.md`: public usage and feature status.

## Acceptance Criteria

- Existing profiles continue to use synchronous generation without migration.
- Both generation and edit jobs can use async transport.
- The first task poll occurs no earlier than 60 seconds after submission.
- Adaptive intervals follow 30/20/10/5 seconds and respect a larger `Retry-After`.
- A process restart resumes a matching unexpired task without another submission.
- Completed URL results are downloaded without forwarding the API key and are written atomically.
- Disabled async endpoints and terminal task failures produce actionable errors without synchronous fallback.
- Ambiguous submit failures cannot cause an automatic duplicate task.
- Existing synchronous tests and the full repository check remain green.
