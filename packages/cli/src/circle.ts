import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  deriveCircle as deriveFolderCircle,
  ensureCircleMemberSchema,
  isBroadFolder,
  MONET_SCHEMA_VERSION,
  nearestFolderMember,
  readStoredSchemaVersion,
  storeSchemaCeilingError,
  UNASSIGNED_CIRCLE,
  type CircleLocation,
  type FolderMemberRow,
} from "@team-monet/core";
import { getDbPath } from "./db/index.js";
import { canonicalRemoteKey, defaultNameFromRemote, getOriginRemote } from "./remote-circle.js";

// Re-exported for backward compatibility: these two were public API of this module before the P1
// fix (Codex round 2 on PR #40) extracted all three pure remote helpers into remote-circle.ts, so
// a store-less caller could depend on them without dragging `better-sqlite3` into its
// graph. `getOriginRemote` was already module-private here and stays internal-only from this
// file's own point of view (imported above, not re-exported) — remote-circle.ts is its new public
// home for callers that need it directly.
export { canonicalRemoteKey, defaultNameFromRemote };

/**
 * Session → circle resolution by project membership, with the engine's folder-hash deriveCircle
 * kept only as the name of legacy circles.
 *
 * WHY THIS EXISTS — the engine's `deriveCircle` (circle.ts in @team-monet/core) derives a
 * per-folder slug like `code-6849de25`, which the engine's `circle_aliases` table may map to a
 * friendly name like `example-circle`. That couples a project's circle to the *local path* the
 * repo happens to be checked out at — so the same repo, checked out at a different path on a
 * second machine (or after a `mv`), derives a DIFFERENT folder-hash and silently routes to a
 * fresh empty circle — and it mints a circle for every folder a session happens to start in.
 *
 * A circle is therefore a project with members: git remotes (stable across machines, paths,
 * subfolders and worktrees) and folders (machine-local). Members live in `remote_circle_map` and
 * `folder_circle_map` in the same SQLite store; neither table is part of the delta sync payload
 * (see circle-members.ts in @team-monet/core).
 *
 * INVARIANTS PRESERVED (hard constraints — see the engine's circle.ts):
 *  (1) `scopeContext ≠ defaultCircle` — the engine never derives the circle from the folder or
 *      scopeContext itself. This module resolves it and passes it to MonetCore as `defaultCircle`:
 *      a circle name, or null for a location that belongs to no project (unassigned).
 *  (2) read/write circle symmetry — every circle-accepting engine op filters `circle = ?`. The
 *      member tables are read here to choose the session's circle, and written by this module's
 *      backward-compatibility step and the engine's `memory_circle_manage` actions; no memory op
 *      reads or writes its rows through them, so the symmetry is untouched.
 *
 * BACKWARD COMPAT / ANTI-ORPHAN — a location that is no project's member may still have memory
 * under the name the previous derivation gave it: the folder-hash slug, or for a repo also the
 * remote-derived name, each followed through `circle_aliases` to a friendly name. When such a
 * name already holds memory (concepts or observations), resolution keeps it and records this
 * location as a member, so the mapping is explicit from then on and no memory is orphaned. A folder
 * recorded this way covers only itself, never the folders beneath it: the step judged one folder's
 * legacy circle, and the folders beneath had legacy circles of their own (or none) before the
 * upgrade. A name that holds nothing is never used, a location whose member the user removed is
 * never recorded again by this step, and a remote-less `/` or home directory never takes it:
 * sessions land there by accident, and their legacy circles collected unrelated projects. Every
 * other location is unassigned until the user says which project it belongs to.
 *
 * PER-USER CONSOLIDATION — several repos and folders become one project by being members of one
 * circle (`memory_circle_manage` join/create record them in `remote_circle_map`/`folder_circle_map`).
 * That is DATA — user configuration — and belongs in the store, not as a hard-coded list in this
 * module. This resolver has no knowledge of any specific project.
 */

