import { describe, expect, it } from "vitest";
import { Vault, VAULT_TTL_SECONDS } from "../src/vault";
import { hmacSign, hmacVerify } from "../src/hmac";
import type { KVNamespaceLike } from "../src/types";

class FakeKV implements KVNamespaceLike {
  store = new Map<string, string>();
  ttls = new Map<string, number>();
  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number }) {
    this.store.set(key, value);
    if (opts?.expirationTtl) this.ttls.set(key, opts.expirationTtl);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list(opts?: { prefix?: string }) {
    const prefix = opts?.prefix ?? "";
    return { keys: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
  }
}

describe("Vault AES-GCM", () => {
  it("round-trips and never stores plaintext", async () => {
    const kv = new FakeKV();
    const vault = new Vault(kv, "test-secret");
    await vault.put(42, "org/my-app", { password: "hunter2", stripe: "sk_test_x" });
    const raw = [...kv.store.values()][0];
    expect(raw).not.toContain("hunter2");
    expect(await vault.get(42, "org/my-app")).toEqual({ password: "hunter2", stripe: "sk_test_x" });
    expect(kv.ttls.get("vault:42:org/my-app")).toBe(VAULT_TTL_SECONDS);
  });

  it("returns null for wrong key / missing entry and wipes", async () => {
    const kv = new FakeKV();
    const vault = new Vault(kv, "secret-a");
    await vault.put(1, "a/b", { token: "t" });
    expect(await new Vault(kv, "secret-b").get(1, "a/b")).toBeNull();
    expect(await vault.get(1, "missing")).toBeNull();
    expect(await vault.wipe(1)).toBe(1);
    expect(await vault.get(1, "a/b")).toBeNull();
  });
});

describe("HMAC", () => {
  it("signs and verifies; rejects tampered body/header", async () => {
    const body = '{"ok":true}';
    const sig = await hmacSign("s3cret", body);
    expect(sig.startsWith("sha256=")).toBe(true);
    expect(await hmacVerify("s3cret", body, sig)).toBe(true);
    expect(await hmacVerify("s3cret", body + "x", sig)).toBe(false);
    expect(await hmacVerify("wrong", body, sig)).toBe(false);
    expect(await hmacVerify("s3cret", body, null)).toBe(false);
  });
});
