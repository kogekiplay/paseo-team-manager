// The team panel keeps the state of a workspace up to date by itself between two whole
// reads. These tests hold what it ends up with against what the host would answer.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { readSwarmBoardChanges } from "../../client/swarm-dashboard-model.ts";
import {
  applyMemberQueues, buildLivePanelAgentKey, canRefreshPanelLive, composeLivePanelState,
  readLivePanelAgents,
} from "../../client/team-state.ts";
import {
  getMemberQueuesRpc, getSwarmBoardDetailRpc, getSwarmChangesRpc, getWorkspaceTeamStateRpc, SWARM_POOL_PROJECTION_VERSION,
  type MemberQueuesOutput, type SwarmChangesOutput, type WorkspaceSwarmBoardSummary, type WorkspaceTeamStateOutput,
} from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";
import { registerTeamRpcs } from "../rpc.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmRuntimeServiceOptions } from "../swarm-runtime.ts";
import { capabilities, commanderSnapshot } from "./test-helpers.ts";

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type Row = Partial<HostAgent> & SwarmCaller & { status: string; updatedAt: string };

const WORKSPACE_ID = "main";
const ROOT_ID = "root";
const ROLE_ID = "backend";
const modes = [{ id: "plan", label: "Plan", isUnattended: false }];

function success<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

