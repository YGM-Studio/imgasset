import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import type { Runtime } from "./io.js";
import type { PromptJob, ResolvedGenerationOptions } from "./types.js";

export interface ImageGenerationPayload {
  model: string;
  prompt: string;
  size: string;
  quality: string;
  n: number;
  output_format: string;
}

export function imageGenerationPayload(job: PromptJob, options: ResolvedGenerationOptions): ImageGenerationPayload {
  return {
    model: job.model || options.model,
    prompt: job.prompt,
    size: job.size || options.size,
    quality: job.quality || options.quality,
    n: job.n ?? 1,
    output_format: job.outputFormat || options.outputFormat
  };
}

export async function imageEditForm(job: PromptJob, options: ResolvedGenerationOptions, runtime: Runtime): Promise<FormData> {
  const payload = imageGenerationPayload(job, options);
  const form = new FormData();
  form.set("model", payload.model);
  form.set("prompt", payload.prompt);
  form.set("size", payload.size);
  form.set("quality", payload.quality);
  form.set("n", String(payload.n));
  form.set("output_format", payload.output_format);

  for (const image of job.images || []) {
    form.append("image", await fileBlob(resolve(runtime.cwd, image)), basename(image));
  }
  if (job.mask) {
    form.set("mask", await fileBlob(resolve(runtime.cwd, job.mask)), basename(job.mask));
  }
  return form;
}

export function hasReferenceInputs(job: PromptJob): boolean {
  return Boolean((job.images && job.images.length > 0) || job.mask);
}

async function fileBlob(path: string): Promise<Blob> {
  return new Blob([await readFile(path)], { type: mimeType(path) });
}

function mimeType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".png":
    default:
      return "image/png";
  }
}
