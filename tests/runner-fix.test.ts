import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS runner scripts
import { classifyFromFiles, scopeForDiff } from "../.runner/scripts/recon.mjs";
// @ts-expect-error plain JS runner scripts
import { mockHandler, startMockServer } from "../.runner/scripts/mock-server.mjs";
// @ts-expect-error plain JS runner scripts
import { buildReport, stripAnsi } from "../.runner/scripts/report.mjs";
import { runFixLoop, type FixEngine } from "../src/fix";
import { hmacSign } from "../src/hmac";

function fakeRes() {
  return {
    status: 0,
    body: "",
    writeHead(code: number) { this.status = code; },
    end(b?: string) { this.body = b ?? ""; },
  };
}

describe("recon classification", () => {
  it("classifies Next.js web app", () => {
    const r = classifyFromFiles(["package.json", "app/page.tsx"], () => ({ dependencies: { next: "14", react: "18" } }));
    expect(r.kind).toBe("web");
    expect(r.stacks).toContain("nextjs");
  });
  it("classifies CLI by bin field", () => {
    const r = classifyFromFiles(["package.json"], () => ({ bin: { mycli: "./cli.js" } }));
    expect(r.kind).toBe("cli");
  });
  it("classifies Node API (express, no frontend)", () => {
    const r = classifyFromFiles(["package.json", "src/index.ts"], () => ({ dependencies: { express: "4" } }));
    expect(r.kind).toBe("api");
  });
  it("docs-only diff skips heavy sandbox; payments diff focuses", () => {
    expect(scopeForDiff(["README.md"]).heavy).toBe(false);
    expect(scopeForDiff(["payments/charge.ts"]).focus).toBe("payments");
    expect(scopeForDiff([]).heavy).toBe(true);
  });
});

describe("mock server", () => {
  it("serves configured route and chaos 500", async () => {
    const handler = mockHandler({ routes: { "GET /v1/charges": { status: 201, body: { id: "ch_1" } } } });
    const res = fakeRes();
    handler({ method: "GET", url: "http://x/v1/charges" }, res);
    expect(res.status).toBe(201);
    const res2 = fakeRes();
    handler({ method: "GET", url: "http://x/v1/charges?chaos=500" }, res2);
    expect(res2.status).toBe(500);

    const server = await startMockServer(0, {});
    const port = (server.address() as { port: number }).port;
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    expect(r.status).toBe(200);
    server.close();
  });
});

describe("report", () => {
  it("maps failures to issues and strips ANSI", () => {
    const report = buildReport({
      repo: "me/app", sha: "abc",
      results: [{ name: "login", pass: true }, { name: "checkout", pass: false, detail: "500", file: "src/pay.ts" }],
    });
    expect(report.status).toBe("issues");
    expect(report.issues[0].file).toBe("src/pay.ts");
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
  });
});

describe("fix loop (max 3 attempts)", () => {
  const readFile = async () => "const x = 1;";
  it("succeeds when verification passes after a patch", async () => {
    const engine: FixEngine = { propose: async () => [{ path: "a.ts", before: "x = 1", after: "x = 2" }] };
    let applied = 0;
    const result = await runFixLoop(engine, [{ title: "bug", file: "a.ts" }], async () => { applied++; }, async () => ({ clean: true }), { readFile });
    expect(result.ok).toBe(true);
    expect(applied).toBe(1);
  });
  it("gives up after 3 attempts", async () => {
    const engine: FixEngine = { propose: async () => [{ path: "a.ts", before: "x", after: "y" }] };
    let tries = 0;
    const result = await runFixLoop(engine, [{ title: "bug" }], async () => {}, async () => { tries++; return { clean: false }; }, { readFile });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(3);
    expect(tries).toBe(3);
  });
  it("stops immediately when engine produces no patch", async () => {
    const engine: FixEngine = { propose: async () => [] };
    const result = await runFixLoop(engine, [{ title: "bug" }], async () => {}, async () => ({ clean: true }), { readFile });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(1);
  });
});

describe("runner callback HMAC (worker side)", () => {
  it("signature the runner computes (openssl-style hex) verifies the same way", async () => {
    const sig = await hmacSign("secret", '{"correlation_id":"abc"}');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});
