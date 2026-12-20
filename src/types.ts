/** Minimal structural types for Cloudflare bindings (keeps unit tests DB/KV-free). */

export interface D1Prepared {
  bind: (...values: unknown[]) => D1Prepared;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
  run: () => Promise<{ success: boolean; meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare: (query: string) => D1Prepared;
}

export interface KVNamespaceLike {
  get: (key: string, type?: "json" | "text") => Promise<unknown>;
  put: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>;
  delete: (key: string) => Promise<void>;
  list?: (options?: { prefix?: string }) => Promise<{ keys: { name: string }[] }>;
}

export interface Env {
  DB: D1DatabaseLike;
  VAULT: KVNamespaceLike;
  BOT_TOKEN?: string;
  TELEGRAM_SECRET?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PEM?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  WORKER_HMAC_SECRET?: string;
  VAULT_KEY?: string;
  RUNNER_REPO?: string;
  RUNNER_WORKFLOW?: string;
  RUNNER_INSTALLATION_ID?: string;
  GITHUB_APP_SLUG?: string;
  AI?: {
    run: (model: string, inputs: Record<string, unknown>) => Promise<{ text?: string }>;
  };
}

export type ScanStatus =
  | "queued"
  | "running"
  | "needs_creds"
  | "clean"
  | "issues"
  | "fixed"
  | "failed"
  | "cancelled";

export interface ScanRecord {
  id: number;
  repo_id: number;
  sha: string;
  status: ScanStatus;
  report_json: string | null;
  created_at: string;
}

export type WatchMode = "push" | "pr" | "daily";
