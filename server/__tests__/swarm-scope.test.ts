import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { createSwarmBoard, readSwarmBoardView } from "../../shared/swarm-board.ts";
import { computeSwarmAuthoritativeCapacity } from "../../shared/swarm-capacity.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { SWARM_LABEL_KEYS } from "../../shared/swarm-scope.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";
import {
  buildSwarmActorFromContext, noteSwarmEvictionBoundary, resolveLiveSwarmContext, scanSwarmHostAgents, toSwarmCapacityAgents,
  type LiveSwarmContextResult, type ResolveLiveSwarmContextInput, type SwarmHostScanResult,
} from "../swarm-scope.ts";

const homeDir = "/home/test";
const settings = {
  ...DEFAULT_TEAM_SETTINGS, swarmMode: buildSwarmModeTogglePatch(undefined, true, { durationHours: null }),
};
const run = { runId: "run", generation: 3 };
const role = { [LABEL_KEYS.role]: "Backend", [SWARM_LABEL_KEYS.runId]: run.runId };
const root = { id: "root", status: "idle", cwd: homeDir + "/project", workspaceId: "main" } as const;
const base = { settings, homeDir, authorizedLeadAgentIds: new Set(["lead"]), allowLeadSpawn: true, hasNativeCreate: true };
type Row = Partial<HostAgent> & { id: string; parentServerId?: string; archived?: boolean; pendingPermission?: boolean; pendingPermissionsCount?: number };
type PageOptions = HostAgentListOptions & { limit?: number; cursor?: string; includeArchived?: boolean };

function child(id: string, parentAgentId = "root", patch: Partial<Row> = {}): Row {
  return { id, parentAgentId, status: "running", labels: role, workspaceId: "worktree", ...patch };
}

function entries(...rows: Row[]) {
  return rows.map(agent => ({ agent }));
}

function host(rows: Row[], options: {
  list?: (page: PageOptions) => unknown;
  refresh?: (id: string) => unknown;
  serverId?: (id: string) => string | undefined;
} = {}) {
  const pages: PageOptions[] = [];
  const refreshes: string[] = [];
  const paseo = { agents: {
    list: async (page: PageOptions) => {
      pages.push(page);
      return options.list ? options.list(page) : { entries: entries(...rows) };
    },
    ref: (id: string) => ({
      address: { serverId: options.serverId ? options.serverId(id) : " local " },
      refresh: async () => {
        refreshes.push(id);
        return options.refresh ? options.refresh(id) : null;
      },
    }),
  } } as unknown as HostPaseoApi;
  return { paseo, pages, refreshes };
}

function resolve(paseo: HostPaseoApi, actorAgentId: string, patch: Partial<ResolveLiveSwarmContextInput> = {}) {
  return resolveLiveSwarmContext(paseo, { ...base, actorAgentId, ...patch });
}

function success(result: LiveSwarmContextResult) {
  if (!result.ok) assert.fail(result.code);
  return result;
}

function scanFailed(scan: SwarmHostScanResult, errorCode: string) {
  assert.deepEqual(scan, {
    ok: false, errorCode, truncated: errorCode === "scan-truncated", agentsById: new Map(), liveAgentsById: new Map(),
  });
}

