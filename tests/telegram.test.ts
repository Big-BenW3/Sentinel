import { describe, expect, it } from "vitest";
import { FakeTelegram, parseCommand } from "../src/telegram";
import { handleUpdate } from "../src/handlers";
import { GitHubClient, createAppJwt } from "../src/github";
import { canTransition, shouldNotify } from "../src/state";
import { FakeD1, FakeKV } from "./fakes";
import type { Env } from "../src/types";

function makeEnv(): Env {
  return { DB: new FakeD1(), VAULT: new FakeKV(), VAULT_KEY: "test-key", BOT_TOKEN: "t" } as unknown as Env;
}

const msg = (text: string) => ({
  update_id: 1,
  message: { message_id: 5, chat: { id: 99 }, from: { id: 42 }, text },
});

describe("parseCommand", () => {
  it("parses command and args, strips @bot", () => {
    expect(parseCommand("/scan my-app main")).toEqual({ command: "scan", args: ["my-app", "main"] });
    expect(parseCommand("/help@SentinelBot")).toEqual({ command: "help", args: [] });
    expect(parseCommand("hello")).toBeNull();
  });
});

describe("handlers", () => {
  it("/start replies with GitHub install button", async () => {
    const env = makeEnv();
    const telegram = new FakeTelegram();
    await handleUpdate(env, msg("/start"), { telegram, github: new GitHubClient() });
    expect(telegram.sent.at(-1)?.text).toContain("Welcome to Sentinel");
  });

  it("/scan with injected repo list dispatches a scan", async () => {
    const env = makeEnv();
    const telegram = new FakeTelegram();
    const dispatched: unknown[] = [];
    const listRepos = async () => [{
      full_name: "me/my-app", name: "my-app", owner: { login: "me" }, default_branch: "main", html_url: "https://x",
    }];
    // Seed installation id via repos listing path: user has no installation yet, so use owner/name form
    await handleUpdate(env, msg("/scan me/my-app main"), {
      telegram, github: new GitHubClient(),
      listRepos: listRepos as never,
      dispatch: async (c) => { dispatched.push(c); },
    });
    expect(dispatched.length).toBe(1);
    expect((dispatched[0] as { repoFull: string }).repoFull).toBe("me/my-app");
    expect(telegram.sent.some((s) => s.text.includes("[1/4]"))).toBe(true);
  });

  it("/auth captures credentials, deletes message, stores encrypted", async () => {
    const env = makeEnv();
    const telegram = new FakeTelegram();
    const deps = { telegram, github: new GitHubClient(), dispatch: async () => {} };
    await handleUpdate(env, msg("/auth me/my-app"), deps);
    await handleUpdate(env, msg("password=hunter2\nSTRIPE_TEST_KEY=sk_test_1"), deps);
    expect(telegram.deleted).toEqual([{ chatId: 99, messageId: 5 }]);
    const { Vault } = await import("../src/vault");
    const vault = new Vault(env.VAULT, "test-key");
    expect(await vault.get(42, "me/my-app")).toEqual({ password: "hunter2", STRIPE_TEST_KEY: "sk_test_1" });
  });

  it("/quiet toggles and /watchlist lists", async () => {
    const env = makeEnv();
    const telegram = new FakeTelegram();
    const deps = { telegram, github: new GitHubClient(), dispatch: async () => {} };
    await handleUpdate(env, msg("/quiet off"), deps);
    expect(telegram.sent.at(-1)?.text).toContain("OFF");
    await handleUpdate(env, msg("/watch me/app"), deps);
    await handleUpdate(env, msg("/watchlist"), deps);
    expect(telegram.sent.at(-1)?.text).toContain("me/app");
  });
});

describe("state machine + quiet gating", () => {
  it("allows pipeline transitions, blocks illegal ones", () => {
    expect(canTransition("queued", "running")).toBe(true);
    expect(canTransition("running", "needs_creds")).toBe(true);
    expect(canTransition("needs_creds", "running")).toBe(true);
    expect(canTransition("clean", "running")).toBe(false);
    expect(canTransition("queued", "clean")).toBe(false);
  });
  it("quiet manual-vs-autopilot notification rules", () => {
    expect(shouldNotify(true, "clean", false)).toBe(false);
    expect(shouldNotify(true, "issues", false)).toBe(true);
    expect(shouldNotify(true, "clean", true)).toBe(true);
    expect(shouldNotify(false, "clean", false)).toBe(true);
  });
});

describe("GitHub App JWT", () => {
  it("builds header.payload.signature with injected signer", async () => {
    const jwt = await createAppJwt("123", async (input) => `sig:${input.length}`, 1_700_000_000);
    const parts = jwt.split(".");
    expect(parts.length).toBe(3);
    const payload = JSON.parse(atob(parts[1].replaceAll("-", "+").replaceAll("_", "/")));
    expect(payload.iss).toBe("123");
    expect(payload.exp - payload.iat).toBe(600 - 60 + 60);
  });
});
