/**
 * Session circle resolution by project membership (resolveSessionCircle): remote member, folder
 * member (longest prefix), backward compatibility for legacy circles that hold memory, unassigned
 * otherwise — and joining once makes the next start resolve without asking.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { MonetCore, deriveCircle as coreDeriveCircle, UNASSIGNED_CIRCLE } from "@team-monet/core";
import { resolveSessionCircle } from "../circle";

let root: string;
let storage: string;
let savedHome: string | undefined;
let savedStorage: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "monet-project-circles-")));
  storage = join(root, ".store");
  mkdirSync(storage);
  savedHome = process.env.HOME;
  savedStorage = process.env.MONET_STORAGE_DIR;
  process.env.MONET_STORAGE_DIR = storage;
  process.env.HOME = join(root, "home");
  mkdirSync(process.env.HOME);
  delete process.env.MONET_CIRCLE;
});

afterEach(() => {
  if (savedHome !== undefined) process.env.HOME = savedHome;
  if (savedStorage !== undefined) process.env.MONET_STORAGE_DIR = savedStorage;
  else delete process.env.MONET_STORAGE_DIR;
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

function makeRepo(dir: string, url: string | null): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "README.md"), "# test\n");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.txt"), "a\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--quiet", "-m", "init"]);
  if (url) git(dir, ["remote", "add", "origin", url]);
  return dir;
}

function store(): Database.Database {
  const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: "seed" });
  engine.close();
  return new Database(join(storage, "monet.db"));
}

function plantConcept(db: Database.Database, circle: string): void {
  db.prepare(
    `INSERT INTO concepts (id, slug, title, body, kind, status, circle, embedding, support_count) VALUES (?, ?, ?, ?, 'fact', 'active', ?, '', 1)`,
  ).run(`c-${circle}-${Math.random()}`, `s-${Math.random()}`, "t", "b", circle);
}

function circleNames(db: Database.Database): string[] {
  return (db.prepare(`SELECT DISTINCT circle FROM concepts UNION SELECT circle FROM remote_circle_map UNION SELECT circle FROM folder_circle_map`).all() as Array<{ circle: string }>)
    .map((r) => r.circle).sort();
}

describe("resolveSessionCircle", () => {
  it("repo root, subfolder and worktree all resolve through the remote member", () => {
    const repo = makeRepo(join(root, "code", "api"), "git@github.com:acme/api.git");
    const db = store();
    db.prepare(`INSERT INTO remote_circle_map (remote_url, circle) VALUES (?, ?)`).run("github.com/acme/api", "acme");
    db.close();
    const worktree = join(root, "code", "api-wt");
    git(repo, ["worktree", "add", "--quiet", worktree]);

    expect(resolveSessionCircle(repo).circle).toBe("acme");
    expect(resolveSessionCircle(join(repo, "src")).circle).toBe("acme");
    expect(resolveSessionCircle(worktree).circle).toBe("acme");
  });

  it("an explicitly joined non-git parent folder claims itself, its subfolders and unmapped repos inside it", () => {
    const parent = join(root, "code", "monet");
    const inner = makeRepo(join(parent, "monet"), "git@github.com:acme/monet.git");
    mkdirSync(join(parent, "notes", "deep"), { recursive: true });
    const db = store();
    plantConcept(db, "monet-hq");
    db.close();
    const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: null, circleLocation: resolveSessionCircle(parent).location });
    engine.joinCircle("monet-hq", { create: false });
    engine.close();

    expect(resolveSessionCircle(parent).circle).toBe("monet-hq");
    expect(resolveSessionCircle(join(parent, "notes", "deep")).circle).toBe("monet-hq");
    expect(resolveSessionCircle(inner).circle).toBe("monet-hq");
    // A sibling whose name merely starts with the member's does not match.
    mkdirSync(join(root, "code", "monet-site"));
    expect(resolveSessionCircle(join(root, "code", "monet-site")).circle).toBeNull();
  });

  it("an unregistered non-git folder is unassigned, mints nothing, and offers candidates", () => {
    const parent = join(root, "code", "widgets");
    makeRepo(join(parent, "widgets-api"), "git@github.com:acme/widgets-api.git");
    const db = store();
    db.prepare(`INSERT INTO remote_circle_map (remote_url, circle) VALUES (?, ?)`).run("github.com/acme/widgets-api", "acme-widgets");
    plantConcept(db, "widgets-1a2b3c4d");
    const before = circleNames(db);
    db.close();

    const resolved = resolveSessionCircle(parent);
    expect(resolved.circle).toBeNull();
    expect(resolved.location.remote).toBeNull();
    expect(resolved.location.folder).toBe(parent);
    // A child repo that is a member, and a circle whose name matches once the hash is stripped.
    expect(resolved.location.candidates).toEqual(expect.arrayContaining(["acme-widgets", "widgets-1a2b3c4d"]));

    const after = new Database(join(storage, "monet.db"));
    expect(circleNames(after)).toEqual(before);
    after.close();
  });

  it("an unmapped repo is offered the circles of other remotes in the same org", () => {
    const repo = makeRepo(join(root, "code", "billing"), "git@github.com:acme/billing.git");
    const db = store();
    db.prepare(`INSERT INTO remote_circle_map (remote_url, circle) VALUES (?, ?)`).run("github.com/acme/api", "acme");
    db.prepare(`INSERT INTO remote_circle_map (remote_url, circle) VALUES (?, ?)`).run("github.com/other/api", "other");
    db.close();
    const resolved = resolveSessionCircle(repo);
    expect(resolved.circle).toBeNull();
    expect(resolved.location.candidates).toEqual(["acme"]);
  });

  it("/ and home stay unassigned even when their legacy circles hold memory; home joined explicitly matches only itself", () => {
    const home = process.env.HOME!;
    const db = store();
    plantConcept(db, coreDeriveCircle("/"));
    plantConcept(db, coreDeriveCircle(home));
    db.close();

    expect(resolveSessionCircle("/").circle).toBeNull();
    expect(resolveSessionCircle(home).circle).toBeNull();
    const check = new Database(join(storage, "monet.db"));
    expect(check.prepare(`SELECT COUNT(*) AS n FROM folder_circle_map`).get()).toEqual({ n: 0 });
    check.close();

    const { location } = resolveSessionCircle(home);
    const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: null, circleLocation: location });
    engine.joinCircle("personal", { create: true });
    engine.close();
    expect(resolveSessionCircle(home).circle).toBe("personal");
    mkdirSync(join(home, "code"));
    expect(resolveSessionCircle(join(home, "code")).circle).toBeNull();
  });

  it("the legacy circles of / and home are never offered as name-match candidates", () => {
    const home = process.env.HOME!;
    const db = store();
    plantConcept(db, coreDeriveCircle(home)); // e.g. home-1a2b3c4d: name-matches anything called "home"
    plantConcept(db, coreDeriveCircle("/"));
    plantConcept(db, "home-notes"); // a real circle whose name matches
    db.close();

    const elsewhere = join(root, "elsewhere", "home");
    mkdirSync(elsewhere, { recursive: true });
    for (const dir of [home, elsewhere]) {
      const { circle, location } = resolveSessionCircle(dir);
      expect(circle).toBeNull();
      expect(location.candidates).toEqual(["home-notes"]);
    }
  });

  it("a legacy folder circle that holds memory is kept and its membership recorded", () => {
    const folder = join(root, "notes");
    mkdirSync(folder);
    const db = store();
    db.prepare(`INSERT INTO circle_aliases (from_name, to_name, status) VALUES (?, ?, 'active')`).run(coreDeriveCircle(folder), "notes");
    plantConcept(db, "notes");
    db.close();

    expect(resolveSessionCircle(folder).circle).toBe("notes");
    const check = new Database(join(storage, "monet.db"));
    expect(check.prepare(`SELECT folder_path, circle, explicit FROM folder_circle_map`).all()).toEqual([{ folder_path: folder, circle: "notes", explicit: 0 }]);
    check.close();
    // Recorded on its own, the member covers only that folder: a subfolder (which had its own,
    // empty, legacy circle before) is unassigned rather than silently moved into `notes`.
    mkdirSync(join(folder, "sub"));
    expect(resolveSessionCircle(join(folder, "sub")).circle).toBeNull();
  });

  describe("a parent folder whose legacy circle holds memory, with child repos beneath it", () => {
    // The shape that broke: `code`'s legacy slug is aliased to a project, a child repo has a legacy
    // circle of its own, another child has none.
    function plantTree(): { parent: string; child: string; bare: string } {
      const parent = join(root, "code");
      const child = makeRepo(join(parent, "materials"), null);
      const bare = join(parent, "scratch");
      mkdirSync(bare, { recursive: true });
      const db = store();
      db.prepare(`INSERT INTO circle_aliases (from_name, to_name, status) VALUES (?, ?, 'active')`).run(coreDeriveCircle(parent), "hq");
      plantConcept(db, "hq");
      plantConcept(db, coreDeriveCircle(child));
      db.close();
      return { parent, child, bare };
    }

    it("the child keeps its own legacy circle when the parent starts first", () => {
      const { parent, child, bare } = plantTree();
      expect(resolveSessionCircle(parent).circle).toBe("hq");
      expect(resolveSessionCircle(child).circle).toBe(coreDeriveCircle(child));
      expect(resolveSessionCircle(join(child, "src")).circle).toBe(coreDeriveCircle(child));
      // A child with no legacy circle of its own is unassigned, not silently put in the parent's.
      expect(resolveSessionCircle(bare).circle).toBeNull();
      expect(resolveSessionCircle(parent).circle).toBe("hq");
    });

    it("the child keeps its own legacy circle when the child starts first", () => {
      const { parent, child, bare } = plantTree();
      expect(resolveSessionCircle(child).circle).toBe(coreDeriveCircle(child));
      expect(resolveSessionCircle(parent).circle).toBe("hq");
      expect(resolveSessionCircle(child).circle).toBe(coreDeriveCircle(child));
      expect(resolveSessionCircle(bare).circle).toBeNull();
    });

    it("a member the user removed is not recorded again on the next start", () => {
      const { parent } = plantTree();
      const first = resolveSessionCircle(parent);
      expect(first.circle).toBe("hq");
      const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
      expect(engine.removeCircleMember(parent)).toEqual({ kind: "folder", member: parent, circle: "hq" });
      engine.close();
      const again = resolveSessionCircle(parent);
      expect(again.circle).toBeNull();
      const check = new Database(join(storage, "monet.db"));
      expect(check.prepare(`SELECT COUNT(*) AS n FROM folder_circle_map WHERE folder_path = ?`).get(parent)).toEqual({ n: 0 });
      check.close();
    });

    it("a removed remote member is not recorded again either", () => {
      const repo = makeRepo(join(root, "code", "tool"), "https://github.com/acme/tool");
      const db = store();
      plantConcept(db, "github.com-acme-tool");
      db.close();
      const first = resolveSessionCircle(repo);
      expect(first.circle).toBe("github.com-acme-tool");
      const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
      engine.removeCircleMember("github.com/acme/tool");
      engine.close();
      expect(resolveSessionCircle(repo).circle).toBeNull();
    });

    it("an explicit join of the parent folder claims the children beneath it", () => {
      const { parent, bare } = plantTree();
      const first = resolveSessionCircle(parent);
      const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
      engine.joinCircle("hq", { create: false });
      engine.close();
      expect(resolveSessionCircle(bare).circle).toBe("hq");
      const other = makeRepo(join(parent, "other"), null);
      expect(resolveSessionCircle(other).circle).toBe("hq");
    });

    it("under an explicit parent, a child with legacy memory of its own keeps its circle; one without joins the parent", () => {
      const { parent, child, bare } = plantTree();
      const first = resolveSessionCircle(parent);
      const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
      engine.joinCircle("hq", { create: false });
      engine.close();
      expect(resolveSessionCircle(child).circle).toBe(coreDeriveCircle(child));
      expect(resolveSessionCircle(join(child, "src")).circle).toBe(coreDeriveCircle(child));
      expect(resolveSessionCircle(bare).circle).toBe("hq");
    });

    it("under an explicit parent, a child whose own member was removed falls to the parent, not its legacy circle", () => {
      const { parent, child } = plantTree();
      expect(resolveSessionCircle(child).circle).toBe(coreDeriveCircle(child));
      const first = resolveSessionCircle(parent);
      const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
      engine.joinCircle("hq", { create: false });
      engine.removeCircleMember(child);
      engine.close();
      expect(resolveSessionCircle(child).circle).toBe("hq");
      const check = new Database(join(storage, "monet.db"));
      expect(check.prepare(`SELECT COUNT(*) AS n FROM folder_circle_map WHERE folder_path = ?`).get(child)).toEqual({ n: 0 });
      check.close();
    });

    it("an explicit join of a folder the legacy step recorded makes it claim the folders beneath", () => {
      const { parent, bare } = plantTree();
      const first = resolveSessionCircle(parent);
      expect(first.circle).toBe("hq");
      const check = new Database(join(storage, "monet.db"));
      const explicitOf = () => (check.prepare(`SELECT explicit FROM folder_circle_map WHERE folder_path = ?`).get(parent) as { explicit: number }).explicit;
      expect(explicitOf()).toBe(0);
      expect(resolveSessionCircle(bare).circle).toBeNull();
      const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
      engine.joinCircle("hq", { create: false });
      engine.close();
      expect(explicitOf()).toBe(1);
      check.close();
      expect(resolveSessionCircle(bare).circle).toBe("hq");
    });

    it("removing then joining again makes the join stick", () => {
      const { parent, bare } = plantTree();
      const first = resolveSessionCircle(parent);
      const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
      engine.removeCircleMember(parent);
      engine.joinCircle("hq", { create: false });
      engine.close();
      expect(resolveSessionCircle(parent).circle).toBe("hq");
      expect(resolveSessionCircle(bare).circle).toBe("hq");
    });
  });

  it("a legacy remote-derived circle that holds memory is kept and its remote recorded", () => {
    const repo = makeRepo(join(root, "code", "tool"), "https://github.com/acme/tool");
    const db = store();
    plantConcept(db, "github.com-acme-tool");
    db.close();
    expect(resolveSessionCircle(repo).circle).toBe("github.com-acme-tool");
    const check = new Database(join(storage, "monet.db"));
    expect(check.prepare(`SELECT circle FROM remote_circle_map WHERE remote_url = ?`).get("github.com/acme/tool")).toEqual({ circle: "github.com-acme-tool" });
    check.close();
  });

  it("MONET_CIRCLE naming the unassigned placeholder is refused when the session opens", () => {
    const dir = join(root, "anywhere");
    mkdirSync(dir);
    process.env.MONET_CIRCLE = UNASSIGNED_CIRCLE;
    try {
      const { circle, location } = resolveSessionCircle(dir);
      // An override is marked as such, so a member removal later leaves the session's circle alone.
      expect(location.forced).toBe(true);
      expect(() => new MonetCore(join(storage, "monet.db"), { defaultCircle: circle })).toThrow(/reserved placeholder/);
    } finally {
      delete process.env.MONET_CIRCLE;
    }
  });

  it("join once, and the next start resolves without asking", () => {
    const repo = makeRepo(join(root, "code", "fresh"), "git@github.com:acme/fresh.git");
    const first = resolveSessionCircle(repo);
    expect(first.circle).toBeNull();
    const engine = new MonetCore(join(storage, "monet.db"), { defaultCircle: first.circle, circleLocation: first.location });
    expect(engine.isUnassigned()).toBe(true);
    engine.joinCircle("fresh", { create: true });
    engine.close();
    expect(resolveSessionCircle(repo).circle).toBe("fresh");
    expect(resolveSessionCircle(join(repo, "src")).circle).toBe("fresh");
  });
});
