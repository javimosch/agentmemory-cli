#!/usr/bin/env bun

import { Database } from "bun:sqlite";
import { mkdirSync, existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";

const DATA_DIR = join(homedir(), ".agentmemory");
const DB_PATH = join(DATA_DIR, "memory.db");
mkdirSync(DATA_DIR, { recursive: true });

let outputJson = false;

function json(obj: unknown): void {
  console.log(JSON.stringify(obj, null, 2));
  process.exit(0);
}

function fail(msg: string, code = 1): never {
  if (outputJson) json({ error: msg, ok: false });
  console.error(`error: ${msg}`);
  process.exit(code);
}

function initDb(): Database {
  const db = new Database(DB_PATH);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA synchronous=NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL DEFAULT 'default',
      text TEXT NOT NULL,
      tags TEXT DEFAULT '',
      session_id TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      accessed_at TEXT,
      access_count INTEGER DEFAULT 0,
      importance REAL DEFAULT 0.5
    )
  `);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      text, tags,
      content='memories',
      content_rowid='rowid'
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL DEFAULT 'default',
      summary TEXT DEFAULT '',
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      ended_at TEXT
    )
  `);
  return db;
}

function uuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function now(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function sanitize(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, " ").trim();
}

function cmdSave(db: Database, args: string[]): void {
  let text = "";
  let project = process.env.AGENTMEMORY_PROJECT || "default";
  let tags = process.env.AGENTMEMORY_TAGS || "";
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const t = parseKeyValue(args, i, "--text");
    if (t) { text = t[0]; i = t[1]; continue; }
    const p = parseKeyValue(args, i, "--project");
    if (p) { project = p[0]; i = p[1]; continue; }
    const tg = parseKeyValue(args, i, "--tags");
    if (tg) { tags = tg[0]; i = tg[1]; continue; }
    if (!text && !a.startsWith("-")) text = a;
  }
  if (!text) fail("usage: agentmemory-cli save <text> [--project <name>] [--tags <a,b,c>]\n       agentmemory-cli save --text <text> --project <name> --tags <a,b,c>");
  if (!text) fail("text cannot be empty");
  text = sanitize(text);
  const id = uuid();
  const ts = now();
  db.run(
    "INSERT INTO memories (id, project, text, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    [id, project, text, tags, ts, ts]
  );
  db.run("INSERT INTO memories_fts (rowid, text, tags) VALUES (?, ?, ?)", [
    db.query("SELECT rowid FROM memories WHERE id = ?").get(id)?.rowid ?? 0,
    text,
    tags,
  ]);
  if (outputJson) json({ ok: true, id, project });
  console.log(`saved memory ${id} [${project}]`);
}

function cmdSearch(db: Database, args: string[]): void {
  let query = "";
  let project = "";
  let limit = 10;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const q = parseKeyValue(args, i, "--query");
    if (q) { query = q[0]; i = q[1]; continue; }
    const p = parseKeyValue(args, i, "--project");
    if (p) { project = p[0]; i = p[1]; continue; }
    const l = parseKeyValue(args, i, "--limit");
    if (l) { limit = parseInt(l[0]) || 10; i = l[1]; continue; }
    if (!query && !a.startsWith("-")) query = a;
  }
  if (!query) fail("usage: agentmemory-cli search <query> [--project <name>] [--limit <n>]\n       agentmemory-cli search --query <query> --project <name>");
  if (!query) fail("query cannot be empty");
  const sanitized = sanitize(query.replace(/[^\w\s]/g, " "));
  const ftsQuery = sanitized
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `"${w}"`)
    .join(" AND ");
  let rows;
  if (ftsQuery) {
    try {
      rows = db
        .query(
          `SELECT m.id, m.project, m.text, m.tags, m.created_at, m.accessed_at, m.access_count, m.importance,
                  rank AS score
           FROM memories_fts f
           JOIN memories m ON m.rowid = f.rowid
           WHERE memories_fts MATCH ?${project ? " AND m.project = ?" : ""}
           ORDER BY rank
           LIMIT ?`
        )
        .all(project ? [ftsQuery, project, limit] : [ftsQuery, limit]);
    } catch {
      rows = [];
    }
    if (rows && rows.length > 0) {
      for (const r of rows) {
        db.run("UPDATE memories SET accessed_at = ?, access_count = access_count + 1 WHERE id = ?", [now(), r.id]);
      }
    }
  }
  if (!rows || rows.length === 0) {
    const terms = sanitized.split(/\s+/).filter(Boolean);
    const likeClauses = terms.map(() => "(text LIKE ? OR tags LIKE ?)").join(" OR ");
    const params: string[] = [];
    for (const t of terms) {
      params.push(`%${t}%`, `%${t}%`);
    }
    if (project) {
      rows = db
        .query(
          `SELECT id, project, text, tags, created_at, accessed_at, access_count, importance, 0 AS score
           FROM memories
           WHERE (${likeClauses}) AND project = ?
           ORDER BY importance DESC, access_count DESC
           LIMIT ?`
        )
        .all([...params, project, limit]);
    } else {
      rows = db
        .query(
          `SELECT id, project, text, tags, created_at, accessed_at, access_count, importance, 0 AS score
           FROM memories
           WHERE ${likeClauses}
           ORDER BY importance DESC, access_count DESC
           LIMIT ?`
        )
        .all([...params, limit]);
    }
  }
  if (outputJson) json({ ok: true, results: rows });
  if (rows.length === 0) {
    console.log("no memories found");
    return;
  }
  for (const r of rows) {
    const tags = r.tags ? ` [${r.tags}]` : "";
    const acc = r.access_count ? ` (accessed ${r.access_count}x)` : "";
    console.log(`  ${r.id.slice(0, 8)}  ${r.text.slice(0, 80)}${r.text.length > 80 ? "…" : ""}${tags}${acc}`);
  }
}

