/**
 * Cross-project rule management: one listing of every live rule across circles (memory_overview
 * rules:true), and a rule's reach changed by id from any session (memory_declare id + circle).
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MonetCore } from "../engine";
import { registerMonetCoreTools } from "../mcp-server";
import type { CircleLocation } from "../circle-members";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "monet-rule-reach-"));
  tmpDirs.push(dir);
  return join(dir, "monet.db");
}

function core(path: string, defaultCircle: string | null, circleLocation?: CircleLocation): MonetCore {
  return new MonetCore(path, { tauAttach: 1.1, tauAmbiguous: 1.1, defaultCircle, ...(circleLocation ? { circleLocation } : {}) });
}

async function pair(c: MonetCore) {
  const server = new McpServer({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  registerMonetCoreTools(server, c, { autoPrewarm: false });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "c", version: "0" });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; body: any }> => {
    const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    let body: unknown;
    try {
      body = JSON.parse(res.content[0].text);
    } catch {
      body = res.content[0].text;
    }
    return { isError: res.isError === true, body };
  };
  return { call, cleanup: async () => { await client.close(); c.close(); } };
}

/**
 * Three projects. `alpha` holds a correction-origin rule and a declared one; `beta` holds a local
 * rule of the same stage as a global one homed in alpha; `gamma` exists so a session can stand in a
 * third project.
 */
async function seed(path: string): Promise<{ alphaLint: string; alphaGlobal: string; betaPush: string }> {
  const a = core(path, "alpha");
  const lint = await a.store("Run the linter before every commit.", { kind: "rule", rule: { stage: "git commit", scope: "domain" } });
  const global = await a.declare({ species: "rule", stage: "git push", content: "Never force-push.", severity: "advisory", scope: "domain", circle: "*" });
  await a.store("beta exists", { circle: "beta" });
  await a.store("gamma exists", { circle: "gamma" });
  a.close();
  const b = core(path, "beta");
  const push = await b.declare({ species: "rule", stage: "git push", content: "Do not force-push to main.", severity: "advisory", scope: "domain" });
  b.close();
  return { alphaLint: lint.conceptId, alphaGlobal: (global as { conceptId: string }).conceptId, betaPush: (push as { conceptId: string }).conceptId };
}

const gammaLocation: CircleLocation = { remote: "github.com/acme/gamma", folder: "/work/gamma" };