/** A session's circle (null: the location belongs to no project yet) and where it runs. */
export interface SessionCircle {
  circle: string | null;
  location: CircleLocation;
}

/** The circle for `projectDir`, or null when it belongs to no project. See resolveSessionCircle. */
export function deriveCircle(projectDir: string): string | null {
  return resolveSessionCircle(projectDir).circle;
}

/**
 * Resolve the circle for the project at `projectDir`. A circle is a project with members (repo
 * remotes and folders, see circle-members.ts in @team-monet/core). Resolution order:
 *   1. `MONET_CIRCLE` env override (explicit force; mirrors the engine's mcp-cli escape hatch).
 *   2. The repo's `origin` remote is a member. Stable across machines, paths, subfolders and
 *      worktrees, since all of them share the remote.
 *   3. A folder member recorded for this exact folder (the project dir or its git top level),
 *      whether the user added it or step 4 recorded it.
 *   4. BACKWARD COMPATIBILITY / ANTI-ORPHAN: the name the previous derivation would have produced
 *      (the folder-hash slug or the remote-derived name, each followed through `circle_aliases`)
 *      already holds memory → use it, and record this location as a member so the mapping is
 *      explicit from then on. Skipped for a remote-less `/` or home directory: those are where
 *      sessions land by accident, and their legacy circles collected unrelated projects. Skipped
 *      too where the user removed this location's member: removal must stick. This runs before
 *      step 5, so a location with memory of its own keeps it under an explicit parent folder.
 *   5. The nearest explicit parent folder (longest prefix): a folder the user created or joined
 *      claims everything beneath it that has no circle of its own — what lets a non-git parent
 *      folder holding several repos be one project. A folder step 4 recorded claims nothing beneath.
 *   6. Otherwise the session is UNASSIGNED (null). Nothing is minted: the engine serves reads,
 *      refuses writes, and offers `candidates` so the agent can ask the user which project this is.
 *
 * Step 4 is the only write here (a member row), and the one a side-effect-free caller would have to
 * gate. Never throws — a store or git failure degrades to unassigned, which writes nothing, so the
 * MCP server still starts and no memory can land in a circle nobody chose.
 *
 * TWO OPTIONS WERE REMOVED HERE (2026-08-22), each because the only caller that passed it is gone.
 * Recorded rather than silently dropped: both were review-found correctness fixes, and whoever
 * needs either one back needs the reasoning, not just the signature.
 *
 * `opts.readOnly` — FIX 4 (Codex round 2 on PR #42), for a caller that had to resolve a circle
 * WITHOUT writing anything. A plain call opens the store READ-WRITE (`CREATE TABLE IF NOT EXISTS`
 * for the member tables on a store that lacks them) and can INSERT a member through the backward-
 * compatibility path — a persistent side effect from a caller that promised none. It was built for
 * `monet install --dry-run`'s preview, and went with `monet install`. If a side-effect-free caller
 * returns, it needs all three parts: skip the store connection ENTIRELY when the db file does not
 * exist; when it DOES exist, open `{ readonly: true, fileMustExist: true }` and never issue the
 * DDL, since a DDL write on a readonly connection throws SQLITE_READONLY (verified empirically, not
 * assumed) and every downstream read already treats a missing table as the benign "nothing mapped/
 * aliased/stored" case; and gate the member write. THE RESOLUTION VALUE is identical either way —
 * only persistence differs.
 *
 * `opts.storeDir` — P1-2 (Codex round 3 on PR #42). `source add --path /other/repo` derived the
 * circle against the WORKTREE's own store while `createSource` wrote the resulting row into the
 * INVOKING project's store: resolved from store B, written into store A. The fix split the two
 * roots — `projectDir` stays the GIT-IDENTITY root (what the remote lookup and folder-hash are
 * computed FROM), while `storeDir` roots the SQLITE CONSULTATION. Its two call sites lived in
 * source-cli.ts, which no longer exists. THE HAZARD OUTLIVES THE PARAMETER: any future caller that
 * derives a circle for one directory and writes the result into a DIFFERENT store reopens exactly
 * this split and must separate the roots again rather than assume one directory answers both
 * questions. `openMapStore` still takes its root as an argument so that separation costs one
 * parameter, not a rewrite.
 */
