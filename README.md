# imgasset

`imgasset` is a command-line tool for generating and compressing image assets with an OpenAI-compatible image API.

It is designed for repeatable local asset workflows:

- save reusable API profiles for base URL, model, image size, quality, and proxy settings;
- keep API keys outside project repositories;
- generate raster originals from JSONL prompt files;
- optionally use resumable asynchronous image tasks for slow generations;
- compress generated outputs through the bundled `tinify-cli` dependency;
- resume interrupted runs without regenerating completed files.

## Installation

Install globally from npm:

```bash
npm install -g @yigemo/imgasset
```

Check the CLI:

```bash
imgasset --help
```

Node.js 20.18.1 or newer is required.

## Quick Start

Initialize the global config:

```bash
imgasset config init
```

Create a reusable image API profile:

```bash
imgasset profile set default \
  --base-url https://api.example.com/v1 \
  --model gpt-image-2 \
  --size 1536x1024 \
  --quality medium \
  --output-format png \
  --proxy http://127.0.0.1:7890 \
  --default
```

Store the image API key outside the project repository:

```bash
imgasset secret set default
```

Optional: configure an AI planner for template suggestions:

```bash
imgasset planner set openai --provider openai --model gpt-5.5 --default
imgasset planner secret set openai
```

DeepSeek is also supported through its OpenAI-compatible chat API:

```bash
imgasset planner set deepseek --provider deepseek --model deepseek-v4-flash
imgasset planner secret set deepseek
```

Write prompts as JSONL:

```jsonl
{"out":"article/01-context.png","prompt":"Minimal surreal isometric 3D editorial poster..."}
{"out":"article/02-flow.png","prompt":"Minimal surreal isometric 3D editorial poster..."}
```

Generate originals:

```bash
imgasset generate prompts.jsonl \
  --raw-dir temp/imgasset/article/raw \
  --skip-existing
```

Compress generated originals:

```bash
imgasset compress temp/imgasset/article/raw \
  --out-dir public/assets/article \
  --format jpeg \
  --background white \
  --suffix ""
```

Generate and compress in one command:

```bash
imgasset run prompts.jsonl \
  --raw-dir temp/imgasset/article/raw \
  --publish-dir public/assets/article \
  --format jpeg \
  --background white \
  --skip-existing
```

Check local readiness:

```bash
imgasset doctor
```

## Official Showcase Publishing

An authorized deployment can upload images directly to the official AI paint showcase. Configure a dedicated API endpoint and token separately from image-generation profiles:

```bash
imgasset showcase profile set production \
  --base-url https://apis.lihuanyu.com \
  --default
imgasset showcase secret set production
```

Upload and publish an image:

```bash
imgasset showcase publish inspiration.png \
  --title "持剑冲刺" \
  --alt-text "玫瑰红礼服女性持西洋剑迎面高速冲刺" \
  --slot wechat.home.inspiration \
  --order 5 \
  --content-type decorative \
  --tag 真人 \
  --tag 动作 \
  --model-code gpt-image-2 \
  --aspect-ratio 9:16 \
  --quality high
```

Use `--draft` to upload without publishing, repeat `--slot` or `--tag` as needed, and use `--json` for machine-readable output. JPEG, PNG, and WebP files up to 10 MB are accepted.

The CLI derives an idempotency reference from the image bytes and normalized asset metadata. Retrying the same command reuses the existing showcase instead of uploading a duplicate. Showcase tokens are read from the protected secrets file or `IMGASSET_SHOWCASE_TOKEN`; image-generation API keys are never used for this endpoint.

## Prompt Format

Each JSONL line describes one output image:

```json
{"out":"article/01-context.png","prompt":"Minimal surreal isometric 3D editorial poster..."}
```

Optional per-job overrides:

```json
{
  "out": "article/02-system-map.png",
  "prompt": "Minimal surreal isometric 3D editorial poster...",
  "model": "gpt-image-2",
  "size": "1536x1024",
  "quality": "medium",
  "outputFormat": "png",
  "n": 1
}
```

Reference-image jobs:

```json
{
  "out": "article/03-doodle-logo.png",
  "prompt": "Use the reference logo as the identity anchor and redraw it as a playful child doodle.",
  "images": ["refs/imgasset-logo.jpg"],
  "size": "1024x1024"
}
```

When a job includes `images` or `mask`, `imgasset` calls the image edits endpoint with `multipart/form-data` and uploads local image files as binary parts. Without `images` or `mask`, it uses the normal image generations endpoint with JSON. Reference image paths are resolved from the current working directory and must be relative paths inside the project. Large reference images can fail through some proxies or compatible gateways; resize or compress references first when possible.

The `out` path is resolved inside the raw output directory. Parent-directory escapes are rejected.

## Asynchronous Image Tasks

Compatible gateways such as Sub2API can accept long-running image requests as asynchronous tasks. This avoids holding one HTTP connection open while a high-quality, large image is generated.

Enable async transport explicitly on a profile:

```bash
imgasset profile set sub2api \
  --base-url https://api.example.com/v1 \
  --model gpt-image-2 \
  --transport async \
  --task-timeout-seconds 1920 \
  --default
```

It can also be selected for one command without changing the profile:

```bash
imgasset generate prompts.jsonl --transport async
```

Existing profiles default to `sync`. Async mode never silently falls back to synchronous generation.

For Sub2API, the server must have asynchronous image object storage enabled and the API key group must support image generation. Sub2API `v0.1.162` or newer is recommended. The same API key must be used to submit and poll a task.

