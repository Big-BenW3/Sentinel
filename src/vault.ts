import type { KVNamespaceLike } from "./types";

/**
 * Encrypted credential vault (PRD §3.3, G6).
 * AES-GCM with a key derived from the VAULT_KEY Worker secret (never stored in KV).
 * Values carry a 30-day TTL via KV expirationTtl.
 */

export const VAULT_TTL_SECONDS = 30 * 24 * 60 * 60;

function b64encode(buf: ArrayBuffer | Uint8Array): string {
  let s = "";
  const bytes = new Uint8Array(buf as ArrayBuffer);
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function b64decode(str: string): Uint8Array {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function importKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export class Vault {
  constructor(
    private kv: KVNamespaceLike,
    private secret: string,
  ) {}

  private key(telegramId: number, repo: string): string {
    return `vault:${telegramId}:${repo.toLowerCase()}`;
  }

  async put(telegramId: number, repo: string, credentials: Record<string, string>): Promise<void> {
    const key = await importKey(this.secret);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(JSON.stringify(credentials)),
    );
    const payload = JSON.stringify({ iv: b64encode(iv), data: b64encode(ciphertext), storedAt: Date.now() });
    await this.kv.put(this.key(telegramId, repo), payload, { expirationTtl: VAULT_TTL_SECONDS });
  }

  async get(telegramId: number, repo: string): Promise<Record<string, string> | null> {
    const raw = (await this.kv.get(this.key(telegramId, repo), "text")) as string | null;
    if (!raw) return null;
    try {
      const { iv, data } = JSON.parse(raw) as { iv: string; data: string };
      const key = await importKey(this.secret);
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64decode(iv) as BufferSource },
        key,
        b64decode(data) as BufferSource,
      );
      return JSON.parse(new TextDecoder().decode(plain)) as Record<string, string>;
    } catch {
      return null;
    }
  }

  async wipe(telegramId: number, repo?: string): Promise<number> {
    if (repo) {
      await this.kv.delete(this.key(telegramId, repo));
      return 1;
    }
    if (!this.kv.list) return 0;
    const prefix = `vault:${telegramId}:`;
    const { keys } = await this.kv.list({ prefix });
    for (const k of keys) await this.kv.delete(k.name);
    return keys.length;
  }

  async has(telegramId: number, repo: string): Promise<boolean> {
    return (await this.get(telegramId, repo)) !== null;
  }
}