export function resolveSessionCircle(projectDir: string): SessionCircle {
  const remoteUrl = getOriginRemote(projectDir);
  const remote = remoteUrl ? canonicalRemoteKey(remoteUrl) : null;
  const dir = normalizeFolder(projectDir);
  const location: CircleLocation = { remote, folder: normalizeFolder(gitTopLevel(projectDir) ?? projectDir) };

  // 1. Explicit override wins outright.
  const override = process.env.MONET_CIRCLE;
  if (override && override.trim()) return { circle: override.trim(), location: { ...location, forced: true } };

  // ONE DIRECTORY ANSWERS BOTH QUESTIONS HERE — which sqlite file to consult, and whose git identity
  // to resolve — because every caller today derives a circle for the project it is running in. See
  // this function's own doc comment for the caller shape that made those two roots diverge once.
  let raw: Database.Database | null = null;
  try {
    raw = openMapStore(projectDir);
    const home = normalizeFolder(homedir());

    // 2. Remote member.
    if (remote) {
      const mapped = readMap(raw, remote);
      if (mapped) return { circle: mapped, location };
    }

    // 3. A folder member recorded for this exact folder, explicit or not.
    const folders = readFolders(raw);
    const exact = folders
      .filter((row) => row.folder_path === dir || row.folder_path === location.folder)
      .sort((a, b) => b.folder_path.length - a.folder_path.length)[0];
    if (exact) return { circle: exact.circle, location };

    // 4. This location's own legacy name that already holds memory: keep it, and make the
    // membership explicit. It runs before an explicit parent folder claims the location, so an
    // existing project's memory is never pulled under a parent silently.
    const removed = remote ? wasRemoved(raw, "remote", remote) : wasRemoved(raw, "folder", location.folder);
    if (!removed && (remote || !isBroadFolder(location.folder, home))) {
      const legacyNames = remote ? [deriveFolderCircle(projectDir), defaultNameFromRemote(remoteUrl)] : [deriveFolderCircle(projectDir)];
      for (const name of legacyNames) {
        const circle = resolveAlias(raw, name) ?? name;
        if (!hasMemoryInCircle(raw, circle)) continue;
        if (remote) writeMap(raw, remote, circle);
        else writeFolder(raw, location.folder, circle);
        return { circle, location };
      }
    }

    // 5. An explicit parent folder, longest prefix: a location with no memory of its own joins it.
    const byFolder = nearestFolderMember(folders, dir, home, location.folder);
    if (byFolder) return { circle: byFolder.circle, location };

    // 6. Unassigned.
    return { circle: null, location: { ...location, candidates: findCandidates(raw, location, dir, home) } };
  } catch (err) {
    // Never block startup, and never write: unassigned serves reads and refuses writes.
    console.error(`[monet] circle resolution failed, session is unassigned: ${(err as Error).message}`);
    return { circle: null, location };
  } finally {
    if (raw) {
      try {
        raw.close();
      } catch {
        // best-effort close
      }
    }
  }
}

/** Absolute, symlink-resolved path, so a member registered through one spelling matches another. */
function normalizeFolder(dir: string): string {
  const abs = path.resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function gitTopLevel(dir: string): string | null {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
    return top || null;
  } catch {
    return null;
  }
}

/** How many entries of the project dir are inspected for child repos when offering candidates. */
const CANDIDATE_CHILD_SCAN_LIMIT = 200;
/** Candidates offered to an unassigned session: enough to cover the plausible projects, few enough to read. */
const CANDIDATE_LIMIT = 5;

/**
 * Likely projects for an unassigned location, from cheap signals only — no embedding, no network,
 * no git process per child: circles of other remotes in the same host/org, circles of member folders
 * and member repos directly beneath this folder, and circles whose name matches the repo or folder
 * name once a folder-hash suffix is stripped. Archived circles are left out, and so are the legacy
 * folder-hash circles of `/` and the home directory from the name match.
 */