test("scan normalizes SDK fields, quoted labels, metadata and permission counts across pages", async () => {
  const updatedAt = "2026-12-01T01:02:03.000Z";
  const actor: Row = {
    id: "helper", status: "idle", title: "QA", provider: "codex", model: "m1", updatedAt,
    labels: { ['"' + PARENT_AGENT_ID_LABEL + '"']: " lead ", ["'paseo.parent-server-id'"]: " local " },
    metadata: { [METADATA_KEYS.roleId]: "QA", [SWARM_LABEL_KEYS.dispatchId]: " d1 ", workspaceId: "w", cwd: "/repo" },
    pendingPermissions: [{}, {}] as HostAgent["pendingPermissions"], waitingOn: 1, nextTurnPending: true,
  };
  const { paseo, pages } = host([], {
    list: ({ page }) => page?.cursor
      ? { entries: entries(actor, child("old", "root", { archivedAt: updatedAt })), pageInfo: { nextCursor: null } }
      : { entries: entries({ ...root, pendingPermissionsCount: 3 }, child("old")), pageInfo: { nextCursor: "two" } },
  });
  const scan = await scanSwarmHostAgents(paseo, { pageLimit: 2, maxPages: 2, localServerId: "local" });
  assert.equal(scan.ok, true);
  assert.equal(scan.truncated, false);
  assert.deepEqual(pages.map(page => page.page), [{ limit: 2 }, { limit: 2, cursor: "two" }]);
  for (const page of pages) {
    assert.equal(page.includeBackground, true);
    assert.equal("includeArchived" in page, false);
    assert.deepEqual(page.filter, { includeBackground: true });
  }
  assert.equal(scan.agentsById.size, 3);
  assert.equal(scan.agentsById.get("root")?.pendingPermissionsCount, 3);
  assert.equal(scan.agentsById.get("old")?.archivedAt, updatedAt);
  assert.equal(scan.liveAgentsById.has("old"), false);
  assert.partialDeepStrictEqual(scan.agentsById.get("helper"), {
    parentAgentId: "lead", parentServerId: "local", workspaceId: "w", cwd: "/repo", status: "idle",
    title: "QA", provider: "codex", model: "m1", updatedAt, nextTurnPending: true, waitingOn: true, pendingPermission: true, pendingPermissionsCount: 2,
  });
  assert.partialDeepStrictEqual(scan.liveAgentsById.get("helper"), {
    parentAgentId: "lead", roleId: "qa", dispatchId: "d1", workspaceId: "w", provider: "codex", status: "idle",
  });
});

test("scan accepts flat pagination and single-page hosts, keeping inactive records for diagnosis", async () => {
  const { paseo, pages } = host([], {
    list: ({ cursor }) => cursor
      ? { entries: entries(child("done", "root", { status: "closed" }), child("bg", "root", { background: true })) }
      : { entries: entries(child("busy", "root", { pendingPermission: true })), nextCursor: "b" },
  });
  const scan = await scanSwarmHostAgents(paseo);
  assert.equal(scan.ok, true);
  assert.deepEqual(pages.map(({ limit, cursor }) => [limit, cursor]), [[100, undefined], [100, "b"]]);
  assert.equal(scan.agentsById.size, 3);
  assert.equal(scan.agentsById.get("busy")?.pendingPermission, true);
  assert.deepEqual([...scan.liveAgentsById.keys()], ["busy"]);
});

test("a host with 1,942 archived and 61 active sessions needs one page and refreshes only missing ancestors or actors", async () => {
  const archivedAt = "2026-12-01T01:02:03.000Z";
  const archived = [
    { ...root, id: "old-root", archivedAt },
    child("old-lead", root.id, { archived: true }),
    child("old-helper", "lead", { archivedAt }),
    ...Array.from({ length: 1_942 - 3 }, (_, i) => child("archived-" + i, root.id, { archivedAt })),
  ];
  const active = [
    root, child("helper", "old-lead"), child("lead", "old-root"), child("other-helper", "lead"),
    ...Array.from({ length: 61 - 4 }, (_, i) => child("active-" + i)),
  ];
  const { paseo, pages, refreshes } = host([], {
    list: ({ page, filter, includeArchived }) => {
      const rows = filter?.includeArchived || includeArchived ? [...active, ...archived] : active;
      const start = Number(page?.cursor ?? 0);
      const end = start + (page?.limit ?? 100);
      return { entries: entries(...rows.slice(start, end)), pageInfo: { nextCursor: end < rows.length ? String(end) : null } };
    },
    refresh: id => ({ agent: archived.find(agent => agent.id === id) }),
  });
  const scanResult = await scanSwarmHostAgents(paseo);
  assert.equal(scanResult.ok, true);
  assert.equal(scanResult.agentsById.size, 61);
  assert.equal(scanResult.liveAgentsById.size, 61);
  assert.deepEqual(refreshes, []);
  for (const id of ["old-helper", "helper", "other-helper"]) {
    assert.deepEqual(await resolve(paseo, id, { scanResult }), { ok: false, code: "archived", reason: "archived" });
  }
  assert.deepEqual(refreshes, ["old-helper", "old-lead", "old-root"]);
  assert.equal(pages.length, 1);
  assert.equal(scanResult.agentsById.size, 61);

  const history = await scanSwarmHostAgents(paseo, { includeArchived: true });
  assert.equal(history.ok, true);
  assert.equal(history.agentsById.size, 2_003);
  assert.equal(history.liveAgentsById.size, 61);
  assert.equal(pages.length, 1 + 21);
});

