import type { ScanStatus } from "./types";
import { Db } from "./db";
import type { Env } from "./types";

/**
 * Scan state machine (PRD §3.5 pipeline).
 * queued -> running -> needs_creds            (pre-flight pause, resumable)
 * queued -> running -> clean | issues         (report delivered)
 * issues -> running (fix) -> fixed | issues   (re-test still failing)
 * any queued/running -> cancelled
 */
const TRANSITIONS: Record<ScanStatus, ScanStatus[]> = {
  queued: ["running", "cancelled", "failed"],
  running: ["needs_creds", "clean", "issues", "failed", "cancelled"],
  needs_creds: ["running", "cancelled", "failed"],
  clean: [],
  issues: ["running", "cancelled"],
  fixed: [],
  failed: ["queued"],
  cancelled: [],
};

export function canTransition(from: ScanStatus, to: ScanStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export async function transitionScan(env: Env, scanId: number, to: ScanStatus, report?: unknown): Promise<boolean> {
  const db = new Db(env.DB);
  const scan = await db.getScan(scanId);
  if (!scan) return false;
  if (scan.status === to) return true;
  if (!canTransition(scan.status, to)) return false;
  await db.setScanStatus(scanId, to, report);
  return true;
}

/** Quiet mode (G5): watchlist scans notify only on issues/regressions/needs_creds. */
export function shouldNotify(quiet: boolean, status: ScanStatus, manual: boolean): boolean {
  if (manual) return true;
  if (!quiet) return true;
  return status === "issues" || status === "needs_creds";
}

export const STAGE_LABELS = [
  "Cloning repo & detecting stack",
  "Spinning up services & mocks",
  "Running tests & capturing screenshots",
  "Analyzing logs, network traces & visual layout",
] as const;

export function stageLabel(stage: number, detail?: string): string {
  const label = STAGE_LABELS[Math.min(Math.max(stage, 1), 4) - 1];
  return `[${Math.min(Math.max(stage, 1), 4)}/4] ${label}${detail ? ` (${detail})` : ""}...`;
}
