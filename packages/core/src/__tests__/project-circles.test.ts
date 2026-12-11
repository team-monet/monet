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

async function pair(c: MonetCore): Promise<{ call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; body: any }>; cleanup: () => Promise<void> }> {
  const server = new McpServer({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  registerMonetCoreTools(server, c, { autoPrewarm: false });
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
    return { isError: res.isError === true, body: body as any };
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
      expect(removed.body).toEqual({ action: "removed", member: "/work/notes", circle: "notes" });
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

describe("nearestFolderMember", () => {
  const rows = [
    { folder_path: "/work", circle: "work" },
    { folder_path: "/work/monet", circle: "monet" },
    { folder_path: "/", circle: "root" },
    { folder_path: "/home/me", circle: "personal" },
  ];
  it("longest containing prefix wins; sibling prefixes do not match", () => {
    expect(nearestFolderMember(rows, "/work/monet/monet/src", "/home/me")?.circle).toBe("monet");
    expect(nearestFolderMember(rows, "/work/other", "/home/me")?.circle).toBe("work");
    expect(nearestFolderMember(rows, "/work/monet-site", "/home/me")?.circle).toBe("work");
  });
  it("root and home match only themselves", () => {
    expect(nearestFolderMember(rows, "/", "/home/me")?.circle).toBe("root");
    expect(nearestFolderMember(rows, "/tmp/x", "/home/me")).toBeNull();
    expect(nearestFolderMember(rows, "/home/me", "/home/me")?.circle).toBe("personal");
    expect(nearestFolderMember(rows, "/home/me/code", "/home/me")).toBeNull();
  });
});