test("a host AbortError takes precedence over the includeArchived fallback with a live signal", async () => {
  const { paseo, pages } = host([], { list: () => {
    throw new DOMException("unsupported includeArchived", "AbortError");
  } });
  const { signal } = new AbortController();
  scanFailed(await scanSwarmHostAgents(paseo, { signal, includeArchived: true }), "aborted");
  assert.equal(signal.aborted, false);
  assert.equal(pages.length, 1);
});

test("targeted scans send the same optional filters to SDK and flat adapters on every page", async () => {
  for (const options of [
    { includeArchived: true, statuses: ["running", "initializing", "idle", "error"] },
    { includeArchived: true, workspaceId: "target" },
    { includeArchived: true, cwd: "/project/worker" },
    { workspaceId: "target", statuses: ["closed"] },
  ]) {
    const { paseo, pages } = host([], {
      list: ({ cursor }) => cursor ? { entries: [] } : { entries: [], nextCursor: "next" },
    });
    assert.ok((await scanSwarmHostAgents(paseo, options)).ok);
    assert.equal(pages.length, 2);
    for (const page of pages) {
      const { filter, page: _pagination, cursor: _cursor, limit: _limit, signal: _signal, ...flat } = page;
      assert.deepEqual(filter, { includeBackground: true, ...options });
      assert.deepEqual(flat, filter);
    }
  }
});

test("blank cwd values leave both directory filter formats unchanged", async () => {
  for (const cwd of ["", "  ", "\t"]) {
    const { paseo, pages } = host([]);
    assert.ok((await scanSwarmHostAgents(paseo, { cwd })).ok);
    assert.deepEqual(pages[0].filter, { includeBackground: true });
    assert.equal("cwd" in pages[0], false);
  }
});

test("targeted archive scans cannot downgrade unsupported filters to an active scan", async () => {
  for (const [name, code] of [["TypeError", "agent-list-unavailable"], ["AbortError", "aborted"]]) {
    const { paseo, pages } = host([], { list: options => {
      if (options.includeArchived) throw new DOMException("unsupported includeArchived", name);
      return { entries: [] };
    } });
    scanFailed(await scanSwarmHostAgents(paseo, { includeArchived: true, workspaceId: "target" }), code);
    assert.equal(pages.length, 1);
    scanFailed(await scanSwarmHostAgents(paseo, { includeArchived: true, cwd: "/project/worker" }), code);
    assert.equal(pages.length, 2);
  }
});

test("a failed cwd page cannot establish that a checkout has no archived sessions", async () => {
  for (const failure of [{ ok: false }, { error: "offline" }]) {
    const { paseo } = host([], { list: () => ({ entries: [], ...failure }) });
    scanFailed(await scanSwarmHostAgents(paseo, { includeArchived: true, cwd: "/project/worker" }), "agent-list-unavailable");
  }
});

test("a host that explicitly rejects archive filtering and lacks cursors can still return a complete page", async () => {
  const { paseo, pages } = host([], { list: options => {
    if ("includeArchived" in options || options.filter?.includeArchived) throw new TypeError("unsupported includeArchived");
    if ("cursor" in options || options.page && "cursor" in options.page) throw new TypeError("unsupported cursor");
    return { entries: entries(root) };
  } });
  const scan = await scanSwarmHostAgents(paseo, { includeArchived: true });
  assert.equal(scan.ok, true);
  assert.equal(scan.agentsById.has(root.id), true);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].includeArchived, true);
  assert.deepEqual(pages[0].filter, { includeBackground: true, includeArchived: true });
  assert.equal("includeArchived" in pages[1], false);
  assert.deepEqual(pages[1].filter, { includeBackground: true });
  assert.ok(pages.every(page => page.includeBackground));
});

test("a default scan never retries a rejection for an option it did not request", async () => {
  const { paseo, pages } = host([], { list: () => { throw new TypeError("unsupported includeArchived"); } });
  scanFailed(await scanSwarmHostAgents(paseo), "agent-list-unavailable");
  assert.equal(pages.length, 1);
});