/** A commander with three tasks, and either a pool of two workers or a member for each task. */
async function startTeam(t: TestContext, { hasPool }: { hasPool: boolean }) {
  const directory = await mkdtemp(join(tmpdir(), "panel-live-"));
  let clock = Date.parse("2026-12-31T08:00:00.000Z");
  const tick = () => new Date(clock += 1_000).toISOString();
  const root: Row = {
    ...commanderSnapshot(ROOT_ID, directory, WORKSPACE_ID), title: "Commander", model: "main", currentModeId: "plan",
    availableModes: modes, options: { auto_accept: false }, updatedAt: tick(),
  };
  const rows = new Map<string, Row>([[ROOT_ID, root]]);
  const waitingCounts = new Map<string, number>();
  let waking: ReadonlySet<string> = new Set();
  const calls: string[] = [];
  const hostReads: unknown[] = [];
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: "main", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: 4,
    }), poolEnabled: hasPool },
  };
  const providers = [{
    provider: "codex", status: "ready" as const, label: "Codex", enabled: true, defaultModeId: "plan", modes, controls: [],
    models: [{ id: "main", label: "Main", isDefault: true, thinkingOptions: [] }],
  }];
  const options: SwarmRuntimeServiceOptions = {
    directory: join(directory, "state"), homeDir: directory, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
    catalogCache: { ensureFreshDetailed: async () => ({ fresh: true, version: "catalog:1", providers }) },
    getPendingWakeupAgentIds: () => waking,
  };
  const runtime = new SwarmRuntimeService(options);
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  const ref = (id: string) => ({
    address: { serverId: "local", agentId: id },
    refresh: async () => rows.has(id) ? { agent: rows.get(id) } : null,
    queue: {
      list: async () => ({
        held: false,
        items: Array.from({ length: waitingCounts.get(id) ?? 0 }, () => ({
          state: "queued", sender: { kind: "agent_message", agentId: ROOT_ID },
        })),
      }),
      withdraw: async () => ({ withdrawn: false }),
    },
    send: async () => {},
  });
  const workspace = {
    id: WORKSPACE_ID, workspaceDirectory: directory, workspaceKind: "directory", projectId: "project",
    parentWorkspaceId: "", branch: "main", metadata: {},
  };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    agents: {
      ref,
      list: async ({ filter }: HostAgentListOptions = {}) => {
        hostReads.push(filter?.labels ?? "all sessions");
        return { entries: [...rows.values()].map(agent => ({ agent })), pageInfo: { nextCursor: null } };
      },
    },
    providers: {
      waitForReady: async () => ({ entries: [{ provider: "codex", status: "ready", modes, models: [{ id: "main" }] }] }),
      snapshot: async () => ({ generatedAt: tick(), entries: [] }),
      listControls: async () => ({ provider: "codex", options: root.options, controls: [] }),
    },
    workspaces: {
      list: async () => ({ entries: [workspace], pageInfo: { nextCursor: null } }),
      ref: () => ({
        refresh: async () => {
          hostReads.push("workspace");
          return workspace;
        },
        agents: { async create({ agentId, config, labels, metadata, title }: Create) {
          const id = agentId!;
          await runtime.authorizeCreateBefore(paseo, {
            workspaceId: WORKSPACE_ID, metadata, parentAgentId: ROOT_ID,
            config: { cwd: directory, provider: "codex", model: "main", modeId: config?.modeId, providerOptions: config?.options },
          });
          const opened = await runtime.authorizeOpenBefore(paseo, {
            agentId: id, workspaceId: WORKSPACE_ID, provider: "codex", cwd: directory, labels: labels!, metadata: metadata!,
            parentAgentId: ROOT_ID, purpose: "interactive", reason: "create", background: false, capabilities,
          }, { root, parent: root, maxDepth: 2 });
          assert.ok(opened.authorized);
          await opened.recordTools?.();
          rows.set(id, { ...root, id, parentAgentId: ROOT_ID, title, status: "running", labels, metadata, updatedAt: tick() });
          return ref(id);
        } },
      }),
    },
  } as unknown as HostPaseoApi;

  type Contract = { name: string; input: { parse(value: unknown): unknown }; output?: { parse(value: unknown): unknown } };
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const services = registerTeamRpcs({
    paseo,
    handle(rpc: Contract, handler: (input: unknown, context: { paseo: HostPaseoApi }) => unknown) {
      handlers.set(rpc.name, async input => {
        calls.push(rpc.name);
        const answer = await handler(rpc.input.parse(input), { paseo });
        // What the panel gets has been through JSON.
        return JSON.parse(JSON.stringify(rpc.output ? rpc.output.parse(answer) : answer));
      });
    },
  } as unknown as Parameters<typeof registerTeamRpcs>[0], {
    getSettings: () => settings, waitReady: async () => {}, isReady: () => true, getStatus: () => "ready",
  }, directory, undefined, undefined, undefined, undefined, undefined, undefined, runtime);
  t.after(() => services.dispose());
  const call = async <T>(name: string, input: object) => await handlers.get(name)!({ workspaceId: WORKSPACE_ID, ...input }) as T;
  const readQueues = (input: object = {}) => call<MemberQueuesOutput>(getMemberQueuesRpc.name, { commanderId: ROOT_ID, ...input });

  let operation = 0;
  const board = async (caller: Row, input: object) => success(await runtime.executeBoardAction(paseo, caller, {
    operationId: "operation-" + ++operation, ...input,
  }));
  const plan = async (...taskIds: string[]) => success(await runtime.planDispatch(paseo, root, {
    operationId: "plan-" + ++operation,
    tasks: taskIds.map(taskId => ({ roleId: ROLE_ID, taskId, title: "Build " + taskId, goal: "Write " + taskId })),
    ...(hasPool && { pool: [{ roleId: ROLE_ID, count: 2 }] }),
  }));
  await plan("one", "two", "three");
  assert.equal(rows.size, hasPool ? 3 : 4);

  /** The task that a member works on, and the version that its next update has to name. */
  function currentTask(id: string) {
    const { board: { claims = [], tasks } } = runtime.getRootRunSnapshot("local", ROOT_ID)!;
    const isOpen = ({ status }: { status: string }) => ["claimed", "in_progress", "blocked"].includes(status);
    const claim = claims.find(item => item.agentId === id && isOpen(item));
    if (claim) return { taskId: claim.taskId, claimId: claim.claimId, expectedVersion: claim.version };
    const owned = tasks.find(item => item.ownerAgentId === id && isOpen(item));
    assert.ok(owned);
    return { taskId: owned.taskId, expectedVersion: owned.version };
  }

  return {
    calls, hostReads, plan, readQueues,
    /** The members are named after the task that they were created for. */
    memberFor(taskId: string) {
      const row = [...rows.values()].find(({ title }) => title?.endsWith("Build " + taskId));
      assert.ok(row);
      return row.id;
    },
    change(id: string, patch: Partial<Row>) {
      rows.set(id, { ...rows.get(id)!, ...patch, updatedAt: tick() } as Row);
    },
    setWaiting(id: string, count: number) {
      waitingCounts.set(id, count);
    },
    /** Reports who is about to wake up, as the Doorbell does. */
    setWaking(...ids: string[]) {
      waking = new Set(ids);
      runtime["doorbell"](paseo, "local")["deps"].onPendingWakeupChange!(ROOT_ID, waking);
    },
    async claim(id: string, taskId: string) {
      const worker = runtime.getRootRunSnapshot("local", ROOT_ID)!.workerPool?.workers.find(({ agentId }) => agentId === id);
      await board(rows.get(id)!, worker
        ? { action: "claim_next", expectedVersion: worker.workerVersion }
        : { action: "claim", taskId, expectedVersion: 1 });
      assert.equal(currentTask(id).taskId, taskId);
    },
    report: (id: string, input: object) => board(rows.get(id)!, { action: "update", ...currentTask(id), ...input }),
    async sendBack(taskId: string) {
      const { attempt, version } = runtime.getRootRunSnapshot("local", ROOT_ID)!.board.tasks.find(item => item.taskId === taskId)!;
      await board(root, { action: "send_back", taskId, attempt, expectedVersion: version, feedback: "Add a test" });
    },
    readState: (agentId?: string) => call<WorkspaceTeamStateOutput>(getWorkspaceTeamStateRpc.name, { agentId }),
    readBoard: async () => (await call<{ board: WorkspaceSwarmBoardSummary }>(getSwarmBoardDetailRpc.name, {
      rootCommanderId: ROOT_ID, poolProjectionVersion: SWARM_POOL_PROJECTION_VERSION,
    })).board,
    /** Takes the same steps as the panel. */
    async update(state: WorkspaceTeamStateOutput, agentId?: string) {
      const changes = await readSwarmBoardChanges(state.swarmBoard!, {
        workspaceId: WORKSPACE_ID, rootCommanderId: ROOT_ID, poolProjectionVersion: SWARM_POOL_PROJECTION_VERSION,
      }, input => call<SwarmChangesOutput>(getSwarmChangesRpc.name, input));
      if (!changes) return null;
      const queues = await readQueues();
      assert.ok(queues.ok);
      const next = applyMemberQueues({ ...state, swarmBoard: changes.board }, ROOT_ID, queues);
      const liveAgents = readLivePanelAgents([...rows.values()].map(row => buildLivePanelAgentKey(row as never)));
      assert.ok(canRefreshPanelLive(next, liveAgents));
      return composeLivePanelState(next, liveAgents, agentId);
    },
  };
}

