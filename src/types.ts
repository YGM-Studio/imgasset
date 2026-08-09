export interface Profile {
  baseURL?: string;
  model?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  transport?: ImageTransport;
  proxy?: string;
  timeoutSeconds?: number;
  taskTimeoutSeconds?: number;
  retries?: number;
}

export type ImageTransport = "sync" | "async";

export type PlannerProvider = "openai" | "deepseek";

export interface PlannerProfile {
  provider: PlannerProvider;
  baseURL?: string;
  model?: string;
  proxy?: string;
  timeoutSeconds?: number;
  retries?: number;
}

export interface ShowcaseProfile {
  baseURL: string;
  timeoutSeconds?: number;
}

export interface AppConfig {
  defaultProfile?: string;
  profiles: Record<string, Profile>;
  defaultPlanner?: string;
  planners: Record<string, PlannerProfile>;
  defaultShowcase?: string;
  showcases: Record<string, ShowcaseProfile>;
}

export interface SecretConfig {
  profiles: Record<string, { apiKey: string }>;
  planners: Record<string, { apiKey: string }>;
  showcases: Record<string, { token: string }>;
}

export type ShowcaseContentType = "decorative" | "prompt_example" | "template_example";
export type ShowcaseActionType = "none" | "paint" | "template";
export type ShowcaseSlot =
  | "web.home.hero"
  | "web.home.inspiration"
  | "wechat.home.hero"
  | "wechat.home.inspiration"
  | "alipay.home.hero"
  | "alipay.home.inspiration";

export interface ShowcasePublishMetadata {
  title: string;
  summary?: string;
  altText: string;
  contentType: ShowcaseContentType;
  sourceReference: string;
  publicPrompt?: string;
  actionType?: ShowcaseActionType;
  actionTarget?: string;
  generationMeta?: Record<string, string>;
  tags?: string[];
  placements: Array<{
    slot: ShowcaseSlot;
    order: number;
    objectPosition?: string;
  }>;
  imageWidth?: number;
  imageHeight?: number;
  publish: boolean;
}

export interface ShowcasePublishResult {
  created: boolean;
  item: {
    code: string;
    title: string;
    imageUrl: string;
    status: "draft" | "published" | "archived";
  };
}

export interface CompressConfig {
  format?: string;
  background?: string;
  suffix?: string;
  recursive?: boolean;
}

export interface ProjectConfig {
  profile?: string;
  rawDir?: string;
  publishDir?: string;
  generation?: Profile;
  compress?: CompressConfig;
}

export interface PromptJob {
  out: string;
  prompt: string;
  images?: string[];
  mask?: string;
  model?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  n?: number;
}

export interface ResolvedGenerationOptions {
  profileName: string;
  baseURL: string;
  model: string;
  size: string;
  quality: string;
  outputFormat: string;
  transport: ImageTransport;
  proxy?: string;
  timeoutSeconds: number;
  taskTimeoutSeconds: number;
  retries: number;
  apiKey: string;
  rawDir: string;
  skipExisting: boolean;
  force: boolean;
}

export interface GeneratedImageResult {
  out: string;
  rawPath: string;
  status: "generated" | "skipped";
  durationMs: number;
}

export const DEFAULT_PROFILE: Required<Omit<Profile, "proxy">> = {
  baseURL: "https://api.openai.com/v1",
  model: "gpt-image-2",
  size: "1536x1024",
  quality: "medium",
  outputFormat: "png",
  transport: "sync",
  timeoutSeconds: 360,
  taskTimeoutSeconds: 1920,
  retries: 2
};

export const DEFAULT_PLANNER_PROFILES: Record<PlannerProvider, Required<Omit<PlannerProfile, "proxy">>> = {
  openai: {
    provider: "openai",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-5.5",
    timeoutSeconds: 120,
    retries: 2
  },
  deepseek: {
    provider: "deepseek",
    baseURL: "https://api.deepseek.com",
    model: "deepseek-v4-flash",
    timeoutSeconds: 120,
    retries: 2
  }
};