test("the default 50-page budget, an explicit limit, cursor cycles and missing continuation fail closed", async () => {
  for (const maxPages of [undefined, 1, 3]) {
    let page = 0;
    const { paseo, pages } = host([], { list: () => ({ entries: entries(root), pageInfo: { nextCursor: String(++page) } }) });
    scanFailed(await scanSwarmHostAgents(paseo, { maxPages }), "scan-truncated");
    assert.equal(pages.length, maxPages ?? 50);
  }
  for (const pageInfo of [{ nextCursor: "repeat" }, { nextCursor: null, hasMore: true }]) {
    const { paseo, pages } = host([], { list: () => ({ entries: entries(root), pageInfo }) });
    scanFailed(await scanSwarmHostAgents(paseo), "scan-truncated");
    assert.equal(pages.length, pageInfo.nextCursor ? 2 : 1);
  }
  const { paseo, pages } = host([root]);
  for (const options of [{ maxPages: Infinity }, { maxPages: 0 }, { pageLimit: 1.5 }, { pageLimit: -1 }]) {
    scanFailed(await scanSwarmHostAgents(paseo, options), "invalid-scan-options");
  }
  assert.equal(pages.length, 0);
});

test("a later page rejection drops partial state and never exposes the raw error or retries the scan", async () => {
  const { paseo, pages, refreshes } = host([], {
    list: ({ cursor }) => {
      if (cursor) throw new Error("private directory path");
      return { entries: entries(root), nextCursor: "next" };
    },
  });
  const scanResult = await scanSwarmHostAgents(paseo);
  scanFailed(scanResult, "agent-list-unavailable");
  assert.deepEqual(await resolve(paseo, "root", { scanResult }), {
    ok: false, code: "agent-list-unavailable", reason: "agent-list-unavailable",
  });
  assert.equal(pages.length, 2);
  assert.deepEqual(refreshes, []);
});

test("one scan resolves all four roles, ignores forged Lead labels and produces board-compatible actors", async () => {
  const { paseo, pages, refreshes } = host([
    child("helper", "lead"), child("worker", "root", { labels: { ...role, [SWARM_LABEL_KEYS.lead]: "true" } }),
    child("lead"), root,
  ]);
  const scanResult = await scanSwarmHostAgents(paseo);
  const board = createSwarmBoard({ serverId: "local", rootCommanderId: "root", ...run, nowMs: 1 });
  assert.equal(board.ok, true);
  for (const [id, roleKind, depth] of [
    ["root", "commander", 0], ["lead", "lead", 1], ["worker", "worker", 1], ["helper", "helper", 2],
  ] as const) {
    const ctx = success(await resolve(paseo, id, { scanResult, knownRunId: run.runId }));
    assert.equal(ctx.localServerId, "local");
    assert.equal(ctx.rootCommanderId, root.id);
    assert.partialDeepStrictEqual(ctx.member, { agentId: id, roleKind, depth });
    assert.equal(ctx.capabilities.canPlanSwarm, depth === 0 || roleKind === "lead");
    assert.equal(ctx.capabilities.canSpawnHelpers, roleKind === "lead");
    const actor = buildSwarmActorFromContext(ctx, { ...run, leadTaskId: "task" });
    assert.deepEqual(actor, {
      serverId: "local", rootCommanderId: "root", ...run, agentId: id, bound: true,
      roleId: depth === 0 ? "commander" : "backend", ...(roleKind === "lead" && { leadTaskId: "task" }),
    });
    assert.equal(readSwarmBoardView(board.board, { actor }).ok, true);
  }
  assert.equal(pages.length, 1);
  assert.deepEqual(refreshes, []);
});

test("a different run on any non-Commander ancestor prevents binding, including after board discovery", async () => {
  const { paseo } = host([root, child("lead", "root", { labels: { ...role, [SWARM_LABEL_KEYS.runId]: "old" } }),
    child("helper", "lead")]);
  assert.partialDeepStrictEqual(await resolve(paseo, "helper", { knownRunId: run.runId }), { ok: false, code: "run-mismatch" });
  const ctx = success(await resolve(paseo, "helper"));
  assert.equal(buildSwarmActorFromContext(ctx, run).bound, false);
  assert.equal(ctx.tree.poolAgents.length, 2);
});

