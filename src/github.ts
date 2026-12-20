import type { KVNamespaceLike } from "./types";

/**
 * GitHub App client: App JWT (RS256) -> installation token (KV-cached).
 * Default signer imports PKCS#8 DER via WebCrypto. GitHub issues PKCS#1 PEMs;
 * convert once with `openssl pkcs8 -topk8 -nocrypt` and store as secret (see spec/HANDOFF.md).
 * Tests inject a fake signer.
 */

export type JwtSigner = (signingInput: string) => Promise<string>;

function b64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function createAppJwt(
  appId: string,
  signer: JwtSigner,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: appId, iat: nowSeconds - 60, exp: nowSeconds + 9 * 60 }));
  const input = `${header}.${payload}`;
  const sig = await signer(input);
  return `${input}.${sig}`;
}

export function pemToSigner(pem: string): JwtSigner {
  const derB64 = pem
    .replaceAll("-----BEGIN PRIVATE KEY-----", "")
    .replaceAll("-----BEGIN RSA PRIVATE KEY-----", "")
    .replaceAll("-----END PRIVATE KEY-----", "")
    .replaceAll("-----END RSA PRIVATE KEY-----", "")
    .replaceAll(/\s+/g, "");
  const der = Uint8Array.from(atob(derB64), (c) => c.charCodeAt(0));
  return async (signingInput: string) => {
    const key = await crypto.subtle.importKey(
      "pkcs8",
      der as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput));
    return b64url(sig);
  };
}

export interface GitHubRepo {
  full_name: string;
  name: string;
  owner: { login: string };
  default_branch: string;
  html_url: string;
}

export class GitHubClient {
  constructor(
    private fetchFn: typeof fetch = fetch,
    private tokenProvider?: () => Promise<string>,
  ) {}

  async api<T = unknown>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    const t = token ?? (this.tokenProvider ? await this.tokenProvider() : "");
    const res = await this.fetchFn(`https://api.github.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${t}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path} failed: ${res.status} ${await res.text().catch(() => "")}`);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async createInstallationToken(appId: string, pem: string, installationId: number): Promise<string> {
    const jwt = await createAppJwt(appId, pemToSigner(pem));
    const res = await this.api<{ token: string }>(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      undefined,
      jwt,
    );
    return res.token;
  }

  async installationToken(
    kv: KVNamespaceLike,
    appId: string | undefined,
    pem: string | undefined,
    installationId: number,
  ): Promise<string> {
    if (!appId || !pem) throw new Error("GitHub App not configured (GITHUB_APP_ID/GITHUB_APP_PEM)");
    const cacheKey = `gh:token:${installationId}`;
    const cached = (await kv.get(cacheKey, "json")) as { token: string; expiresAt: number } | null;
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const token = await this.createInstallationToken(appId, pem, installationId);
    await kv.put(cacheKey, JSON.stringify({ token, expiresAt: Date.now() + 50 * 60 * 1000 }), {
      expirationTtl: 55 * 60,
    });
    return token;
  }

  async listInstallationRepos(token: string): Promise<GitHubRepo[]> {
    const res = await this.api<{ repositories: GitHubRepo[] }>("GET", "/installation/repositories", undefined, token);
    return res.repositories ?? [];
  }

  async listUserInstallationRepos(appId: string, pem: string, installationId: number, kv: KVNamespaceLike) {
    const token = await this.installationToken(kv, appId, pem, installationId);
    return this.listInstallationRepos(token);
  }

  async getRefSha(fullName: string, branch: string, token: string): Promise<string> {
    const res = await this.api<{ object: { sha: string } }>(
      "GET",
      `/repos/${fullName}/git/ref/heads/${branch}`,
      undefined,
      token,
    );
    return res.object.sha;
  }

  async dispatchWorkflow(
    runnerRepo: string,
    workflow: string,
    ref: string,
    inputs: Record<string, string>,
    token: string,
  ): Promise<void> {
    await this.api("POST", `/repos/${runnerRepo}/actions/workflows/${workflow}/dispatches`, { ref, inputs }, token);
  }

  async cancelWorkflowRun(runnerRepo: string, runId: number, token: string): Promise<void> {
    await this.api("POST", `/repos/${runnerRepo}/actions/runs/${runId}/cancel`, undefined, token);
  }

  async createRef(fullName: string, ref: string, sha: string, token: string): Promise<void> {
    await this.api("POST", `/repos/${fullName}/git/refs`, { ref, sha }, token);
  }

  async getFileContent(fullName: string, path: string, ref: string, token: string): Promise<{ content: string; sha: string } | null> {
    try {
      return await this.api("GET", `/repos/${fullName}/contents/${path}?ref=${encodeURIComponent(ref)}`, undefined, token);
    } catch {
      return null;
    }
  }

  async updateFileContent(fullName: string, path: string, branch: string, body: { message: string; content: string; sha: string }, token: string): Promise<void> {
    await this.api("PUT", `/repos/${fullName}/contents/${path}`, { ...body, branch }, token);
  }

  async createPullRequest(
    fullName: string,
    title: string,
    head: string,
    base: string,
    body: string,
    token: string,
  ): Promise<{ number: number; html_url: string }> {
    return this.api("POST", `/repos/${fullName}/pulls`, { title, head, base, body }, token);
  }

  async mergePullRequest(fullName: string, number: number, token: string): Promise<void> {
    await this.api("PUT", `/repos/${fullName}/pulls/${number}/merge`, { merge_method: "merge" }, token);
  }

  async closePullRequest(fullName: string, number: number, token: string): Promise<void> {
    await this.api("PATCH", `/repos/${fullName}/pulls/${number}`, { state: "closed" }, token);
  }
}
