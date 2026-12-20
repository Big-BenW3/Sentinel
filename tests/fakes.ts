import type { D1DatabaseLike, D1Prepared, KVNamespaceLike } from "../src/types";

interface Row {
  [k: string]: unknown;
}

class Stmt implements D1Prepared {
  private binds: unknown[] = [];
  constructor(
    private db: FakeD1,
    private sql: string,
  ) {}
  bind(...v: unknown[]) {
    this.binds = v;
    return this;
  }
  private table(name: string): Row[] {
    return this.db.tables[name] ?? (this.db.tables[name] = []);
  }
  private nextId(name: string) {
    return this.table(name).length + 1;
  }
  async first<T>(): Promise<T | null> {
    const rows = await this.all<T>();
    return (rows.results[0] ?? null) as T | null;
  }
  async all<T = Row>() {
    const s = this.sql.replace(/\s+/g, " ").toLowerCase();
    const [a, b] = this.binds;
    let results: Row[] = [];
    if (s.includes("from users where telegram_id")) results = this.table("users").filter((r) => r.telegram_id === a);
    else if (s.includes("from repos where owner")) results = this.table("repos").filter((r) => r.owner === a && r.name === b);
    else if (s.includes("from watchlist"))
      results = this.table("watchlist")
        .filter((w) => (s.includes("w.user_id = ?") ? w.user_id === a : w.repo_id === a))
        .map((w) => ({ ...w, ...(this.table("repos").find((r) => r.id === w.repo_id) ?? {}), telegram_id: this.table("users").find((u) => u.id === w.user_id)?.telegram_id, quiet: this.table("users").find((u) => u.id === w.user_id)?.quiet ?? 1 }));
    else if (s.includes("from scans where repo_id = ? order by id desc")) results = this.table("scans").filter((r) => r.repo_id === a);
    else if (s.includes("from scans where user_id")) results = this.table("scans").filter((r) => r.user_id === a);
    else if (s.includes("from scans where status in")) results = this.table("scans").filter((r) => ["queued", "running"].includes(String(r.status)));
    else if (s.includes("from scans where id")) results = this.table("scans").filter((r) => r.id === a);
    else if (s.includes("from scans")) results = this.table("scans");
    else if (s.includes("select id from scans")) results = [...this.table("scans")].sort((x, y) => Number(y.id) - Number(x.id)).slice(0, 1);
    else if (s.includes("select id from repos")) results = this.table("repos").filter((r) => r.owner === a && r.name === b);
    else if (s.includes("where w.mode = 'daily'")) results = [];
    return { results: results as T[] };
  }
  async run() {
    const s = this.sql.replace(/\s+/g, " ").toLowerCase();
    const [a, b, c, d] = this.binds;
    if (s.startsWith("insert into users")) {
      if (!this.table("users").some((r) => r.telegram_id === a))
        this.table("users").push({ id: this.nextId("users"), telegram_id: a, github_login: null, github_installation_id: null, quiet: 1 });
    } else if (s.startsWith("update users set quiet")) {
      const u = this.table("users").find((r) => r.telegram_id === b);
      if (u) u.quiet = a;
    } else if (s.startsWith("insert into repos")) {
      const ex = this.table("repos").find((r) => r.owner === a && r.name === b);
      if (ex) ex.installation_id = c;
      else this.table("repos").push({ id: this.nextId("repos"), owner: a, name: b, installation_id: c, default_branch: d });
    } else if (s.startsWith("insert into watchlist")) {
      const ex = this.table("watchlist").find((r) => r.user_id === a && r.repo_id === b && r.branch === c);
      if (ex) ex.mode = d;
      else this.table("watchlist").push({ id: this.nextId("watchlist"), user_id: a, repo_id: b, branch: c, mode: d });
    } else if (s.startsWith("delete from watchlist")) {
      this.db.tables.watchlist = this.table("watchlist").filter((r) => !(r.user_id === a && r.repo_id === b));
    } else if (s.startsWith("insert into scans")) {
      this.table("scans").push({ id: this.nextId("scans"), repo_id: a, user_id: b, sha: c, status: "queued", report_json: null, created_at: "now" });
    } else if (s.startsWith("update scans set status")) {
      const row = this.table("scans").find((r) => r.id === (s.includes("report_json") ? c : b));
      if (row) { row.status = a; if (s.includes("report_json")) row.report_json = b; }
    } else if (s.startsWith("insert into rules")) {
      this.table("rules").push({ id: this.nextId("rules"), repo_id: a, type: b, config_json: c });
    } else if (s.startsWith("insert into mocks")) {
      this.table("mocks").push({ id: this.nextId("mocks"), repo_id: a, name: b, body_json: c, expires_at: d });
    } else if (s.startsWith("insert into prs")) {
      const ex = this.table("prs").find((r) => r.repo_id === a && r.number === b);
      if (ex) ex.state = d;
      else this.table("prs").push({ id: this.nextId("prs"), repo_id: a, number: b, head_sha: c, base_sha: d, state: "open" });
    }
    return { success: true, meta: { changes: 1 } };
  }
}

export class FakeD1 implements D1DatabaseLike {
  tables: Record<string, Row[]> = {};
  prepare(sql: string): D1Prepared {
    return new Stmt(this, sql);
  }
}

export class FakeKV implements KVNamespaceLike {
  store = new Map<string, string>();
  async get(key: string, type?: "json" | "text") {
    const v = this.store.get(key) ?? null;
    if (v === null) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list(opts?: { prefix?: string }) {
    const prefix = opts?.prefix ?? "";
    return { keys: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
  }
}
