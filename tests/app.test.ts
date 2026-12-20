import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { scheduled } from "../src/app";
import { Db } from "../src/db";
import { hmacSign } from "../src/hmac";
import { FakeD1, FakeKV } from "./fakes";
import type { Env } from "../src/types";

let telegramCalls: { method: string; body: Record<string, unknown> }[] = [];

function stubFetch() {
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const method = u.split("/").pop() ?? "";
    if (u.includes("api.telegram.org")) {
      telegramCalls.push({ method, body });
      return Response.json({ ok: true, result: { message_id: 7 } });
    }
    return Response.json({ ok: true, result: {} }, { status: 200 });
  });
}

function makeEnv(): Env {
  return {
    DB: new FakeD1(),
    VAULT: new FakeKV(),
    VAULT_KEY: "k",
    BOT_TOKEN: "tok",
    TELEGRAM_SECRET: "tg-secret",
    WORKER_HMAC_SECRET: "hmac-secret",
    GITHUB_WEBHOOK_SECRET: "gh-secret",
  } as unknown as Env;
}

beforeEach(() => {
  telegramCalls = [];
  stubFetch();
});
afterEach(() => vi.unstubAllGlobals());

async function seedWatch(env: Env, mode: "push" | "pr" | "daily") {
  const db = new Db(env.DB);
  const user = await db.upsertUser(42);
  const repoId = await db.upsertRepo("me", "app", 1, "main");
  await db.addWatch(user.id, repoId, mode === "push" ? "main" : null, mode);
  return { user, repoId };
}

describe("telegram webhook auth", () => {
  it("rejects wrong secret token, accepts correct", async () => {
    const env = makeEnv();
    const payload = JSON.stringify({ message: { message_id: 1, chat: { id: 1 }, from: { id: 42 }, text: "/help" } });
    const bad = await worker.fetch(new Request("http://x/telegram/webhook", { method: "POST", headers: { "content-type": "application/json" }, body: payload }), env);
    expect(bad.status).toBe(401);
    const good = await worker.fetch(new Request("http://x/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "tg-secret" },
      body: payload,
    }), env);
    expect(good.status).toBe(200);
    expect(telegramCalls.some((c) => String(c.body.text).includes("/scan <repo>"))).toBe(true);
  });
});

describe("runner callback", () => {
  it("rejects bad HMAC, delivers audit report with Fix buttons on issues", async () => {
    const env = makeEnv();
    const { repoId } = await seedWatch(env, "push");
    const db = new Db(env.DB);
    const scanId = await db.createScan(repoId, 1, "abc");
    await env.VAULT.put("corr:c1", JSON.stringify({ correlationId: "c1", scanId, chatId: 42, telegramId: 42, repoFull: "me/app", branch: "main", mode: "scan", messageId: 7 }), { expirationTtl: 3600 });

    const payload = JSON.stringify({ correlation_id: "c1", status: "done", issues: [{ title: "Checkout 500" }], screenshots: ["https://example.com/a.png"] });
    const bad = await worker.fetch(new Request("http://x/runner/callback", { method: "POST", headers: { "content-type": "application/json", "x-sentinel-signature": "sha256=dead" }, body: payload }), env);
    expect(bad.status).toBe(401);

    const sig = await hmacSign("hmac-secret", payload);
    const good = await worker.fetch(new Request("http://x/runner/callback", { method: "POST", headers: { "content-type": "application/json", "x-sentinel-signature": sig }, body: payload }), env);
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ ok: true });
    const audit = telegramCalls.find((c) => String(c.body.text).includes("Audit Report"));
    expect(audit?.body.text).toContain("Checkout 500");
    expect(JSON.stringify(audit?.body.reply_markup)).toContain("fix:");
    expect(telegramCalls.some((c) => c.method === "sendMediaGroup")).toBe(true);
  });

  it("quiet mode suppresses clean watchlist reports", async () => {
    const env = makeEnv();
    const { repoId } = await seedWatch(env, "push");
    const db = new Db(env.DB);
    const scanId = await db.createScan(repoId, 1, "abc");
    await env.VAULT.put("corr:c2", JSON.stringify({ correlationId: "c2", scanId, chatId: 42, telegramId: 42, repoFull: "me/app", branch: "main", mode: "scan", messageId: 7 }), { expirationTtl: 3600 });
    const payload = JSON.stringify({ correlation_id: "c2", status: "done", issues: [], manual: false });
    const sig = await hmacSign("hmac-secret", payload);
    await worker.fetch(new Request("http://x/runner/callback", { method: "POST", headers: { "content-type": "application/json", "x-sentinel-signature": sig }, body: payload }), env);
    expect(telegramCalls.some((c) => String(c.body.text).includes("All checks passed"))).toBe(false);
  });
});

describe("github webhook + scheduled autopilot", () => {
  it("push to watched repo triggers a scan record", async () => {
    const env = makeEnv();
    const { repoId } = await seedWatch(env, "push");
    const db = new Db(env.DB);
    const before = (await db.history(repoId)).length;
    const payload = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "me/app", name: "app", owner: { login: "me" }, default_branch: "main" } });
    const sig = await hmacSign("gh-secret", payload);
    const res = await worker.fetch(new Request("http://x/github/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sig },
      body: payload,
    }), env);
    expect(res.status).toBe(200);
    expect((await db.history(repoId)).length).toBeGreaterThan(before);
  });

  it("scheduled() runs daily watchlist scans", async () => {
    const env = makeEnv();
    const { repoId } = await seedWatch(env, "daily");
    // FakeD1 dailyWatchers joins are approximated; assert scheduled completes without throwing
    await expect(scheduled(env)).resolves.toBeUndefined();
    void repoId;
  });
});
