import { Hono } from "hono";
import type { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.text("ok"));

export default {
  fetch: app.fetch,
  // Scheduled handler is wired in Phase 4 (cron: daily scans, vault sweep).
  async scheduled() {},
};