/**
 * Leaves out the times of the reads, and what only a read with the worker pool has. The panel
 * only sorts by the time of a busy session, and knows it to the minute.
 */
function comparable(state: WorkspaceTeamStateOutput, { swarmBoard: whole }: WorkspaceTeamStateOutput) {
  const { agents, swarmBoard, ...rest } = JSON.parse(JSON.stringify(state)) as WorkspaceTeamStateOutput;
  const pick = (source: object, keys: object = source) => Object.fromEntries(
    Object.keys(keys).map(key => [key, (source as Record<string, unknown>)[key]]));
  const byId = (board?: WorkspaceSwarmBoardSummary | null) => Object.fromEntries(
    board?.agentTitles?.map(({ agentId, title }) => [agentId, title]) ?? []);
  return {
    ...rest,
    agents: agents.map(agent => agent.status === "running" ? { ...agent, updatedAt: null } : agent),
    swarmBoard: swarmBoard && {
      ...pick(swarmBoard, whole),
      tasks: swarmBoard.tasks.map((row, index) => pick(row, whole?.tasks[index])),
      watchdog: {
        ...swarmBoard.watchdog,
        warnings: swarmBoard.watchdog.warnings.map((row, index) => ({
          ...pick(row, whole?.watchdog.warnings[index]), elapsedMs: null,
        })),
        evaluatedAtMs: null,
      },
      snapshotUpdatedAtMs: null,
      // Only looked up by session, so more of them do no harm.
      agentTitles: pick(byId(swarmBoard), byId(whole)),
      agentTitlesAuthoritative: null,
    },
  };
}