test("nested Commanders isolate both trees, capacity and live reservation maps", async () => {
  const nested = child("nested", root.id, { labels: { [LABEL_KEYS.kind]: "commander" } });
  const { paseo } = host([root, child("worker"), nested, child("lead", "nested"), child("helper", "lead")]);
  const scanResult = await scanSwarmHostAgents(paseo);
  const outer = success(await resolve(paseo, root.id, { scanResult }));
  const inner = success(await resolve(paseo, "helper", { scanResult }));
  assert.deepEqual([...outer.agentsById.keys()], ["root", "worker"]);
  assert.deepEqual([...outer.liveAgentsById.keys()], ["worker"]);
  assert.deepEqual(toSwarmCapacityAgents(outer.tree).map(agent => agent.agentId), ["worker"]);
  assert.equal(inner.rootCommanderId, "nested");
  assert.deepEqual([...inner.agentsById.keys()], ["nested", "lead", "helper"]);
  assert.deepEqual([...inner.liveAgentsById.keys()], ["lead", "helper"]);
  assert.equal(inner.liveAgentsById.get("helper")?.rootCommanderId, "nested");
  const independent = host([nested], { serverId: () => "local" });
  assert.equal(success(await resolve(independent.paseo, "nested")).member.roleKind, "commander");
  assert.deepEqual(independent.refreshes, [root.id]);
});

const nested = child("nested", "archived-parent", { labels: { [LABEL_KEYS.kind]: "commander" } });

for (const actor of ["nested", "worker"]) {
  test("a hidden archived parent cannot hide a nested Commander cycle from " + actor, async () => {
    const { paseo, pages, refreshes } = host([nested, child("worker", nested.id)], {
      serverId: () => "local",
      refresh: id => ({ agent: child(id, nested.id, { archivedAt: "2026-12-01", status: "closed" }) }),
    });
    assert.deepEqual(await resolve(paseo, actor), { ok: false, code: "cycle", reason: "cycle" });
    assert.deepEqual(refreshes, ["archived-parent"]);
    assert.deepEqual(pages.map(page => page.filter), [{ includeBackground: true }]);
  });
}

test("archived ancestors verify local edges without joining a nested Commander's pool", async () => {
  const { paseo, pages, refreshes } = host([nested, child("worker", nested.id)], {
    serverId: () => "local",
    refresh: id => ({ agent: { ...root, id, archivedAt: "2026-12-01", status: "closed" } }),
  });
  const context = success(await resolve(paseo, "worker"));
  assert.equal(context.rootCommanderId, nested.id);
  assert.equal(context.directory.get("archived-parent")?.archivedAt, "2026-12-01");
  assert.deepEqual([...context.agentsById.keys()], ["nested", "worker"]);
  assert.deepEqual(refreshes, ["archived-parent"]);
  assert.deepEqual(pages.map(page => page.filter), [{ includeBackground: true }]);
});

test("nested ancestor verification continues through archived rows and bounds unresolved chains", async () => {
  const loop = host([nested], {
    serverId: () => "local",
    refresh: id => ({ agent: child(id, id === "archived-parent" ? "older" : nested.id, { archived: true }) }),
  });
  assert.partialDeepStrictEqual(await resolve(loop.paseo, nested.id), { ok: false, code: "cycle" });
  assert.deepEqual(loop.refreshes, ["archived-parent", "older"]);
  const deep = host([nested], {
    serverId: () => "local", refresh: id => ({ agent: child(id, id + "-p", { archived: true }) }),
  });
  assert.partialDeepStrictEqual(await resolve(deep.paseo, nested.id), { ok: false, code: "depth-overflow" });
  assert.equal(deep.refreshes.length, 16);
});

test("nested ancestor lookups deny unavailable, mismatched and aborted reads", async () => {
  for (const [server, code] of [[undefined, "server-id-unavailable"], ["remote", "cross-host"]] as const) {
    const { paseo, refreshes } = host([nested], { serverId: id => id === nested.id ? "local" : server });
    assert.partialDeepStrictEqual(await resolve(paseo, nested.id), { ok: false, code });
    assert.deepEqual(refreshes, []);
  }
  for (const [refresh, code] of [
    [() => ({ agent: root }), "agent-list-unavailable"],
    [() => ({ error: "offline", agent: null }), "agent-list-unavailable"],
    [() => { throw new Error("unavailable"); }, "agent-list-unavailable"],
    [() => { throw new DOMException("cancelled", "AbortError"); }, "aborted"],
  ] as const) {
    const { paseo, refreshes } = host([nested], { serverId: () => "local", refresh });
    assert.partialDeepStrictEqual(await resolve(paseo, nested.id), { ok: false, code });
    assert.deepEqual(refreshes, ["archived-parent"]);
  }
});