describe("memory_overview rules:true", () => {
  it("lists every live rule across circles, grouped by stage, global first within a stage", async () => {
    const path = dbPath();
    const ids = await seed(path);
    const { call, cleanup } = await pair(core(path, "gamma", gammaLocation));
    try {
      const all = await call("memory_overview", { rules: true });
      expect(all.isError).toBe(false);
      expect(all.body.total).toBe(3);
      expect(all.body.stages).toEqual([
        {
          stage: "git commit",
          rules: [{ id: ids.alphaLint, title: expect.any(String), circle: "alpha", binding: "local", severity: "advisory", origin: "correction" }],
        },
        {
          stage: "git push",
          rules: [
            { id: ids.alphaGlobal, title: expect.any(String), circle: "alpha", binding: "*", severity: "advisory", origin: "declaration" },
            { id: ids.betaPush, title: expect.any(String), circle: "beta", binding: "local", severity: "advisory", origin: "declaration" },
          ],
        },
      ]);

      // circle: rules homed there plus the global ones it receives.
      const beta = await call("memory_overview", { rules: true, circle: "beta" });
      expect(beta.body.stages.flatMap((s: any) => s.rules.map((r: any) => r.id)).sort()).toEqual([ids.alphaGlobal, ids.betaPush].sort());
      const commit = await call("memory_overview", { rules: true, stage: "git commit" });
      expect(commit.body.stages.map((s: any) => s.stage)).toEqual(["git commit"]);
      expect((await call("memory_overview", { rules: true, stage: "no such stage" })).isError).toBe(true);
      expect((await call("memory_overview", { stage: "git commit" })).isError).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it("when the list is cut to fit, says how to see the rest", async () => {
    const c = core(dbPath(), "gamma", gammaLocation);
    const many = Array.from({ length: 600 }, (_, i) => ({
      stage: `stage ${i % 7}`, id: `rule-${i}`, title: `A rule title long enough to take some room, number ${i}`,
      circle: "alpha", binding: "alpha", severity: "advisory", origin: "declaration",
    }));
    (c as unknown as { listLiveRules: () => typeof many }).listLiveRules = () => many;
    const { call, cleanup } = await pair(c);
    try {
      const cut = await call("memory_overview", { rules: true });
      expect(cut.body.total).toBe(600);
      expect(cut.body.rulesOmitted).toBeGreaterThan(0);
      expect(cut.body.rulesOmittedHint).toMatch(/`circle`.*`stage`/);
    } finally {
      await cleanup();
    }
  });
});

describe("memory_declare id: reach by id from any session", () => {
  it("widens a rule homed in another project, delivers it elsewhere, and narrows it back", async () => {
    const path = dbPath();
    const ids = await seed(path);
    const { call, cleanup } = await pair(core(path, "gamma", gammaLocation));
    const delivered = async (circle: string): Promise<string[]> =>
      ((await call("stage_lookup", { stage: "git commit", circle })).body.rules ?? []).map((r: any) => r.conceptId);
    try {
      expect(await delivered("beta")).toEqual([]);
      expect(await delivered("alpha")).toEqual([ids.alphaLint]);

      const widened = await call("memory_declare", { species: "rule", id: ids.alphaLint, circle: "*" });
      expect(widened.isError).toBe(false);
      expect(widened.body).toMatchObject({
        circle: "alpha",
        action: "widened",
        conceptId: ids.alphaLint,
        binding: { circle: "*", origin: "declaration" },
        previousCircle: "alpha",
        previousOrigin: "correction",
      });
      expect(await delivered("beta")).toEqual([ids.alphaLint]);
      expect(await delivered("gamma")).toEqual([ids.alphaLint]);
      // Still one rule, still homed in alpha: no second rule was declared in gamma.
      const listed = await call("memory_overview", { rules: true, stage: "git commit" });
      expect(listed.body.stages[0].rules).toEqual([expect.objectContaining({ id: ids.alphaLint, circle: "alpha", binding: "*" })]);

      const again = await call("memory_declare", { species: "rule", id: ids.alphaLint, circle: "*" });
      expect(again.body.action).toBe("unchanged");

      const narrowed = await call("memory_declare", { species: "rule", id: ids.alphaLint, circle: "alpha" });
      expect(narrowed.body).toMatchObject({ action: "narrowed", narrowedFromBreadth: true, previousCircle: "*", binding: { circle: "alpha" } });
      expect(narrowed.body.guidance).toMatch(/BREADTH NARROWED/);
      expect(await delivered("beta")).toEqual([]);
      expect(await delivered("alpha")).toEqual([ids.alphaLint]);
    } finally {
      await cleanup();
    }
  });

  it("works from an unassigned session, and refuses anything but a reach change", async () => {
    const path = dbPath();
    const ids = await seed(path);
    const { call, cleanup } = await pair(core(path, null, { remote: null, folder: "/" }));
    try {
      const refused = async (args: Record<string, unknown>): Promise<string> => {
        const r = await call("memory_declare", { species: "rule", id: ids.betaPush, ...args });
        expect(r.isError, JSON.stringify(args)).toBe(true);
        return String(r.body);
      };
      expect(await refused({})).toMatch(/needs `circle`/);
      expect(await refused({ circle: "gamma" })).toMatch(/home circle \('beta'\)/);
      expect(await refused({ circle: "*", content: "restated" })).toMatch(/content cannot ride along/);
      expect(await refused({ circle: "*", withdraw: ids.betaPush })).toMatch(/not both/);
      expect((await call("memory_declare", { id: ids.betaPush, circle: "*" })).isError).toBe(true);

      const widened = await call("memory_declare", { species: "rule", id: ids.betaPush, circle: "*" });
      expect(widened.isError).toBe(false);
      expect(widened.body.action).toBe("widened");

      // A withdrawn rule changes reach only after it is restored.
      expect((await call("memory_declare", { withdraw: ids.betaPush, circle: "beta" })).isError).toBe(false);
      expect(await refused({ circle: "beta" })).toMatch(/withdrawn/);
    } finally {
      await cleanup();
    }
  });
});
