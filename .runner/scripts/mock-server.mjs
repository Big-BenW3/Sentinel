#!/usr/bin/env node
/** Lightweight API mock server (PRD §3.4): happy paths + chaos modes. Stdlib only. */
import { createServer } from "node:http";

export function mockHandler(config = {}) {
  // config: { routes: { "GET /v1/charges": {status, body} }, chaos: ["500","timeout","malformed"] }
  return (req, res) => {
    const url = new URL(req.url, "http://x");
    const route = config.routes?.[`${req.method} ${url.pathname}`];
    const chaos = url.searchParams.get("chaos") ?? config.chaos?.[0];

    if (chaos === "timeout") return; // never respond -> client times out
    if (chaos === "500") { res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "chaos 500" })); }
    if (chaos === "malformed") { res.writeHead(200, { "content-type": "application/json" }); return res.end("{not json"); }

    if (route) {
      res.writeHead(route.status ?? 200, { "content-type": "application/json" });
      return res.end(JSON.stringify(route.body ?? { ok: true }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, mocked: true, method: req.method, path: url.pathname }));
  };
}

export function startMockServer(port = 4010, config = {}) {
  const server = createServer(mockHandler(config));
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] ?? 4010);
  const config = process.env.MOCKS_JSON ? JSON.parse(process.env.MOCKS_JSON) : {};
  startMockServer(port, config).then(() => console.log(`mock server on ${port}`));
}