test("a hidden ancestor changing host during refresh invalidates the entire lookup", async t => {
  const { paseo } = host([nested]);
  const address = { serverId: "local" };
  t.mock.method(paseo.agents, "ref", (id: string) => ({
    address: id === nested.id ? { serverId: "local" } : address,
    refresh: async () => {
      address.serverId = "remote";
      return { agent: { ...root, id } };
    },
  }));
  assert.partialDeepStrictEqual(await resolve(paseo, nested.id), { ok: false, code: "cross-host" });
});

test("server identity comes from the actor ref and both parent address signals must be local", async () => {
  for (const patch of [
    { parentServerId: "remote" }, { metadata: { "paseo.parent-server-id": "remote" } },
    { parentServerId: "local", labels: { ...role, ['"paseo.parent-server-id"']: "remote" } },
    { parentServerId: "remote", labels: { ...role, "paseo.parent-server-id": "local" } },
  ]) {
    const { paseo, refreshes } = host([child("lead", "root", patch), child("helper", "lead")]);
    const scanResult = await scanSwarmHostAgents(paseo, { localServerId: "remote" });
    const spoof = { ...base, actorAgentId: "helper", serverId: "remote", localServerId: "remote", scanResult };
    assert.partialDeepStrictEqual(await resolveLiveSwarmContext(paseo, spoof), { ok: false, code: "cross-host" });
    assert.deepEqual(refreshes, []);
  }
  const missing = host([root], { serverId: () => undefined });
  assert.partialDeepStrictEqual(await resolve(missing.paseo, "root"), { ok: false, code: "server-id-unavailable" });
  const scanResult = await scanSwarmHostAgents(host([root]).paseo);
  assert.partialDeepStrictEqual(await resolve(host([]).paseo, "root", { scanResult }), { ok: false, code: "cross-host" });
});

test("a server change during a read or before scan reuse invalidates same-ID snapshots", async () => {
  let current = "local";
  const changing = host([root], { serverId: () => current });
  const scanResult = await scanSwarmHostAgents(changing.paseo);
  current = "remote";
  assert.partialDeepStrictEqual(await resolve(changing.paseo, root.id, { scanResult }), { ok: false, code: "cross-host" });
  const moved = host([child("worker")], {
    serverId: () => current,
    refresh: () => {
      current = "local";
      return { agent: root };
    },
  });
  assert.partialDeepStrictEqual(await resolve(moved.paseo, "worker"), { ok: false, code: "cross-host" });
  const remoteParent = host([child("worker")], { serverId: id => id === root.id ? "remote" : "local" });
  assert.partialDeepStrictEqual(await resolve(remoteParent.paseo, "worker"), { ok: false, code: "cross-host" });
  assert.deepEqual(remoteParent.refreshes, []);
});

test("only the overflowing branch freezes, all descendants still consume capacity", async () => {
  const { paseo } = host([root, child("lead"), child("helper", "lead"), child("deep", "helper"),
    child("other"), child("untagged", "root", { labels: {} })]);
  const patch = { authorizedLeadAgentIds: new Set(["lead", "other"]), scanResult: await scanSwarmHostAgents(paseo) };
  const ctx = success(await resolve(paseo, "lead", patch));
  assert.deepEqual(ctx.tree.depthOverflowAgentIds, ["deep"]);
  assert.deepEqual(ctx.tree.frozenBranchAgentIds, new Set(["lead"]));
  assert.equal(ctx.capabilities.canSpawnHelpers, false);
  assert.equal(buildSwarmActorFromContext(ctx, { ...run, leadTaskId: "task" }).leadTaskId, undefined);
  assert.equal(ctx.liveAgentsById.has("deep"), false);
  assert.equal(ctx.liveAgentsById.has("untagged"), false);
  assert.equal(success(await resolve(paseo, "other", patch)).capabilities.canSpawnHelpers, true);
  assert.partialDeepStrictEqual(await resolve(paseo, "deep", patch), { ok: false, code: "depth-overflow" });
  const capacity = computeSwarmAuthoritativeCapacity({
    agents: toSwarmCapacityAgents(ctx.tree), rootCommanderId: ctx.rootCommanderId, localServerId: ctx.localServerId,
    currentGeneration: 3, nowMs: 100, capacityKnown: true, totalCap: 8, roleCaps: { backend: 6 },
  });
  assert.equal(capacity.totalRunning, 5);
  assert.equal(capacity.byRole.backend.running, 4);
});

