/**
 * Project circles: a session's location joins a project explicitly, and nothing mints a circle
 * silently. Covers the engine's membership surface and the MCP layer's refusals and
 * `memory_circle_manage` create/join/members/remove/list, plus rename/merge carrying members.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MonetCore } from "../engine";
import { registerMonetCoreTools } from "../mcp-server";
import { UNASSIGNED_CIRCLE, nearestFolderMember, type CircleLocation } from "../circle-members";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "monet-project-circles-"));
  tmpDirs.push(dir);
  return join(dir, "monet.db");
}

const repoLocation: CircleLocation = { remote: "github.com/acme/api", folder: "/work/api", candidates: ["acme"] };

function core(path: string, defaultCircle: string | null, circleLocation?: CircleLocation): MonetCore {
  return new MonetCore(path, { tauAttach: 1.1, tauAmbiguous: 1.1, defaultCircle, ...(circleLocation ? { circleLocation } : {}) });
}

async function pair(c: MonetCore, opts: { autoPrewarm?: boolean } = {}): Promise<{ call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; body: any; extra: string[] }>; cleanup: () => Promise<void> }> {
  const server = new McpServer({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  registerMonetCoreTools(server, c, { autoPrewarm: opts.autoPrewarm ?? false });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "c", version: "0" });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    let body: unknown;
    try {
      body = JSON.parse(res.content[0].text);
    } catch {
      body = res.content[0].text;
    }
    return { isError: res.isError === true, body: body as any, extra: res.content.slice(1).map((item) => item.text) };
  };
  return { call, cleanup: async () => { await client.close(); c.close(); } };
}

const conceptCount = (c: MonetCore, circle: string): number => c.stats(circle).concepts;

describe("unassigned session", () => {
  it("agent_context says unassigned with candidates; reads work; writes are refused with an actionable result", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.declare({ species: "rule", stage: "deploy", content: "Ask before deploying.", severity: "advisory", scope: "domain", circle: "*" });
    seed.close();

    const c = core(path, null, repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      const ctx = await call("agent_context");
      expect(ctx.body.circle).toBeNull();
      expect(ctx.body.unassigned.candidates).toEqual(["acme"]);
      expect(ctx.body.unassigned.instruction).toMatch(/memory_circle_manage/);

      // Global rules still deliver.
      const lookup = await call("stage_lookup", { stage: "deploy" });
      expect(lookup.isError).toBe(false);
      expect(JSON.stringify(lookup.body)).toContain("Ask before deploying.");
      expect((await call("memory_search", { query: "deploy" })).isError).toBe(false);

      for (const [tool, args] of [
        ["memory_store", { content: "a fact with no project" }],
        ["memory_checkpoint", { inbox: "a find" }],
        ["memory_declare", { species: "principle", content: "global but homeless", circle: "*" }],
      ] as const) {
        const r = await call(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.body.refused, tool).toBe("unassigned");
        expect(r.body.location).toEqual({ remote: "github.com/acme/api", folder: "/work/api" });
        expect(r.body.candidates).toEqual(["acme"]);
      }
      expect(conceptCount(c, UNASSIGNED_CIRCLE)).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it("an explicit unknown circle is refused, an existing one is accepted", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.store("acme exists");
    seed.close();
    const c = core(path, null, repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      const unknown = await call("memory_store", { content: "typo target", circle: "acmee" });
      expect(unknown.isError).toBe(true);
      expect(unknown.body.refused).toBe("unknown-circle");
      expect(c.circleExists("acmee")).toBe(false);
      expect((await call("memory_store", { content: "explicitly acme", circle: "acme" })).isError).toBe(false);
      expect(conceptCount(c, "acme")).toBe(2);
      // reassign's destination must exist too.
      const moved = await call("memory_reassign_circle", { id: "x", toCircle: "nowhere", circle: "acme" });
      expect(moved.body.refused).toBe("unknown-circle");
    } finally {
      await cleanup();
    }
  });

  it("a host without a location keeps the original behaviour (explicit new circles are created)", async () => {
    const c = core(dbPath(), "default");
    const { call, cleanup } = await pair(c);
    try {
      expect((await call("memory_store", { content: "minted on purpose", circle: "brand-new" })).isError).toBe(false);
      expect(conceptCount(c, "brand-new")).toBe(1);
    } finally {
      await cleanup();
    }
  });
});

/** Every `table.column` holding the unassigned placeholder, across every table in the store. */
function unassignedRows(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    const hits: string[] = [];
    for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>) {
      for (const { name: column } of db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>) {
        const { n } = db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE instr(CAST("${column}" AS TEXT), ?) > 0`).get(UNASSIGNED_CIRCLE) as { n: number };
        if (n > 0) hits.push(`${name}.${column}`);
      }
    }
    return hits.sort();
  } finally {
    db.close();
  }
}

describe("reads in an unassigned session", () => {
  // Reads do write — memory_fetch bumps usefulness and its activity component, and every call is a
  // moment in the ledger — so this checks the store itself rather than trusting that they do not.
  async function readEverything(path: string, momentSpoolPath?: string): Promise<number> {
    const seed = core(path, "acme");
    await seed.store("the deploy pipeline uses a blue green rollout");
    await seed.store("the deploy pipeline needs approval from ops");
    await seed.declare({ species: "rule", stage: "deploy", content: "Ask before deploying.", severity: "advisory", scope: "domain", circle: "*" });
    seed.close();
    const c = new MonetCore(path, {
      tauAttach: 1.1, tauAmbiguous: 1.1, defaultCircle: null, circleLocation: { remote: null, folder: "/" },
      ...(momentSpoolPath !== undefined ? { momentSpoolPath } : {}),
    });
    const { call, cleanup } = await pair(c);
    let fetched = 0;
    try {
      const found = await call("memory_search", { query: "deploy pipeline" });
      for (const card of found.body.results) {
        expect((await call("memory_fetch", { id: card.id })).isError).toBe(false);
        fetched++;
      }
      await call("memory_fetch", { id: found.body.results[0].id, observations: true });
      await call("agent_context");
      await call("stage_lookup", { stage: "deploy" });
      await call("memory_overview");
      await call("memory_list");
      if (momentSpoolPath !== undefined) c.momentConformance(); // folds the spool into the ledger tables
    } finally {
      await cleanup();
    }
    return fetched;
  }

  it("search and fetch write no row under the unassigned placeholder in any table", async () => {
    const path = dbPath();
    expect(await readEverything(path)).toBeGreaterThan(0);
    expect(unassignedRows(path)).toEqual([]);
  });

  it("with the moment ledger on, the placeholder appears only in its call telemetry", async () => {
    const path = dbPath();
    expect(await readEverything(path, join(path, "..", "moments.jsonl"))).toBeGreaterThan(0);
    // The ledger records which project a call ran in; for a session in none, that is the placeholder
    // — a recorded fact ("no project"), distinct from NULL ("not recorded"). Nothing else carries it.
    expect(unassignedRows(path)).toEqual(["governed_moments.circle", "moment_reads.circle"]);
  });
});

describe("memory_circle_manage project actions", () => {
  it("join makes the location a member and the same session can write at once", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.store("acme exists");
    seed.close();
    const c = core(path, null, repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      expect((await call("memory_circle_manage", { action: "join", circle: "nope" })).isError).toBe(true);
      const joined = await call("memory_circle_manage", { action: "join", circle: "acme" });
      expect(joined.body).toEqual({ action: "joined", circle: "acme", member: "github.com/acme/api" });
      expect((await call("memory_store", { content: "now it lands" })).isError).toBe(false);
      expect(conceptCount(c, "acme")).toBe(2);
      expect((await call("agent_context")).body.circle).toBe("acme");
      expect((await call("memory_circle_manage", { action: "members" })).body).toEqual({ circle: "acme", members: ["github.com/acme/api"] });
    } finally {
      await cleanup();
    }
  });

  it("create refuses an existing name, records a folder when there is no remote, and list shows members", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.store("acme exists");
    seed.close();
    const c = core(path, null, { remote: null, folder: "/work/notes" });
    const { call, cleanup } = await pair(c);
    try {
      expect((await call("memory_circle_manage", { action: "create", circle: "acme" })).isError).toBe(true);
      expect((await call("memory_circle_manage", { action: "create", circle: "*" })).isError).toBe(true);
      const created = await call("memory_circle_manage", { action: "create", circle: "notes" });
      expect(created.body).toEqual({ action: "created", circle: "notes", member: "/work/notes" });
      expect(c.circleExists("notes")).toBe(true);
      const list = await call("memory_circle_manage", { action: "list" });
      expect(list.body.members).toEqual({ notes: ["/work/notes"] });
      const removed = await call("memory_circle_manage", { action: "remove", member: "/work/notes" });
      expect(removed.body).toEqual({ action: "removed", member: "/work/notes", circle: "notes", sessionCircle: null });
      expect((await call("memory_circle_manage", { action: "remove", member: "/work/notes" })).isError).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it("rename and merge carry members along", async () => {
    const path = dbPath();
    const a = core(path, "acme", repoLocation);
    await a.store("acme exists");
    await a.store("beta exists", { circle: "beta" });
    a.joinCircle("acme", { create: false });
    a.close();
    const c = core(path, "beta", { remote: null, folder: "/work/beta" });
    c.joinCircle("beta", { create: false });

    c.renameCircle("acme", "acme-platform");
    expect(c.listCircleMembers("acme-platform").map((m) => m.member)).toEqual(["github.com/acme/api"]);
    expect(c.listCircleMembers("acme")).toEqual(c.listCircleMembers("acme-platform")); // alias resolves

    await c.mergeCircle("beta", "acme-platform");
    expect(c.listCircleMembers("acme-platform").map((m) => m.member).sort()).toEqual(["/work/beta", "github.com/acme/api"]);
    expect(c.listCircleMembers().filter((m) => m.circle === "beta")).toEqual([]);
    c.close();
  });

  it("a circle that has only members can be renamed", () => {
    const c = core(dbPath(), null, repoLocation);
    c.joinCircle("fresh", { create: true });
    expect(c.isUnassigned()).toBe(false);
    expect(c.renameCircle("fresh", "fresher").action).toBe("renamed");
    expect(c.listCircleMembers("fresher").map((m) => m.member)).toEqual(["github.com/acme/api"]);
    c.close();
  });
});

describe("a session is assigned only while a member assigns it", () => {
  it("removing the session's own member unassigns it at once: agent_context says so and the next write is refused", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.store("acme exists");
    seed.close();
    const c = core(path, null, repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      expect((await call("memory_circle_manage", { action: "join", circle: "acme" })).isError).toBe(false);
      expect((await call("memory_store", { content: "written while a member" })).isError).toBe(false);
      const removed = await call("memory_circle_manage", { action: "remove", member: "github.com/acme/api" });
      expect(removed.body).toEqual({ action: "removed", member: "github.com/acme/api", circle: "acme", sessionCircle: null });
      expect((await call("agent_context")).body.circle).toBeNull();
      const write = await call("memory_store", { content: "written after the remove" });
      expect(write.isError).toBe(true);
      expect(write.body.refused).toBe("unassigned");
      expect(conceptCount(c, "acme")).toBe(2);
    } finally {
      await cleanup();
    }
  });

  it("a project created and then emptied is not re-created by the next write", async () => {
    const c = core(dbPath(), null, repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      expect((await call("memory_circle_manage", { action: "create", circle: "fresh" })).isError).toBe(false);
      await call("memory_circle_manage", { action: "remove", member: "github.com/acme/api" });
      expect(c.circleExists("fresh")).toBe(false);
      const plain = await call("memory_store", { content: "a fact" });
      expect(plain.body.refused).toBe("unassigned");
      const named = await call("memory_store", { content: "a fact", circle: "fresh" });
      expect(named.body.refused).toBe("unknown-circle");
      expect(c.circleExists("fresh")).toBe(false);
      expect(conceptCount(c, "fresh")).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it("removing another location's member leaves the session alone; losing its own remote falls to an explicit parent folder", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.store("acme exists");
    await seed.store("work exists", { circle: "work" });
    seed.close();
    const parent = core(path, null, { remote: null, folder: "/work" });
    parent.joinCircle("work", { create: false });
    parent.close();
    const other = core(path, null, { remote: null, folder: "/elsewhere" });
    other.joinCircle("acme", { create: false });
    other.close();
    const c = core(path, null, repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      await call("memory_circle_manage", { action: "join", circle: "acme" });
      const unrelated = await call("memory_circle_manage", { action: "remove", member: "/elsewhere" });
      expect(unrelated.body.sessionCircle).toBeUndefined();
      expect(c.getDefaultCircle()).toBe("acme");
      const own = await call("memory_circle_manage", { action: "remove", member: "github.com/acme/api" });
      expect(own.body.sessionCircle).toBe("work");
      expect((await call("agent_context")).body.circle).toBe("work");
    } finally {
      await cleanup();
    }
  });

  it("an operator override (forced) is not membership: a remove leaves the session's circle alone", async () => {
    const path = dbPath();
    const c = core(path, "acme", { ...repoLocation, forced: true });
    await c.store("acme exists");
    c.joinCircle("acme", { create: false });
    c.removeCircleMember("github.com/acme/api");
    expect(c.isUnassigned()).toBe(false);
    expect(c.getDefaultCircle()).toBe("acme");
    c.close();
  });

  it("rename and merge of the session's own circle: the session follows the alias", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.store("acme exists");
    await seed.store("beta exists", { circle: "beta" });
    seed.close();
    const c = core(path, null, repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      await call("memory_circle_manage", { action: "join", circle: "acme" });
      await call("memory_circle_manage", { action: "rename", circle: "acme", to: "acme-platform" });
      expect((await call("agent_context")).body.circle).toBe("acme-platform");
      await call("memory_circle_manage", { action: "merge", circle: "acme-platform", to: "beta" });
      expect((await call("agent_context")).body.circle).toBe("beta");
      expect((await call("memory_store", { content: "after the merge" })).isError).toBe(false);
      expect(c.listCircleMembers("beta").map((m) => m.member)).toEqual(["github.com/acme/api"]);
    } finally {
      await cleanup();
    }
  });
});

describe("a circle change orients the session in the circle it now writes to", () => {
  /** A store whose `acme` and `work` circles each hold a circle-local rule at their own stage. */
  async function seedStages(path: string): Promise<void> {
    const a = core(path, "acme");
    await a.declare({ species: "rule", stage: "acme deploy", content: "Ask before deploying acme.", severity: "advisory", scope: "domain" });
    a.close();
    const w = core(path, "work");
    await w.declare({ species: "rule", stage: "work release", content: "Tag every work release.", severity: "advisory", scope: "domain" });
    w.close();
  }
  const orientation = (extra: string[]): any => {
    const item = extra.find((text) => text.startsWith("{") && text.includes('"orientation"'));
    return item === undefined ? undefined : JSON.parse(item).orientation;
  };

  for (const autoPrewarm of [true, false]) {
    it(`unassigned → agent_context → join carries the destination's stage index (autoPrewarm ${autoPrewarm})`, async () => {
      const path = dbPath();
      await seedStages(path);
      const { call, cleanup } = await pair(core(path, null, repoLocation), { autoPrewarm });
      try {
        const ctx = await call("agent_context");
        expect(ctx.body.circle).toBeNull();
        expect(ctx.body.stageIndex ?? []).not.toContain("acme deploy");
        const joined = await call("memory_circle_manage", { action: "join", circle: "acme" });
        expect(joined.body.circle).toBe("acme");
        const o = orientation(joined.extra);
        expect(o.circle).toBe("acme");
        expect(o.stageIndex).toContain("acme deploy");
        expect(o.unassigned).toBeUndefined();
        // Joining the circle the session is already in changes nothing, so carries nothing.
        expect(orientation((await call("memory_circle_manage", { action: "join", circle: "acme" })).extra)).toBeUndefined();
      } finally {
        await cleanup();
      }
    });
  }

  it("create carries the new project's orientation", async () => {
    const path = dbPath();
    await seedStages(path);
    const { call, cleanup } = await pair(core(path, null, repoLocation), { autoPrewarm: true });
    try {
      const created = await call("memory_circle_manage", { action: "create", circle: "fresh" });
      expect(created.isError).toBe(false);
      const o = orientation(created.extra);
      expect(o.circle).toBe("fresh");
      expect(o.unassigned).toBeUndefined();
      // No stale prewarm block for the old unassigned scope rides along.
      expect(created.extra.some((text) => text.includes("auto-prewarm"))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it("a remove that falls to an explicit parent carries the parent's orientation; one that changes nothing carries none", async () => {
    const path = dbPath();
    await seedStages(path);
    const parent = core(path, null, { remote: null, folder: "/work" });
    parent.joinCircle("work", { create: false });
    parent.close();
    const other = core(path, null, { remote: null, folder: "/elsewhere" });
    other.joinCircle("acme", { create: false });
    other.close();
    const { call, cleanup } = await pair(core(path, null, repoLocation), { autoPrewarm: true });
    try {
      await call("memory_circle_manage", { action: "join", circle: "acme" });
      expect(orientation((await call("memory_circle_manage", { action: "remove", member: "/elsewhere" })).extra)).toBeUndefined();
      const fell = await call("memory_circle_manage", { action: "remove", member: "github.com/acme/api" });
      expect(fell.body.sessionCircle).toBe("work");
      const o = orientation(fell.extra);
      expect(o.circle).toBe("work");
      expect(o.stageIndex).toContain("work release");
      expect(o.stageIndex ?? []).not.toContain("acme deploy");
    } finally {
      await cleanup();
    }
  });
});

describe("circle names that are Object.prototype property names", () => {
  it("list works with projects named `constructor` and `__proto__`", async () => {
    const path = dbPath();
    for (const [name, folder] of [["constructor", "/work/a"], ["__proto__", "/work/b"]]) {
      const c = core(path, null, { remote: null, folder });
      c.joinCircle(name, { create: true });
      c.close();
    }
    const { call, cleanup } = await pair(core(path, null, { remote: null, folder: "/work/c" }));
    try {
      const list = await call("memory_circle_manage", { action: "list" });
      expect(list.isError).toBe(false);
      expect(list.body.members.constructor).toEqual(["/work/a"]);
      expect(Object.getOwnPropertyDescriptor(list.body.members, "__proto__")?.value).toEqual(["/work/b"]);
    } finally {
      await cleanup();
    }
  });
});

describe("nearestFolderMember", () => {
  const rows = [
    { folder_path: "/work", circle: "work", explicit: 1 },
    { folder_path: "/work/monet", circle: "monet", explicit: 1 },
    { folder_path: "/", circle: "root", explicit: 1 },
    { folder_path: "/home/me", circle: "personal", explicit: 1 },
  ];
  const at = (dir: string, folder = dir) => nearestFolderMember(rows, dir, "/home/me", folder)?.circle ?? null;
  it("longest containing prefix wins; sibling prefixes do not match", () => {
    expect(at("/work/monet/monet/src")).toBe("monet");
    expect(at("/work/other")).toBe("work");
    expect(at("/work/monet-site")).toBe("work");
  });
  it("root and home match only themselves", () => {
    expect(at("/")).toBe("root");
    expect(at("/tmp/x")).toBeNull();
    expect(at("/home/me")).toBe("personal");
    expect(at("/home/me/code")).toBeNull();
  });
  it("a recorded (non-explicit) folder matches only its own location folder, never what lies beneath", () => {
    const recorded = [{ folder_path: "/code", circle: "hq", explicit: 0 }];
    expect(nearestFolderMember(recorded, "/code", "/home/me", "/code")?.circle).toBe("hq");
    expect(nearestFolderMember(recorded, "/code/materials", "/home/me", "/code/materials")).toBeNull();
    // A session in a subfolder of the recorded location (a git top level) still matches it.
    expect(nearestFolderMember(recorded, "/code/src", "/home/me", "/code")?.circle).toBe("hq");
  });
});

describe("membership record", () => {
  it("join marks a folder explicit; remove records the removal; a later create or join there clears it", () => {
    const path = dbPath();
    const c = core(path, null, { remote: null, folder: "/work/notes" });
    c.joinCircle("notes", { create: true });
    const db = new Database(path);
    expect(db.prepare(`SELECT folder_path, circle, explicit FROM folder_circle_map`).all()).toEqual([{ folder_path: "/work/notes", circle: "notes", explicit: 1 }]);
    c.removeCircleMember("/work/notes");
    expect(db.prepare(`SELECT kind, member FROM circle_member_removals`).all()).toEqual([{ kind: "folder", member: "/work/notes" }]);
    c.joinCircle("notes2", { create: true });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM circle_member_removals`).get()).toEqual({ n: 0 });
    db.close();
    c.close();
  });

  it("a folder table created before the explicit column gains it, and its rows read as not explicit", () => {
    const path = dbPath();
    const db = new Database(path);
    db.exec(`CREATE TABLE folder_circle_map (folder_path TEXT PRIMARY KEY, circle TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000))`);
    db.prepare(`INSERT INTO folder_circle_map (folder_path, circle) VALUES (?, ?)`).run("/code", "hq");
    db.close();
    core(path, "seed").close();
    const check = new Database(path);
    expect(check.prepare(`SELECT folder_path, circle, explicit FROM folder_circle_map`).all()).toEqual([{ folder_path: "/code", circle: "hq", explicit: 0 }]);
    check.close();
  });
});

describe("the unassigned placeholder is never a circle", () => {
  const reserved = /reserved placeholder/;
  it("refuses it as a default circle (defaultCircle / MONET_CIRCLE)", () => {
    expect(() => core(dbPath(), UNASSIGNED_CIRCLE)).toThrow(reserved);
  });

  it("refuses rename and merge into or out of it, archive, and reassign into it", async () => {
    const c = core(dbPath(), "acme");
    const id = (await c.store("acme exists")).conceptId!;
    expect(() => c.renameCircle("acme", UNASSIGNED_CIRCLE)).toThrow(reserved);
    expect(() => c.renameCircle(UNASSIGNED_CIRCLE, "acme2")).toThrow(reserved);
    await expect(c.mergeCircle("acme", UNASSIGNED_CIRCLE)).rejects.toThrow(reserved);
    await expect(c.mergeCircle(UNASSIGNED_CIRCLE, "acme")).rejects.toThrow(reserved);
    expect(() => c.archiveCircle(UNASSIGNED_CIRCLE)).toThrow(reserved);
    expect(() => c.reassignCircle(id, UNASSIGNED_CIRCLE)).toThrow(reserved);
    expect(conceptCount(c, UNASSIGNED_CIRCLE)).toBe(0);
    c.close();
  });

  it("refuses it as an explicit write target, even for a host that passes no location", async () => {
    const c = core(dbPath(), "acme");
    await expect(c.store("into the placeholder", { circle: UNASSIGNED_CIRCLE })).rejects.toThrow(reserved);
    await expect(c.captureFind("a find", { circle: UNASSIGNED_CIRCLE })).rejects.toThrow(reserved);
    expect(conceptCount(c, UNASSIGNED_CIRCLE)).toBe(0);
    c.close();
  });

  it("refuses it as a create or join target and as an explicit circle over MCP", async () => {
    const path = dbPath();
    const seed = core(path, "acme");
    await seed.store("acme exists");
    seed.close();
    const c = core(path, "acme", repoLocation);
    const { call, cleanup } = await pair(c);
    try {
      for (const action of ["create", "join"]) {
        const r = await call("memory_circle_manage", { action, circle: UNASSIGNED_CIRCLE });
        expect(r.isError).toBe(true);
      }
      const rename = await call("memory_circle_manage", { action: "rename", circle: "acme", to: UNASSIGNED_CIRCLE });
      expect(rename.isError).toBe(true);
      expect(JSON.stringify(rename.body)).toMatch(reserved);
      const merge = await call("memory_circle_manage", { action: "merge", circle: "acme", to: UNASSIGNED_CIRCLE });
      expect(merge.isError).toBe(true);
      const store = await call("memory_store", { content: "into the placeholder", circle: UNASSIGNED_CIRCLE });
      expect(store.isError).toBe(true);
      expect(conceptCount(c, UNASSIGNED_CIRCLE)).toBe(0);
    } finally {
      await cleanup();
    }
  });
});
