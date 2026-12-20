import type { D1DatabaseLike, ScanStatus, WatchMode } from "./types";

export interface UserRow {
  id: number;
  telegram_id: number;
  github_login: string | null;
  github_installation_id: number | null;
  quiet: number;
}

export class Db {
  constructor(private db: D1DatabaseLike) {}

  async upsertUser(telegramId: number): Promise<UserRow> {
    await this.db
      .prepare(
        `INSERT INTO users(telegram_id) VALUES(?)
         ON CONFLICT(telegram_id) DO NOTHING`,
      )
      .bind(telegramId)
      .run();
    return this.db
      .prepare("SELECT * FROM users WHERE telegram_id = ?")
      .bind(telegramId)
      .first<UserRow>() as Promise<UserRow>;
  }

  async getUser(telegramId: number): Promise<UserRow | null> {
    return this.db
      .prepare("SELECT * FROM users WHERE telegram_id = ?")
      .bind(telegramId)
      .first<UserRow>();
  }

  async setQuiet(telegramId: number, on: boolean): Promise<void> {
    await this.db.prepare("UPDATE users SET quiet = ? WHERE telegram_id = ?").bind(on ? 1 : 0, telegramId).run();
  }

  async upsertRepo(owner: string, name: string, installationId: number | null, defaultBranch = "main"): Promise<number> {
    await this.db
      .prepare(
        `INSERT INTO repos(owner, name, installation_id, default_branch) VALUES(?,?,?,?)
         ON CONFLICT(owner, name) DO UPDATE SET installation_id = excluded.installation_id`,
      )
      .bind(owner, name, installationId, defaultBranch)
      .run();
    const row = await this.db
      .prepare("SELECT id FROM repos WHERE owner = ? AND name = ?")
      .bind(owner, name)
      .first<{ id: number }>();
    return row!.id;
  }

  async findRepo(owner: string, name: string) {
    return this.db
      .prepare("SELECT * FROM repos WHERE owner = ? AND name = ?")
      .bind(owner, name)
      .first<RepoRow>();
  }

  async addWatch(userId: number, repoId: number, branch: string | null, mode: WatchMode): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO watchlist(user_id, repo_id, branch, mode) VALUES(?,?,?,?)
         ON CONFLICT(user_id, repo_id, branch) DO UPDATE SET mode = excluded.mode`,
      )
      .bind(userId, repoId, branch, mode)
      .run();
  }

  async removeWatch(userId: number, repoId: number): Promise<void> {
    await this.db.prepare("DELETE FROM watchlist WHERE user_id = ? AND repo_id = ?").bind(userId, repoId).run();
  }

  async listWatch(userId: number) {
    const { results } = await this.db
      .prepare(
        `SELECT w.*, r.owner, r.name FROM watchlist w JOIN repos r ON r.id = w.repo_id WHERE w.user_id = ?`,
      )
      .bind(userId)
      .all();
    return results;
  }

  /** All watchlist rows for a repo (used by GitHub webhook fan-out). */
  async watchersForRepo(repoId: number) {
    const { results } = await this.db
      .prepare(
        `SELECT w.*, u.telegram_id, u.quiet FROM watchlist w
         JOIN users u ON u.id = w.user_id WHERE w.repo_id = ?`,
      )
      .bind(repoId)
      .all();
    return results as unknown as WatchRow[];
  }

  async dailyWatchers() {
    const { results } = await this.db
      .prepare(
        `SELECT w.*, u.telegram_id, u.quiet, r.owner, r.name, r.default_branch
         FROM watchlist w JOIN users u ON u.id = w.user_id JOIN repos r ON r.id = w.repo_id
         WHERE w.mode = 'daily'`,
      )
      .all();
    return results as unknown as WatchRow[];
  }

  async createScan(repoId: number, userId: number | null, sha: string | null): Promise<number> {
    const res = await this.db
      .prepare("INSERT INTO scans(repo_id, user_id, sha, status) VALUES(?,?,?,'queued')")
      .bind(repoId, userId, sha)
      .run();
    void res;
    const row = await this.db
      .prepare("SELECT id FROM scans WHERE repo_id = ? ORDER BY id DESC LIMIT 1")
      .bind(repoId)
      .first<{ id: number }>();
    return row!.id;
  }

  async setScanStatus(scanId: number, status: ScanStatus, report?: unknown): Promise<void> {
    if (report !== undefined) {
      await this.db
        .prepare("UPDATE scans SET status = ?, report_json = ? WHERE id = ?")
        .bind(status, JSON.stringify(report), scanId)
        .run();
    } else {
      await this.db.prepare("UPDATE scans SET status = ? WHERE id = ?").bind(status, scanId).run();
    }
  }

  async getScan(scanId: number) {
    return this.db.prepare("SELECT * FROM scans WHERE id = ?").bind(scanId).first<ScanRow>();
  }

  async history(repoId?: number, userId?: number, limit = 10) {
    if (repoId !== undefined) {
      const { results } = await this.db
        .prepare("SELECT * FROM scans WHERE repo_id = ? ORDER BY id DESC LIMIT ?")
        .bind(repoId, limit)
        .all();
      return results;
    }
    if (userId !== undefined) {
      const { results } = await this.db
        .prepare("SELECT * FROM scans WHERE user_id = ? ORDER BY id DESC LIMIT ?")
        .bind(userId, limit)
        .all();
      return results;
    }
    const { results } = await this.db
      .prepare("SELECT * FROM scans ORDER BY id DESC LIMIT ?")
      .bind(limit)
      .all();
    return results;
  }

  async runningScans() {
    const { results } = await this.db
      .prepare("SELECT * FROM scans WHERE status IN ('queued','running') ORDER BY id ASC")
      .all();
    return results;
  }

  async setRule(repoId: number, type: string, config: unknown): Promise<void> {
    await this.db
      .prepare("INSERT INTO rules(repo_id, type, config_json) VALUES(?,?,?)")
      .bind(repoId, type, JSON.stringify(config))
      .run();
  }

  async setMock(repoId: number, name: string, body: unknown, expiresAt: string | null): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO mocks(repo_id, name, body_json, expires_at) VALUES(?,?,?,?)
         ON CONFLICT(repo_id, name) DO UPDATE SET body_json = excluded.body_json, expires_at = excluded.expires_at`,
      )
      .bind(repoId, name, JSON.stringify(body), expiresAt)
      .run();
  }

  async upsertPr(repoId: number, number: number, headSha: string | null, baseSha: string | null, state = "open"): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO prs(repo_id, number, head_sha, base_sha, state) VALUES(?,?,?,?,?)
         ON CONFLICT(repo_id, number) DO UPDATE SET state = excluded.state`,
      )
      .bind(repoId, number, headSha, baseSha, state)
      .run();
  }
}

export interface RepoRow {
  id: number;
  owner: string;
  name: string;
  installation_id: number | null;
  default_branch: string;
}

export interface ScanRow {
  id: number;
  repo_id: number;
  user_id: number | null;
  sha: string | null;
  status: ScanStatus;
  report_json: string | null;
  created_at: string;
}

export interface WatchRow {
  telegram_id: number;
  quiet: number;
  mode: WatchMode;
  branch: string | null;
  owner?: string;
  name?: string;
  default_branch?: string;
}