function parseKeyValue(args: string[], i: number, key: string): [string, number, boolean] | null {
  const a = args[i];
  if (a.startsWith(key + "=")) return [a.slice((key + "=").length), i, true];
  if (a === key && i + 1 < args.length) return [args[i + 1], i + 1, true];
  return null;
}

function cmdList(db: Database, args: string[]): void {
  let project = "";
  let limit = 50;
  for (let i = 1; i < args.length; i++) {
    const p = parseKeyValue(args, i, "--project");
    if (p) { project = p[0]; i = p[1]; continue; }
    const l = parseKeyValue(args, i, "--limit");
    if (l) { limit = parseInt(l[0]) || 50; i = l[1]; continue; }
  }
  const rows = db
    .query(
      `SELECT id, project, text, tags, created_at, access_count, importance
       FROM memories${project ? " WHERE project = ?" : ""}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(project ? [project, limit] : [limit]);
  if (outputJson) json({ ok: true, memories: rows });
  if (rows.length === 0) {
    console.log("no memories found");
    return;
  }
  for (const r of rows) {
    const tags = r.tags ? ` [${r.tags}]` : "";
    console.log(`  ${r.id.slice(0, 8)}  [${r.project}] ${r.text.slice(0, 70)}${r.text.length > 70 ? "…" : ""}${tags}`);
  }
  console.log(`${rows.length} memories`);
}

function cmdForget(db: Database, args: string[]): void {
  let id = "";
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const idv = parseKeyValue(args, i, "--id");
    if (idv) { id = idv[0]; i = idv[1]; continue; }
    if (!id && !a.startsWith("-")) id = a;
  }
  if (!id) fail("usage: agentmemory-cli forget <id>\n       agentmemory-cli forget --id <id>");
  const existing = db.query("SELECT rowid FROM memories WHERE id = ?").get(id);
  if (!existing) fail(`memory ${id} not found`);
  db.run("DELETE FROM memories_fts WHERE rowid = ?", [existing.rowid]);
  db.run("DELETE FROM memories WHERE id = ?", [id]);
  if (outputJson) json({ ok: true, id });
  console.log(`forgotten memory ${id}`);
}

function cmdSessions(db: Database, _args: string[]): void {
  const rows = db
    .query("SELECT id, project, summary, started_at, ended_at FROM sessions ORDER BY started_at DESC LIMIT 50")
    .all();
  if (outputJson) json({ ok: true, sessions: rows });
  if (rows.length === 0) {
    console.log("no sessions found");
    return;
  }
  for (const r of rows) {
    const ended = r.ended_at ? ` → ${r.ended_at}` : " (active)";
    const summary = r.summary ? `: ${r.summary.slice(0, 60)}` : "";
    console.log(`  ${r.id.slice(0, 8)}  [${r.project}] ${r.started_at}${ended}${summary}`);
  }
}

function cmdProfile(db: Database, args: string[]): void {
  let project = "";
  for (let i = 1; i < args.length; i++) {
    const p = parseKeyValue(args, i, "--project");
    if (p) { project = p[0]; i = p[1]; continue; }
  }
  const total = db
    .query(`SELECT COUNT(*) as c FROM memories${project ? " WHERE project = ?" : ""}`)
    .get(project ? [project] : []) as { c: number };
  const projects = db.query("SELECT project, COUNT(*) as c FROM memories GROUP BY project ORDER BY c DESC LIMIT 20").all();
  const topTags = db
    .query(
      `SELECT tags, COUNT(*) as c FROM memories WHERE tags != ''${project ? " AND project = ?" : ""} GROUP BY tags ORDER BY c DESC LIMIT 10`
    )
    .all(project ? [project] : []) as { tags: string; c: number }[];
  const recent = db
    .query(
      `SELECT text, created_at FROM memories${project ? " WHERE project = ?" : ""} ORDER BY created_at DESC LIMIT 5`
    )
    .all(project ? [project] : []) as { text: string; created_at: string }[];
  const stats = {
    total_memories: total.c,
    projects: Object.fromEntries(projects.map((p: { project: string; c: number }) => [p.project, p.c])),
    top_tags: topTags.map((t: { tags: string; c: number }) => ({ tag: t.tags, count: t.c })),
    recent_memories: recent.map((r: { text: string; created_at: string }) => ({ text: r.text.slice(0, 60), created_at: r.created_at })),
  };
  if (outputJson) json({ ok: true, ...stats });
  console.log(`memories: ${stats.total_memories}`);
  console.log(`projects: ${Object.keys(stats.projects).length}`);
  for (const [p, c] of Object.entries(stats.projects)) console.log(`  ${p}: ${c}`);
  if (stats.top_tags.length > 0) {
    console.log("top tags:");
    for (const t of stats.top_tags) console.log(`  ${t.tag}: ${t.count}`);
  }
}

function cmdDemo(db: Database, _args: string[]): void {
  const demos = [
    { text: "JWT auth uses jose middleware in src/middleware/auth.ts", project: "myapp", tags: "auth,jwt" },
    { text: "Chose jose over jsonwebtoken for Edge compatibility", project: "myapp", tags: "auth,decision" },
    { text: "Tests for token validation live in tests/auth.test.ts", project: "myapp", tags: "auth,testing" },
    { text: "N+1 query in GET /users fixed with eager loading via includes()", project: "myapp", tags: "performance,sql" },
    { text: "Rate limiting uses @upstash/ratelimit with Redis backend", project: "myapp", tags: "infra,rate-limit" },
    { text: "API responses follow JSend spec: {status, data, message}", project: "myapp", tags: "api,convention" },
    { text: "Database migrations use drizzle-kit generate + push workflow", project: "myapp", tags: "db,orm" },
    { text: "Error boundary wraps every route with Sentry reporting", project: "myapp", tags: "error,monitoring" },
    { text: "Frontend built with React 19 + Vite + Tailwind 4", project: "myapp", tags: "frontend,stack" },
    { text: "CI pipeline: lint → typecheck → test → build → deploy", project: "myapp", tags: "ci,workflow" },
    { text: "Logs structured as JSON and shipped to Grafana Loki", project: "myapp", tags: "observability,logs" },
    { text: "Feature flags via LaunchDarkly with gradual rollout patterns", project: "myapp", tags: "infra,flags" },
    { text: "Database query optimization: added composite indexes on (user_id, status) for faster lookups", project: "myapp", tags: "database,performance" },
  ];
  for (const d of demos) {
    const id = uuid();
    const ts = now();
    db.run("INSERT INTO memories (id, project, text, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [
      id,
      d.project,
      d.text,
      d.tags,
      ts,
      ts,
    ]);
    db.run("INSERT INTO memories_fts (rowid, text, tags) VALUES (?, ?, ?)", [
      db.query("SELECT rowid FROM memories WHERE id = ?").get(id)?.rowid ?? 0,
      d.text,
      d.tags,
    ]);
  }
  if (outputJson) json({ ok: true, seeded: demos.length, project: "myapp" });
  console.log(`seeded ${demos.length} demo memories (project: myapp)`);
  console.log("");
  for (const op of [
    { label: "search 'database optimization'", query: "database optimization" },
    { label: "search 'JWT auth middleware'", query: "JWT auth middleware" },
    { label: "search 'CI pipeline'", query: "CI pipeline" },
  ]) {
    const sanitized = sanitize(op.query.replace(/[^\w\s]/g, " "));
    const ftsQuery = sanitized
      .split(/\s+/)
      .filter(Boolean)
      .map((w:string) => `"${w}"`)
      .join(" AND ");
    const rows = db
      .query(
        `SELECT m.text FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
         WHERE memories_fts MATCH ? ORDER BY rank LIMIT 3`
      )
      .all([ftsQuery]);
    console.log(`$ agentmemory-cli search "${op.query}"`);
    if (rows.length === 0) console.log("  (no FTS match, trying LIKE fallback)");
    for (const r of rows) console.log(`  → ${(r as { text: string }).text}`);
    console.log("");
  }
}

function cmdImport(db: Database, args: string[]): void {
  if (args.length < 2) fail("usage: agentmemory-cli import <jsonl-file> [--project <name>]");
  const filePath = args[1];
  if (!existsSync(filePath)) fail(`file not found: ${filePath}`);
  let project = "default";
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--project" && i + 1 < args.length) project = args[++i];
  }
  const content = readFileSync(filePath, "utf-8");
  const lines = content.split("\n").filter(Boolean);
  let imported = 0;
  const insertMem = db.prepare(
    "INSERT OR IGNORE INTO memories (id, project, text, tags, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  const insertFts = db.prepare("INSERT INTO memories_fts (rowid, text, tags) VALUES (?, ?, ?)");
  const getRowid = db.prepare("SELECT rowid FROM memories WHERE id = ?");
  const tx = db.transaction(() => {
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        const text = entry.text || entry.message || line.slice(0, 500);
        const id = entry.id || uuid();
        const ts = entry.created_at || now();
        const tags = (entry.tags || []).join(",");
        insertMem.run(id, project, text, tags, entry.session_id || "", ts, ts);
        const row = getRowid.get(id) as { rowid: number } | null;
        if (row) insertFts.run(row.rowid, text, tags);
        imported++;
      } catch {
        // skip malformed lines
      }
    }
  });
  tx();
  if (outputJson) json({ ok: true, imported, file: filePath });
  console.log(`imported ${imported} memories from ${filePath}`);
}

function parseArgs(raw: string[]): string[] {
  // Handle supercli process adapter --args combined value
  const args: string[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "--args" && i + 1 < raw.length) {
      const combined = raw[++i];
      const split = combined.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
      if (split) args.push(...split.map((s) => s.replace(/^["']|["']$/g, "")));
    } else {
      args.push(raw[i]);
    }
    i++;
  }
  return args;
}

function main(): void {
  let args = process.argv.slice(2);
  args = parseArgs(args);
  if (args.includes("--json") || args.includes("-j")) {
    outputJson = true;
    const idx = args.indexOf("--json");
    if (idx >= 0) args.splice(idx, 1);
    const jIdx = args.indexOf("-j");
    if (jIdx >= 0) args.splice(jIdx, 1);
  }
  const cmd = args[0] || "help";
  const db = initDb();
  const cmds: Record<string, (db: Database, args: string[]) => void> = {
    save: cmdSave,
    s: cmdSave,
    search: cmdSearch,
    q: cmdSearch,
    list: cmdList,
    ls: cmdList,
    forget: cmdForget,
    rm: cmdForget,
    sessions: cmdSessions,
    profile: cmdProfile,
    demo: cmdDemo,
    import: cmdImport,
    help: () => {
      const help = `agentmemory-cli — persistent memory for AI coding agents

usage: agentmemory-cli <command> [args] [--json]

commands:
  save <text> [--project <name>] [--tags <a,b,c>]
    Save a memory with optional project and tags.

  search <query> [--project <name>] [--limit <n>]
    Search memories using full-text search with fallback.

  list [--project <name>] [--limit <n>]
    List recent memories.

  forget <id>
    Delete a memory by ID.

  sessions
    List agent sessions.

  profile [--project <name>]
    Show memory statistics and usage patterns.

  demo
    Seed demo data and run example searches.

  import <jsonl-file> [--project <name>]
    Import memories from a JSONL file.

  help
    Show this help message.

options:
  --json, -j    Output results as JSON

data stored in: ~/.agentmemory/memory.db`;
      console.log(help);
    },
  };
  const fn = cmds[cmd];
  if (!fn) fail(`unknown command: ${cmd}\nrun 'agentmemory-cli help' for usage`);
  fn(db, args);
  db.close();
}

main();