The first status query occurs 60 seconds after submission. Polling then uses 30-second intervals, shortens to 20 seconds after 2.5 minutes, 10 seconds after 3.5 minutes, and 5 seconds after 5 minutes. A larger server `Retry-After` value is always respected.

Accepted task IDs are stored in `.imgasset-tasks.json` next to the raw output directory. If the CLI or network is interrupted, rerunning the same job resumes the task instead of submitting another paid generation. The checkpoint contains no API keys or signed image URLs and is removed after the image is downloaded and atomically written.

Inspect persisted task states without submitting or polling a task:

```bash
imgasset task status --raw-dir temp/imgasset/article/raw --json
```

Terminal failures are persisted with their HTTP status and error message. They are excluded from resume candidates, so rerunning the same job submits a new task instead of repeatedly polling a task that has already failed.

See [Asynchronous Image Tasks](docs/async-image-tasks.md) for the complete protocol, retry, recovery, and security design.

## Prompt Templates

`imgasset` includes a small built-in Prompt Gallery for reusable image prompt templates.

List templates:

```bash
imgasset template list
```

Inspect a template:

```bash
imgasset template show mermaid-infographic
```

Render a template as a JSONL prompt job:

```bash
imgasset template use mermaid-infographic \
  --var content=@flow.mmd \
  --out article/flow.png \
  --append prompts.jsonl
```

Template rendering is deterministic. It only fills variables and writes a prompt job; generation still runs through the normal `generate` or `run` commands.

Recommend templates from a brief:

```bash
imgasset template suggest "把这段 Mermaid 做成高级技术信息图"
```

By default, `suggest` uses the default AI planner when one is configured and has an API key. If no planner is ready, it falls back to local matching rules and stays usable offline.

Use a specific planner, force local rules, or print JSON:

```bash
imgasset template suggest "给杭州做一张收藏级城市海报" --planner deepseek
imgasset template suggest "给一篇 Agent 架构文章做头图" --local
imgasset template suggest "诗句 小荷才露尖尖角" --json
```

Compose a final prompt job with an AI planner:

```bash
imgasset template compose "给一篇 Agent 架构文章做手绘知识图解" \
  --out article/agent-map.png \
  --append prompts.jsonl
```

Force a specific template or include a source file:

```bash
imgasset template compose "把这段 Mermaid 做成高级技术信息图" \
  --template mermaid-infographic \
  --input-file flow.mmd \
  --out article/flow.png \
  --append prompts.jsonl
```

## Config Files

Global config is stored outside project repositories:

```text
~/.config/imgasset/config.json
~/.config/imgasset/secrets.json
```

API keys are stored in `secrets.json` with owner-only permissions when the platform supports it. They are not written to project config, prompt files, reports, or normal logs.

Optional project config:

```json
{
  "profile": "default",
  "rawDir": "temp/imgasset/article/raw",
  "publishDir": "public/assets/article",
  "generation": {
    "transport": "async",
    "taskTimeoutSeconds": 1920
  },
  "compress": {
    "format": "jpeg",
    "background": "white",
    "suffix": ""
  }
}
```

Project config must not contain API keys.

Recommended `.gitignore` entries for consuming projects:

```gitignore
temp/
.imgasset-tasks.json
.env
.env.*
```

## Secret Handling

Use `imgasset secret set <profile>` for image API keys. The command stores keys under the global config directory instead of the current project.

Environment variable fallback is also supported:

```bash
IMGASSET_API_KEY=... imgasset generate prompts.jsonl
```

`OPENAI_API_KEY` is accepted as a fallback for compatibility.

Avoid passing long-lived keys with `--key` in shared shells because shell history may record the command. Interactive input, stdin, environment variables managed by a password manager, or short-lived keys are safer.

## Commands

```bash
imgasset config init
imgasset profile set <name>
imgasset profile list
imgasset planner set <name>
imgasset planner list
imgasset planner secret set <name>
imgasset planner secret unset <name>
imgasset secret set <profile>
imgasset secret unset <profile>
imgasset template list
imgasset template show <id>
imgasset template use <id>
imgasset template suggest <brief>
imgasset template compose <brief>
imgasset generate <prompts>
imgasset compress <input>
imgasset run <prompts>
imgasset doctor
```

Run `imgasset help <command>` for command-specific options.

## Roadmap

See [docs/requirements.md](docs/requirements.md) for the public roadmap and design notes.

## Development

```bash
pnpm install
pnpm run build
pnpm run test
pnpm run check
```

Link the local CLI:

```bash
pnpm link --global
imgasset --help
```

## Release

Publishing is tag-driven through GitHub Actions and npm Trusted Publishing.

Configure npm Trusted Publishing for `YGM-Studio/imgasset` with workflow filename `publish.yml`, then run:

```bash
pnpm run release
```

The release script defaults to a patch bump. It also accepts npm version specs:

```bash
pnpm run release -- minor
pnpm run release -- 0.2.0
```

The script updates `package.json`, synchronizes `pnpm-lock.yaml`, runs CI checks, creates a `vX.Y.Z` tag, commits, and pushes the branch and tag. GitHub Actions publishes the package to `https://registry.npmjs.org/` when the tag is pushed.

## Maintained By

Maintained by [Yigemo Studio (1gemo.com)](https://1gemo.com/en/). See also our practical note on [choosing an image compression API for AI agents and automation](https://1gemo.com/en/guides/image-compression-api-for-agents/).

## License

MIT
