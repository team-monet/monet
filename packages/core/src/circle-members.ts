import { sep } from "node:path";

/**
 * Project membership: which locations belong to which circle.
 *
 * A project is a circle with members. A member is either a git remote (its canonical key, e.g.
 * `github.com/acme/api`, which is the same on every machine and every checkout or worktree of the
 * repo) or an absolute folder path (normalised by the host), which claims every directory beneath
 * it. A session resolves to a circle only through an explicit member, an explicit override, or the
 * one-time backward-compatibility step the host runs for circles that already hold memory; any
 * other location is unassigned, and nothing is written for it until the user says which project it
 * belongs to. That is what keeps accidental circles (folder hashes, `/`, the home directory) from
 * being minted silently.
 *
 * Two tables, one per member kind. `remote_circle_map` predates this module (the host has always
 * created it before the engine opens the store) and keeps its exact shape so existing rows keep
 * resolving; `folder_circle_map` is its folder counterpart. Both are plain local tables: they are
 * not part of the delta sync payload. Folder paths are machine-local by nature; remote members are
 * re-derived on another machine by the host's backward-compatibility step when the circle's name is
 * the remote-derived one, and are otherwise asked for once there.
 */
export const CIRCLE_MEMBER_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS remote_circle_map (
    remote_url TEXT PRIMARY KEY,
    circle     TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );
  CREATE TABLE IF NOT EXISTS folder_circle_map (
    folder_path TEXT PRIMARY KEY,
    circle      TEXT NOT NULL,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );
`;

/**
 * The circle a session uses while it belongs to no project. It is never a circle anything is
 * written to: the MCP layer refuses writes that would land here, so it reads as empty and only
 * global (`*`) members reach it.
 */
export const UNASSIGNED_CIRCLE = "(unassigned)";

/** Where a session is running, as the host resolved it. */
export interface CircleLocation {
  /** Canonical key of the repo's `origin` remote, or null when there is none. */
  remote: string | null;
  /** Absolute, normalised folder: the git top level, else the project directory. */
  folder: string;
  /** Likely circles for an unassigned location, from cheap signals only. Empty when none. */
  candidates?: string[];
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

/**
 * The nearest registered folder that contains `dir` (longest prefix wins), or null. `dir` and every
 * member path must be normalised the same way by the caller.
 */
export function nearestFolderMember(
  rows: ReadonlyArray<{ folder_path: string; circle: string }>,
  dir: string,
  home: string,
): { folder_path: string; circle: string } | null {
  let best: { folder_path: string; circle: string } | null = null;
  for (const row of rows) {
    const folder = row.folder_path;
    const contains = folder === dir
      || (!isBroadFolder(folder, home) && dir.startsWith(folder.endsWith(sep) ? folder : folder + sep));
    if (contains && (best === null || folder.length > best.folder_path.length)) best = row;
  }
  return best;
}
