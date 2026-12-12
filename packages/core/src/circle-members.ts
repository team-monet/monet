import { sep } from "node:path";

/**
 * Project membership: which locations belong to which circle.
 *
 * A project is a circle with members. A member is either a git remote (its canonical key, e.g.
 * `github.com/acme/api`, which is the same on every machine and every checkout or worktree of the
 * repo) or an absolute folder path (normalised by the host). A folder the user added by create or
 * join claims every directory beneath it; a folder the host's backward-compatibility step recorded
 * on its own covers only that exact folder, because that step judged one folder's legacy circle and
 * nobody decided anything about the folders beneath it. A session resolves to a circle only through
 * a member, an explicit override, or that backward-compatibility step for circles that already hold
 * memory; any other location is unassigned, and nothing is written for it until the user says which
 * project it belongs to. That is what keeps accidental circles (folder hashes, `/`, the home
 * directory) from being minted silently.
 *
 * Two member tables, one per member kind. `remote_circle_map` predates this module (the host has
 * always created it before the engine opens the store) and keeps its exact shape so existing rows
 * keep resolving; `folder_circle_map` is its folder counterpart. Both, and the removal record below,
 * are plain local tables: they are
 * not part of the delta sync payload. Folder paths are machine-local by nature; remote members are
 * re-derived on another machine by the host's backward-compatibility step when the circle's name is
 * the remote-derived one, and are otherwise asked for once there.
 *
 * `folder_circle_map.explicit` is 1 only for a row the user's own create or join wrote; such a row
 * claims the folders beneath it. Every other row covers only its own folder: rows the
 * backward-compatibility step recorded, and rows that predate the column, whose origin is not
 * recorded and which are therefore not treated as a decision about anything beneath them.
 *
 * `circle_member_removals` holds the members the user removed, so the backward-compatibility step
 * does not record the same location again on the next start; a later create or join there clears
 * the entry. Remote members need no `explicit` column: a remote key matches only itself.
 */
const CIRCLE_MEMBER_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS remote_circle_map (
    remote_url TEXT PRIMARY KEY,
    circle     TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );
  CREATE TABLE IF NOT EXISTS folder_circle_map (
    folder_path TEXT PRIMARY KEY,
    circle      TEXT NOT NULL,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    explicit    INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS circle_member_removals (
    kind       TEXT NOT NULL CHECK (kind IN ('remote', 'folder')),
    member     TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    PRIMARY KEY (kind, member)
  );
`;

/** The slice of a SQLite connection the member schema needs; both the engine's and the host's fit. */
export interface CircleMemberSchemaDb {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/**
 * Create the member tables if they are missing, and add `folder_circle_map.explicit` to a table
 * created before that column existed. Idempotent; the host runs it before the engine opens the
 * store, and the engine runs it again.
 */
export function ensureCircleMemberSchema(db: CircleMemberSchemaDb): void {
  db.exec(CIRCLE_MEMBER_SCHEMA_SQL);
  const columns = db.prepare(`PRAGMA table_info(folder_circle_map)`).all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "explicit")) {
    db.exec(`ALTER TABLE folder_circle_map ADD COLUMN explicit INTEGER NOT NULL DEFAULT 0`);
  }
}

/**
 * The circle a session uses while it belongs to no project. It is never a circle anything is
 * written to: the MCP layer refuses writes that would land here, so it reads as empty and only
 * global (`*`) members reach it.
 */
export const UNASSIGNED_CIRCLE = "(unassigned)";

/**
 * Refuse the unassigned placeholder wherever a circle name is taken as a real circle: a store or
 * session default, a write's target, a rename, merge, archive or reassign. Reached as a real circle
 * it would hold memory that every unassigned location reads. `role` completes "may not be …".
 */
export function assertNotUnassignedCircle(name: string, role: string): void {
  if (name === UNASSIGNED_CIRCLE) {
    throw new Error(
      `'${UNASSIGNED_CIRCLE}' may not be ${role}: it is the reserved placeholder for a session that ` +
        `belongs to no project, never a circle anything lives in.`,
    );
  }
}

/** Where a session is running, as the host resolved it. */
export interface CircleLocation {
  /** Canonical key of the repo's `origin` remote, or null when there is none. */
  remote: string | null;
  /** Absolute, normalised folder: the git top level, else the project directory. */
  folder: string;
  /** Likely circles for an unassigned location, from cheap signals only. Empty when none. */
  candidates?: string[];
  /** True when an operator override (MONET_CIRCLE) chose the circle, not membership; removing a
   *  member then leaves the session's circle alone. */
  forced?: boolean;
}

export type CircleMemberKind = "remote" | "folder";

export interface CircleMember {
  kind: CircleMemberKind;
  member: string;
  circle: string;
}

/**
 * Folders that contain too much to claim by prefix: the filesystem root and the home directory.
 * Registered as members they match only themselves, so a session there can still join a project
 * without sweeping every unregistered folder beneath into it.
 */
export function isBroadFolder(folder: string, home: string): boolean {
  return folder === sep || folder === home;
}

/** A `folder_circle_map` row as the resolver reads it. */
export interface FolderMemberRow {
  folder_path: string;
  circle: string;
  /** 1 when the user's create or join wrote the row; see `ensureCircleMemberSchema`. */
  explicit: number;
}

/**
 * The nearest registered folder that matches the session (longest path wins), or null. A row the
 * user added explicitly matches `dir` and every directory beneath it (except `/` and home, which
 * match only themselves); any other row matches only the session's own location folder
 * (`locationFolder`: the git top level, else the project directory — the folder that row was
 * recorded for). `dir`, `locationFolder` and every member path must be normalised the same way.
 */
export function nearestFolderMember<Row extends FolderMemberRow>(
  rows: ReadonlyArray<Row>,
  dir: string,
  home: string,
  locationFolder: string,
): Row | null {
  let best: Row | null = null;
  for (const row of rows) {
    const folder = row.folder_path;
    const contains = row.explicit === 1
      ? folder === dir || (!isBroadFolder(folder, home) && dir.startsWith(folder.endsWith(sep) ? folder : folder + sep))
      : folder === locationFolder;
    if (contains && (best === null || folder.length > best.folder_path.length)) best = row;
  }
  return best;
}