function findCandidates(raw: Database.Database, location: CircleLocation, dir: string, home: string): string[] {
  const out = new Set<string>();
  const add = (name: string): void => {
    const circle = resolveAlias(raw, name) ?? name;
    if (circle !== UNASSIGNED_CIRCLE && !isArchived(raw, circle)) out.add(circle);
  };
  const remoteRows = raw.prepare(`SELECT remote_url, circle FROM remote_circle_map`).all() as Array<{ remote_url: string; circle: string }>;
  const remoteCircles = new Map(remoteRows.map((row) => [row.remote_url, row.circle]));

  if (location.remote !== null && location.remote.includes("/")) {
    const org = location.remote.slice(0, location.remote.lastIndexOf("/") + 1);
    for (const row of remoteRows) if (row.remote_url.startsWith(org)) add(row.circle);
  }

  if (!isBroadFolder(dir, home)) {
    for (const row of readFolders(raw)) if (row.folder_path.startsWith(dir + path.sep)) add(row.circle);
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).slice(0, CANDIDATE_CHILD_SCAN_LIMIT);
    } catch {
      // unreadable directory → no child signal
    }
    for (const entry of entries) {
      const url = readOriginFromGitConfig(path.join(dir, entry, ".git", "config"));
      const circle = url ? remoteCircles.get(canonicalRemoteKey(url)) : undefined;
      if (circle) add(circle);
    }
  }

  const base = (location.remote ?? location.folder).split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base) {
    // The legacy folder-hash circles of `/` and the home directory collected whatever sessions
    // landed there by accident, so a name match on them points at no project.
    const accidental = new Set([deriveFolderCircle(path.sep), deriveFolderCircle(home)]);
    for (const name of knownCircleNames(raw)) {
      if (accidental.has(name)) continue;
      const stem = name.toLowerCase().replace(/-[0-9a-f]{8}$/, "");
      if (stem === base || stem.startsWith(`${base}-`) || base.startsWith(`${stem}-`)) add(name);
    }
  }
  return [...out].slice(0, CANDIDATE_LIMIT);
}