for (const hasPool of [true, false]) {
  describe(hasPool ? "a panel of a team with a worker pool" : "a panel of a team with a member for each ticket", () => {
    for (const agentId of [undefined, ROOT_ID]) {
      test(`ends up with what the host answers for the ${agentId ? "commander" : "workspace"}`, async t => {
        const team = await startTeam(t, { hasPool });
        const first = team.memberFor("one");
        const second = team.memberFor("two");
        let state = await team.readState(agentId);
        assert.equal(state.swarmBoard?.tasks.length, 3);

        async function check(message: string, { needsWhole = false } = {}) {
          team.calls.length = 0;
          const updated = await team.update(state, agentId);
          assert.equal(team.calls.includes(getWorkspaceTeamStateRpc.name), false);
          const whole = await team.readState(agentId);
          if (needsWhole) {
            assert.equal(updated, null, message);
          } else {
            assert.ok(updated, message);
            assert.deepEqual(comparable(updated, whole), comparable(whole, whole), message);
            if (hasPool) {
              const detail = { ...whole, swarmBoard: await team.readBoard() };
              assert.deepEqual(comparable(updated, detail).swarmBoard, comparable(detail, detail).swarmBoard, message);
            }
          }
          state = updated ?? whole;
        }

        await team.claim(first, "one");
        await team.claim(second, "two");
        await check("both members took a task");

        await team.report(first, { status: "in_progress", summary: "Reading the code" });
        team.change(first, { title: "Reads the code" });
        await check("one member works");

        await team.report(second, { status: "in_progress" });
        await team.report(second, { status: "blocked", blocker: "Needs the result of one", waitingOn: ["one"] });
        team.change(second, { status: "idle", currentModeId: null });
        // Without a pool, the row of a member also shows that it is about to wake up.
        await check("the other member waits", { needsWhole: !hasPool });

        team.setWaiting(first, 2);
        team.change(ROOT_ID, { status: "idle" });
        await check("messages wait for a member");

        team.setWaking(second);
        await check("the other member is about to wake up");
        assert.equal(state.agents.find(row => row.agentId === second)?.swarmPendingWakeup, hasPool ? undefined : true);
        team.setWaking();
        await check("the other member woke up");

        await team.report(first, { status: "done", evidence: "All tests pass" });
        team.change(first, { status: "idle" });
        await check("the first task is done");

        await team.plan("four");
        await check("the commander adds a task", { needsWhole: !hasPool });

        await team.sendBack("one");
        await check("the commander sends a task back", { needsWhole: true });
      });
    }
  });
}

describe("team.member_queues", () => {
  test("counts the messages that wait for the busy members of a commander", async t => {
    const team = await startTeam(t, { hasPool: true });
    const busy = team.memberFor("one");
    const idle = team.memberFor("two");
    team.setWaiting(busy, 2);
    team.setWaiting(idle, 1);
    team.change(idle, { status: "idle" });
    team.hostReads.length = 0;

    const { ok, members } = await team.readQueues();
    assert.equal(ok, true);
    assert.deepEqual(members.map(({ agentId }) => agentId).sort(), [busy, idle].sort());
    assert.partialDeepStrictEqual(members.find(({ agentId }) => agentId === busy)?.messageQueue, {
      queuedCount: 2, commanderQueuedCount: 2,
    });
    assert.equal(members.find(({ agentId }) => agentId === idle)?.messageQueue, undefined);
    assert.deepEqual(team.hostReads, [{ [PARENT_AGENT_ID_LABEL]: ROOT_ID }]);
  });

  test("tells who is about to wake up as soon as the Doorbell does", async t => {
    const team = await startTeam(t, { hasPool: false });
    const member = team.memberFor("two");
    await team.readState();
    const readWaking = async () => (await team.readQueues()).pendingWakeupAgentIds;
    assert.deepEqual(await readWaking(), []);
    team.hostReads.length = 0;
    team.setWaking(member);
    assert.deepEqual(await readWaking(), [member]);
    assert.deepEqual(team.hostReads, [{ [PARENT_AGENT_ID_LABEL]: ROOT_ID }]);
    team.setWaking();
    assert.deepEqual(await readWaking(), []);
  });

  test("only answers for an open commander of the workspace", async t => {
    const team = await startTeam(t, { hasPool: true });
    const refused = { ok: false, members: [] };
    assert.deepEqual(await team.readQueues({ commanderId: team.memberFor("one") }), refused);
    assert.deepEqual(await team.readQueues({ workspaceId: "elsewhere" }), refused);
    await assert.rejects(team.readQueues({ commanderId: "nobody" }));
    team.change(ROOT_ID, { status: "closed" });
    assert.deepEqual(await team.readQueues(), refused);
  });
});