test("capabilities account for the active window, configured depth, native create, read-only and task grants", async () => {
  const { paseo } = host([root, child("lead")]);
  const scanResult = await scanSwarmHostAgents(paseo);
  for (const patch of [{ hasNativeCreate: false }, { isReadOnlyRole: true }, { allowLeadSpawn: false }]) {
    const ctx = success(await resolve(paseo, "lead", { ...patch, scanResult }));
    assert.equal(ctx.capabilities.canSpawnHelpers, false);
    assert.equal(ctx.capabilities.canWriteBoard, !patch.isReadOnlyRole);
  }
  const single = { ...settings, swarmMode: { ...settings.swarmMode, maxDepth: 1 as const } };
  assert.equal(success(await resolve(paseo, "lead", { settings: single, scanResult })).member.roleKind, "worker");
  const expired = { ...settings, swarmMode: { ...settings.swarmMode, expiresAt: 100 } };
  const inactive = success(await resolve(paseo, "lead", { settings: expired, nowMs: 100, scanResult }));
  assert.equal(inactive.capabilities.canReadBoard, false);
  assert.equal(inactive.capabilities.canSpawnHelpers, false);
});

test("team configuration uses the Root workspace and home-expanded cwd even for Helpers in another worktree", async () => {
  const { paseo } = host([root, child("lead"), child("helper", "lead", { cwd: "/external" })]);
  for (const patch of [
    { enabled: false }, { workspaceOverrides: { main: { enabled: false } } }, { excludedDirectories: ["~/project"] },
  ]) {
    const result = await resolve(paseo, "helper", { settings: { ...settings, ...patch } });
    assert.partialDeepStrictEqual(result, { ok: false, code: "team-disabled" });
  }
  const enabled = host([{ ...root, metadata: { [METADATA_KEYS.teamEnabled]: true } }, child("worker")]);
  const ctx = success(await resolve(enabled.paseo, "worker", { settings: { ...settings, excludedDirectories: ["~/project"] } }));
  assert.equal(ctx.team.source, "agent-metadata");
});

test("invalid Roots and broken member chains fail closed", async () => {
  for (const [patch, code] of [
    [{ archivedAt: "2026-12-01" }, "archived"], [{ archived: true }, "archived"], [{ background: true }, "background"],
    [{ status: "closed" }, "inactive"], [{ metadata: { [METADATA_KEYS.teamEnabled]: false } }, "team-disabled"],
  ] as const) {
    const { paseo } = host([{ ...root, ...patch }, child("lead"), child("helper", "lead")]);
    assert.partialDeepStrictEqual(await resolve(paseo, "helper"), { ok: false, code });
  }
  for (const [agent, code] of [
    [child("worker", "worker"), "cycle"], [child("worker", root.id, { labels: {}, title: "[QA] old" }), "unmanaged-child"],
    [child("worker", root.id, { labels: { ...role, [PARENT_AGENT_ID_LABEL]: "elsewhere" } }), "role-conflict"],
  ] as const) {
    assert.partialDeepStrictEqual(await resolve(host([root, agent]).paseo, "worker"), { ok: false, code });
  }
});

