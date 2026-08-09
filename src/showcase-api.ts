import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { CliError } from "./errors.js";
import { USER_AGENT } from "./package-info.js";
import type { Runtime } from "./io.js";
import type { ShowcasePublishMetadata, ShowcasePublishResult } from "./types.js";

export async function publishShowcase({
  imagePath,
  fileName,
  metadata,
  baseURL,
  token,
  timeoutSeconds,
  runtime
}: {
  imagePath: string;
  fileName: string;
  metadata: Omit<ShowcasePublishMetadata, "sourceReference">;
  baseURL: string;
  token: string;
  timeoutSeconds: number;
  runtime: Runtime;
}): Promise<ShowcasePublishResult> {
  const bytes = await readFile(imagePath);
  if (bytes.length > 10 * 1024 * 1024) {
    throw new CliError("Showcase image exceeds the 10 MB upload limit.");
  }
  const mimeType = imageMimeType(fileName);
  const sourceReference = showcaseSourceReference(bytes, metadata);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
  form.append("metadata", JSON.stringify({ ...metadata, sourceReference }));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    const response = await runtime.fetchImpl(
      `${baseURL.replace(/\/+$/, "")}/integrations/imgasset/showcases`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "user-agent": USER_AGENT
        },
        body: form,
        signal: controller.signal
      }
    );
    const text = await response.text();
    const body = parseJson(text, response.ok);
    if (!response.ok) {
      throw new CliError(`Showcase API HTTP ${response.status}: ${apiMessage(body, text)}`);
    }
    return parsePublishResult(unwrapData(body));
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new CliError(`Showcase upload timed out after ${timeoutSeconds}s.`);
    }
    throw new CliError(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timeout);
  }
}

export function showcaseSourceReference(
  bytes: Uint8Array,
  metadata: Omit<ShowcasePublishMetadata, "sourceReference">
): string {
  const identityMetadata: Partial<typeof metadata> = { ...metadata };
  delete identityMetadata.publish;
  const hash = createHash("sha256")
    .update(bytes)
    .update("\0")
    .update(stableStringify(identityMetadata))
    .digest("hex");
  return `imgasset:sha256:${hash}`;
}

function imageMimeType(fileName: string): string {
  const extension = extname(fileName).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".png") return "image/png";
  if (extension === ".webp") return "image/webp";
  throw new CliError("Showcase images must use a .jpg, .jpeg, .png, or .webp extension.");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseJson(text: string, required: boolean): unknown {
  try {
    return JSON.parse(text);
  } catch {
    if (!required) return null;
    throw new CliError("Showcase API response is not valid JSON.");
  }
}

function unwrapData(value: unknown): unknown {
  if (value && typeof value === "object" && "data" in value) {
    return (value as { data: unknown }).data;
  }
  return value;
}

function apiMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && typeof (body as { message?: unknown }).message === "string") {
    return (body as { message: string }).message;
  }
  return fallback || "request failed";
}

function parsePublishResult(value: unknown): ShowcasePublishResult {
  if (!value || typeof value !== "object") {
    throw new CliError("Showcase API response does not contain a publish result.");
  }
  const result = value as Partial<ShowcasePublishResult>;
  const item = result.item;
  if (
    typeof result.created !== "boolean" ||
    !item ||
    typeof item.code !== "string" ||
    typeof item.title !== "string" ||
    typeof item.imageUrl !== "string" ||
    (item.status !== "draft" && item.status !== "published" && item.status !== "archived")
  ) {
    throw new CliError("Showcase API response does not contain a valid publish result.");
  }
  return result as ShowcasePublishResult;
}