/** `origin`'s url from a repo's own config file, read directly rather than by spawning git. */
function readOriginFromGitConfig(configPath: string): string | null {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  const match = text.match(/\[remote "origin"\][^[]*?^\s*url\s*=\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

/** Every circle name the store knows: memory-holding circles, alias targets, and member circles. */
function knownCircleNames(raw: Database.Database): string[] {
  const names = new Set<string>();
  for (const sql of [
    `SELECT DISTINCT circle AS name FROM concepts`,
    `SELECT DISTINCT to_name AS name FROM circle_aliases WHERE status = 'active'`,
    `SELECT DISTINCT circle AS name FROM remote_circle_map`,
    `SELECT DISTINCT circle AS name FROM folder_circle_map`,
  ]) {
    try {
      for (const row of raw.prepare(sql).all() as Array<{ name: string }>) names.add(row.name);
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  return [...names];
}

function isArchived(raw: Database.Database, circle: string): boolean {
  try {
    return raw.prepare(`SELECT 1 FROM circle_aliases WHERE from_name = ? AND status = 'archived'`).get(circle) !== undefined;
  } catch (err) {
    if (isMissingTable(err)) return false;
    throw err;
  }
}

/**
 * Open the store at getDbPath(storeDir) with WAL + busy_timeout, matching the engine's setup.
 * TAKES ITS ROOT AS AN ARGUMENT, deliberately, even though its one caller passes `projectDir`: this
 * function answers "which SQLITE FILE" and never "whose git identity", and keeping the two askable
 * separately is what made the divergence recorded in `deriveCircle`'s own doc comment a one-line
 * fix rather than a rewrite.
 *
 * P1-B FIX (Codex round 1 on PR #42): this used to call the bare, argument-less `getDbPath()`,
 * which resolves via `getMonetDir()`'s OWN internal `process.cwd()` default — a SEPARATE "which
 * project" notion from the directory this function's caller (`deriveCircle`) was given. `monet
 * install --project /other/repo` exposed the divergence: the pinned circle came from resolving
 * `/other/repo`'s remote/folder-hash, but the STORE consulted to resolve it (the alias table, the
 * remote_circle_map) was whatever `.monet` sat under the INVOKING process's cwd (or `~/.monet`) —
 * the target repo's own project-local store, if it had one, was never looked at. `MONET_STORAGE_DIR`
 * still wins over `storeDir` by construction (see `getMonetDir`'s own resolution order) — that rung
 * is an explicit env override, not a cwd guess, and stays the escape hatch it always was.
 *
 * THE CALLER MATRIX (P1-2, Codex round 3 on PR #42) collapsed to one row when source-cli.ts was
 * removed. What remains: `cli.ts`'s `start` action and `index.ts`'s stdio entry, both rooted at the
 * SAME resolved `projectDir` (`resolveProjectDir()`) — the process being identified IS the process
 * whose store it opens, so no divergence exists. The rows that are gone were source-cli's two
 * repo-md/worktree branches, whose identity root had to be the WORKTREE (the repo being registered
 * as a source) while their store root had to be the INVOKING project (where `createSource`
 * actually writes). See `deriveCircle`'s own doc comment for that hazard, which a future caller of
 * the same shape reopens.
 *
 * ROUND 4 CLOSURE (P1-B + P2-D, Codex round 4 on PR #42) — the caller audit above covers what
 * `deriveCircle` CONSULTS, but a related gap sat one layer out, in what each caller's OWN
 * store-opening call (independent of anything routed through this function) resolved to. Several
 * commands that never call `deriveCircle` at all had a bare, cwd-rooted shape on their own
 * store-opening calls: `cli.ts`'s `status` and `dashboard` actions, and `repair-cli.ts`'s
 * `doctor`/`repair` (via `defaultRecoveryDependencies`'s `dbPath` fallback). All now root at
 * `resolveProjectDir()` — see each call site's own comment. An explicit `-d/--dir`/`--project` flag
 * still wins outright wherever one exists, automatically, via `MONET_STORAGE_DIR`'s higher
 * precedence in `getMonetDir`'s own resolution chain (above); no new branching is needed for that.
 * The store OPENED and the store CONSULTED are the same object in every command in this codebase,
 * not only the ones that route through `deriveCircle`.
 */
function openMapStore(storeDir: string): Database.Database {
  const dbPath = getDbPath(storeDir);
  // #156 — STOP WRITING TO A STORE THE ENGINE WILL REFUSE. This map store is opened BEFORE
  // `new MonetCore(...)`, and opening it for writing is not a read: `journal_mode = WAL` on the next
  // line rewrites the main file's header bytes 18/19 and creates `-wal`/`-shm` beside it, and the
  // CREATE TABLE below writes a schema object — all of it before the engine has had its say. On a
  // store whose `user_version` is above this build's ceiling the engine then refuses the store
  // (`storeSchemaCeilingError`), so every one of those writes landed on a store this build cannot
  // name. Decide first, with the same reader and the same refusal the engine uses, so the store is
  // judged once, before anyone opens it for writing.
  //
  // The refusal is deliberately left to travel: deriveCircle's own caller degrades to the folder-hash
  // slug (no map write, no store write) and, for an above-ceiling store, the engine refuses the store
  // a moment later with the same message, so nothing downstream needs a new error path.
  //
  // A `null` is not a version this build can trust either (#158 review round 1, P3-b): it means the
  // file is there but names no version this reader can see — a `-wal` a peer is holding past the
  // budget, a file that is not SQLite, a header too short to carry a version. `null` never means
  // "missing", and it never covers the zero-length file SQLite opens as an empty database: both of
  // those answer `0` (the second one since #158 review round 2, P1) and fall through to create the
  // store below. Every `null` here is therefore a store the engine will not open for writing either.
  // Refuse to write, let the degradation path handle it, and let the engine report the store's own
  // error when it opens it.
  const storedSchemaVersion = readStoredSchemaVersion(dbPath);
  if (storedSchemaVersion === null) {
    throw new Error(
      `Store at ${dbPath} could not be read before opening it for writing; refusing to write. ` +
        `The engine reports this store's own error when it opens it.`,
    );
  }
  if (storedSchemaVersion > MONET_SCHEMA_VERSION) {
    throw storeSchemaCeilingError(storedSchemaVersion);
  }
  const db = new Database(dbPath);
  try {
    // The decision above was a peek, and a newer build can migrate the store between it and this
    // open (#158 review round 3, P2). The engine closes the same window with the same read on its
    // own connection, so read again here, before the WAL switch and the DDL. A peer that commits a
    // migration while this connection then waits on a lock can still land the empty, client-owned
    // table below; the engine refuses the store right after, and nothing the newer build wrote is
    // touched.
    const liveSchemaVersion = db.pragma("user_version", { simple: true }) as number;
    if (liveSchemaVersion > MONET_SCHEMA_VERSION) {
      throw storeSchemaCeilingError(liveSchemaVersion);
    }
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    // The member tables (circle-members.ts in @team-monet/core). This open runs before the engine
    // has created them on a fresh store; the engine runs the same idempotent DDL.
    ensureCircleMemberSchema(db);
    return db;
  } catch (err) {
    // deriveCircle only closes a connection this function handed back.
    db.close();
    throw err;
  }
}

function readMap(db: Database.Database, key: string): string | null {
  try {
    const row = db
      .prepare(`SELECT circle FROM remote_circle_map WHERE remote_url = ?`)
      .get(key) as { circle: string } | undefined;
    return row ? row.circle : null;
  } catch (err) {
    // UNREACHABLE ON TODAY'S ONE PATH, and kept anyway: `openMapStore` always runs its CREATE TABLE
    // IF NOT EXISTS, so the table is there by the time this reads. It became reachable the moment
    // `readOnly` skipped that DDL (FIX 4, removed 2026-08-22 with its caller — see deriveCircle's
    // own record), and would again for any caller that must not write. EMPIRICALLY VERIFIED then
    // that a missing table throws "no such table: remote_circle_map" (SQLITE_ERROR), matching
    // isMissingTable's own check exactly. Same benign-empty treatment resolveAlias and
    // hasMemoryInCircle already give a missing table: nothing mapped, not a failure.
    if (isMissingTable(err)) return null;
    throw err; // real error → let resolveSessionCircle degrade to unassigned
  }
}

function writeMap(db: Database.Database, key: string, circle: string): void {
  db.prepare(
    `INSERT INTO remote_circle_map (remote_url, circle) VALUES (?, ?)
     ON CONFLICT(remote_url) DO UPDATE SET circle = excluded.circle`,
  ).run(key, circle);
}

function readFolders(db: Database.Database): FolderMemberRow[] {
  return db.prepare(`SELECT folder_path, circle, explicit FROM folder_circle_map`).all() as FolderMemberRow[];
}

/** Record a folder the backward-compatibility step kept: `explicit` stays 0, so it covers only itself. */
function writeFolder(db: Database.Database, folder: string, circle: string): void {
  db.prepare(
    `INSERT INTO folder_circle_map (folder_path, circle) VALUES (?, ?)
     ON CONFLICT(folder_path) DO UPDATE SET circle = excluded.circle`,
  ).run(folder, circle);
}

/** Did the user remove this member? Then the backward-compatibility step leaves the location alone. */
function wasRemoved(db: Database.Database, kind: "remote" | "folder", member: string): boolean {
  return db.prepare(`SELECT 1 FROM circle_member_removals WHERE kind = ? AND member = ?`).get(kind, member) !== undefined;
}

/**
 * Follow the engine's circle_aliases table: from_name → to_name (active only). Read-only.
 *
 * The `circle_aliases` table is created by the ENGINE on first MonetCore construction. But
 * deriveCircle runs BEFORE the engine is constructed in the launch flow (cli.ts/index.ts call
 * deriveCircle, then `new MonetCore(...)`), so on a brand-new store the table may not exist
 * yet. That's fine — no aliases means no backward-compat routing to follow, so return null.
 *
 * ERROR HANDLING: only a MISSING TABLE is the benign empty case (the engine simply hasn't
 * created the table yet). Any OTHER error (e.g. SQLITE_BUSY beyond busy_timeout, a corrupt
 * page, a schema mismatch) is real and is RE-THROWN so the outer catch degrades to unassigned,
 * which writes nothing — instead of being swallowed here as "no alias", which would let the
 * backward-compatibility step miss memory that is there.
 */
function resolveAlias(db: Database.Database, name: string): string | null {
  try {
    const row = db
      .prepare(`SELECT to_name FROM circle_aliases WHERE from_name = ? AND status = 'active'`)
      .get(name) as { to_name: string } | undefined;
    return row ? row.to_name : null;
  } catch (err) {
    if (isMissingTable(err)) return null; // engine hasn't opened the store yet → no aliases
    throw err; // real error → let resolveSessionCircle degrade to unassigned
  }
}

/**
 * Read-only probe of the engine-owned `concepts` AND `observations` tables: is there ANY memory
 * stored under `circle`? Used by the backward-compatibility step to keep a legacy circle that
 * already holds memory rather than leave the location unassigned.
 *
 * BOTH tables are checked because `observations` has its own `circle` column (engine.ts
 * `CREATE TABLE observations … circle TEXT NOT NULL DEFAULT 'default'`) and CAN hold
 * circle-scoped rows without a corresponding concept row in that circle — e.g. an observation
 * written before synthesis has run, or after a partial migration that moved concepts but left
 * observations behind. Checking only `concepts` would miss this case and strand those
 * observations.
 *
 * Like resolveAlias, this runs BEFORE the engine is constructed (deriveCircle is called in
 * cli.ts/index.ts before `new MonetCore(...)`), so on a brand-new store the tables may not
 * exist yet. WAL + busy_timeout make the reads safe even once the engine has the store open
 * concurrently.
 *
 * ERROR HANDLING: only a MISSING TABLE is benign (return false — nothing to orphan). Any OTHER
 * error is RE-THROWN, so a transient SQLITE_BUSY is not read as "no memory": the outer catch
 * degrades to unassigned for this start, and the next start sees the memory again.
 */
function hasMemoryInCircle(db: Database.Database, circle: string): boolean {
  // Check concepts first — the common case.
  try {
    const row = db
      .prepare(`SELECT 1 FROM concepts WHERE circle = ? LIMIT 1`)
      .get(circle) as { 1: number } | undefined | null;
    if (row != null) return true;
  } catch (err) {
    if (isMissingTable(err)) return false; // engine hasn't init'd yet → no tables → no memory
    throw err; // real error → let resolveSessionCircle degrade to unassigned
  }
  // Also check observations — they carry their own circle column and can exist without a
  // concept row in the same circle (see docstring above).
  try {
    const row = db
      .prepare(`SELECT 1 FROM observations WHERE circle = ? LIMIT 1`)
      .get(circle) as { 1: number } | undefined | null;
    return row != null;
  } catch (err) {
    if (isMissingTable(err)) return false; // no observations table yet → no observations
    throw err; // real error → let resolveSessionCircle degrade to unassigned
  }
}

/**
 * Does this error represent "the table doesn't exist yet"? SQLite/better-sqlite3 raises this
 * for a SELECT against a table that was never created. We key on the message text (stable
 * across better-sqlite3 versions) rather than the numeric code, because better-sqlite3 does
 * not always surface a reliable `.code` for prepar errors. Only this case is treated as the
 * benign empty-by-construction case in the probes above; everything else is a real failure.
 */
function isMissingTable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("no such table");
}

/**
 * ── Source-authorization context (caller ID / project ID) ──────────────────────────────────
 *
 * A DISTINCT concern from circle derivation above. `@team-monet/core`'s
 * `createMonetCoreMcpServer` reads its source-authorization context ONLY from the
 * `MONET_CALLER_ID` / `MONET_PROJECT_ID` env vars (see `deriveOptsFromEnv` in the core's
 * `mcp-server.ts`) — `CreateMonetCoreMcpServerOptions` has no options-object seam for it.
 * Without BOTH vars set, `sourceAuthorizationContext` stays undefined and every `source_*` tool
 * fails closed with "trusted source authorization context is unavailable" (engine.ts), even for
 * sources registered with ACLs that would otherwise permit this caller/project. src/index.ts and
 * src/cli.ts's `start` action wire these in by UNCONDITIONALLY assigning
 * `process.env.MONET_CALLER_ID = deriveCallerId()` / `process.env.MONET_PROJECT_ID =
 * deriveProjectId(projectDir)` before constructing the server. deriveCallerId/deriveProjectId
 * already implement the full precedence (a non-blank override wins, TRIMMED; blank/unset falls
 * back to the derived default), so reassigning process.env through them also NORMALIZES a
 * whitespace-padded operator override (e.g. `" codex "`) in place — @team-monet/core's
 * `deriveOptsFromEnv` reads these env vars verbatim with no trimming of its own, so leaving a
 * padded value raw would make every ACL comparison miss.
 */

/**
 * Default caller ID when MONET_CALLER_ID is unset. This is a CONVENTION matching
 * `monet source add --allow-caller local-agent` (the default ACL an operator would grant a
 * local, unauthenticated agent) — not an engine contract. The engine treats callerId as an
 * opaque string.
 */
export const DEFAULT_CALLER_ID = "local-agent";

/**
 * Resolve the caller ID for source authorization. `MONET_CALLER_ID` override wins if non-blank
 * (trimmed); otherwise `DEFAULT_CALLER_ID`. Never throws.
 */
export function deriveCallerId(): string {
  const override = process.env.MONET_CALLER_ID;
  return override && override.trim() ? override.trim() : DEFAULT_CALLER_ID;
}

/**
 * Source-authorization projectId — DISTINCT from deriveCircle's memory-partition slug above.
 * Resolution order:
 *   1. `MONET_PROJECT_ID` env override (explicit force), if non-blank (trimmed).
 *   2. Git remote present → `canonicalRemoteKey`'s slash form (host/owner/repo, e.g.
 *      `github.com/team-monet/monet-core`), matching how `--allow-project` values are written
 *      (see source-cli.ts's `--allow-project`).
 *   3. No remote → the same folder-hash form deriveCircle produces for pathless dirs (e.g.
 *      `code-6849de25` for `/Users/dev/code`).
 *
 * The no-remote fallback deliberately calls the engine's pure `deriveFolderCircle` rather than
 * THIS file's `deriveCircle`: `deriveCircle` opens (and, on a fresh store, creates the schema
 * for) the `remote_circle_map` SQLite store on every call — including the no-remote path — which
 * is I/O this derivation doesn't need for a value that's a pure function of the path. Both
 * ultimately produce the identical string on the no-remote path (deriveCircle's own no-remote
 * branch returns `deriveFolderCircle(projectDir)` directly), so using the pure function here
 * changes no output, only removes the unnecessary store I/O.
 *
 * Never throws — any git failure degrades to the folder-hash fallback.
 */
export function deriveProjectId(projectDir: string): string {
  const override = process.env.MONET_PROJECT_ID;
  if (override && override.trim()) return override.trim();
  try {
    const remote = getOriginRemote(projectDir);
    if (remote) return canonicalRemoteKey(remote);
  } catch {
    // fall through to folder-hash
  }
  return deriveFolderCircle(projectDir);
}