test("after pagination only missing chain nodes refresh, including an omitted actor and Root", async () => {
  const { paseo, pages, refreshes } = host([], {
    list: ({ page }) => page?.cursor ? { entries: entries(child("lead")) } : { entries: [], pageInfo: { nextCursor: "2" } },
    refresh: id => ({ agent: id === "helper" ? child(id, "lead") : root }),
  });
  const ctx = success(await resolve(paseo, "helper"));
  assert.equal(pages.length, 2);
  assert.deepEqual(refreshes, ["helper", "root"]);
  assert.equal(ctx.member.depth, 2);
  assert.equal(ctx.liveAgentsById.has("helper"), true);
  assert.equal(buildSwarmActorFromContext(ctx, run).bound, true);

  const missing = host([root, child("helper", "lead")], { refresh: id => ({ agent: child(id) }) });
  const scanResult = await scanSwarmHostAgents(missing.paseo);
  assert.equal(success(await resolve(missing.paseo, "helper", { scanResult })).member.depth, 2);
  assert.equal(missing.pages.length, 1);
  assert.deepEqual(missing.refreshes, ["lead"]);
  assert.equal(scanResult.agentsById.has("lead"), false);
});

test("refresh is bounded to three reads and rejects missing, unrelated, archived and late snapshots", async () => {
  const deep = host([], { refresh: id => ({ agent: child(id, id + "-p") }) });
  assert.partialDeepStrictEqual(await resolve(deep.paseo, "a"), { ok: false, code: "depth-overflow" });
  assert.deepEqual(deep.refreshes, ["a", "a-p", "a-p-p"]);
  for (const refresh of [
    () => null, () => ({ agent: root }), () => { throw new Error("private refresh error"); }, () => new Promise(() => {}),
  ]) {
    const result = await resolve(host([], { refresh }).paseo, "missing");
    assert.deepEqual(result, { ok: false, code: "orphan-parent", reason: "orphan-parent" });
  }
  const archived = host([child("worker")], { refresh: () => ({ agent: { ...root, archived: true } }) });
  assert.partialDeepStrictEqual(await resolve(archived.paseo, "worker"), { ok: false, code: "archived" });
});

test("abort before a read, during a later list page or a missing-parent refresh discards all work", async () => {
  const cancelled = new AbortController();
  cancelled.abort();
  const idle = host([root]);
  scanFailed(await scanSwarmHostAgents(idle.paseo, { signal: cancelled.signal }), "aborted");
  assert.partialDeepStrictEqual(await resolve(idle.paseo, root.id, { signal: cancelled.signal }), { ok: false, code: "aborted" });
  assert.equal(idle.pages.length, 0);

  const listing = new AbortController();
  let rejectLate!: (reason: Error) => void;
  const { paseo } = host([], { list: ({ cursor }) => {
    if (!cursor) return { entries: entries(root), nextCursor: "page-two" };
    listing.abort();
    return new Promise((_, reject) => { rejectLate = reject; });
  } });
  scanFailed(await scanSwarmHostAgents(paseo, { signal: listing.signal }), "aborted");
  rejectLate(new Error("late host failure"));

  const reading = new AbortController();
  const missing = host([child("helper", "lead")], { refresh: () => {
    reading.abort();
    return new Promise(() => {});
  } });
  assert.deepEqual(await resolve(missing.paseo, "helper", { signal: reading.signal }), {
    ok: false, code: "aborted", reason: "aborted",
  });
  assert.deepEqual(missing.refreshes, ["lead"]);
});

test("scan sequence stamps reflect request order even when the second directory returns first", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  const { paseo } = host([], { list: async () => {
    if (++count === 1) await gate;
    return { entries: entries(root) };
  } });
  const pending = scanSwarmHostAgents(paseo);
  const latest = await scanSwarmHostAgents(paseo);
  release();
  const stale = await pending;
  assert.ok(stale.ok && latest.ok && stale.scanSeq < latest.scanSeq);
});

test("an eviction on the last page restarts discovery from the first page with a consistent generation", async () => {
  let generation = 1;
  const { paseo, pages } = host([], { list: ({ page }) => {
    if (!page?.cursor) return {
      entries: entries(root, child("worker", root.id, { status: "idle", nextTurnPending: generation === 2 })),
      pageInfo: { nextCursor: "last" },
    };
    if (generation === 1) {
      generation++;
      noteSwarmEvictionBoundary();
    }
    return { entries: [] };
  } });
  const context = success(await resolve(paseo, root.id, { getOpenSeq: () => generation }));
  assert.deepEqual(pages.map(page => page.page?.cursor), [undefined, "last", undefined, "last"]);
  assert.equal(context.agentOpenSeqs?.get("worker"), 2);
  assert.equal(context.agentsById.get("worker")?.nextTurnPending, true);
});
