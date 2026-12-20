import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";

const env = {} as Env;

describe("GET /healthz", () => {
  it("returns ok", async () => {
    const res = await worker.fetch(new Request("http://x/healthz"), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});
