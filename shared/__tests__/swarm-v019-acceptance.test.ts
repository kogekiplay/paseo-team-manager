import { z } from "zod";
import { swarmBoardInputSchema, swarmPlanInputSchema } from "../../server/swarm-tools.ts";
import {
  swarmChangesOutputSchema, swarmPlanTaskExtensionFields, swarmUpdatesEventSchema, SwarmModeSummarySchema,
  WorkspaceSwarmBoardSummarySchema, WorkspaceSwarmMessageSummarySchema,
} from "../contracts.ts";
import { downgradeTeamSettingsV019ToV018, downgradeTeamSettingsV020ToV019, SETTINGS_VERSION } from "../settings.ts";
import {
  claimSwarmTask, isSwarmTaskReady, postSwarmMessage, registerSwarmTasks, sendBackSwarmTask, updateSwarmTask,
  SwarmTaskInputSchema, type SwarmBoard,
} from "../swarm-board.ts";
import { computeSwarmAuthoritativeCapacity, SwarmReservationSchema, type SwarmReservation } from "../swarm-capacity.ts";
import { appendSwarmEvents, deriveSwarmEvents, readSwarmJournal, SwarmEventSchema, type SwarmEvent } from "../swarm-events.ts";
import {
  applySwarmModePatch, buildSwarmModeTogglePatch, resolveSwarmModeState, SwarmModeSettingsSchema, toSwarmModeSummary,
} from "../swarm-mode.ts";
import {
  expandSwarmPlanInput, isValidSwarmTicket, MAX_SWARM_PLAN_BATCH, SWARM_TICKET_LABEL_KEY, swarmUtf8ByteLength,
  validSwarmWorkspaceTargets,
} from "../swarm-plan.ts";
import {
  computeSwarmWakeRoutes, formatDoorbellWakeMessage, projectVisibleSwarmEvents, projectVisibleSwarmMessages,
  SWARM_DOORBELL_LIMITS, type SwarmWakeInput,
} from "../swarm-routing.ts";
import * as runtime from "../swarm-runtime-state.ts";
import { isSwarmRunMember, type SwarmRunMember } from "../swarm-scope.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testV019Acceptance(kit: SwarmTestKit) {
  const { test, register, spec, running, success, scope, commander, worker, done, resolve, restore } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;

  test("v0.19 and v0.20 dispatch policies preserve the old wire shape, effective window and immutable v9 rollback", () => {
    assert.equal(SETTINGS_VERSION, 10);
    const legacy = SwarmModeSettingsSchema.parse({ enabled: true, activatedAt: 1, expiresAt: 100 });
    const before = resolveSwarmModeState(legacy, 2);
    const summary = SwarmModeSummarySchema.parse(toSwarmModeSummary(before));
    for (const key of ["autoDispatch", "peerWake", "enforceSwarmDispatch"] as const) {
      assert.equal(Object.hasOwn(legacy, key), false);
      if (key === "enforceSwarmDispatch") assert.equal(Object.hasOwn(summary, key), false);
      else assert.equal(summary[key], true);
      assert.equal(SwarmModeSettingsSchema.safeParse({ [key]: 1 }).success, false);
      assert.equal(SwarmModeSummarySchema.safeParse({ ...summary, [key]: "true" }).success, false);
    }
    assert.partialDeepStrictEqual(before, {
      active: true, autoDispatchEnabled: true, peerWakeEnabled: true, enforceSwarmDispatchEnabled: true,
    });
    assert.equal(Object.hasOwn(summary, "enforceSwarmDispatchEnabled"), false);
    const opened = buildSwarmModeTogglePatch(legacy, true, { nowMs: 3 });
    assert.partialDeepStrictEqual(resolveSwarmModeState(opened, 3), {
      autoDispatchEnabled: true, peerWakeEnabled: true, enforceSwarmDispatchEnabled: true,
    });
    const changed = applySwarmModePatch(opened, { autoDispatch: false, peerWake: false }, 4);
    assert.deepEqual(changed, { ...opened, autoDispatch: false, peerWake: false });
    assert.partialDeepStrictEqual(resolveSwarmModeState(changed, 4), {
      active: true, autoDispatchEnabled: false, peerWakeEnabled: false, enforceSwarmDispatchEnabled: true,
    });
    assert.partialDeepStrictEqual(resolveSwarmModeState(opened, opened.expiresAt!), {
      expired: true, autoDispatchEnabled: false, peerWakeEnabled: false, enforceSwarmDispatchEnabled: false,
    });
    const optedOut = buildSwarmModeTogglePatch(legacy, true, { nowMs: 3, enforceSwarmDispatch: false });
    assert.deepEqual(optedOut, { ...opened, enforceSwarmDispatch: false });
    const resolved = resolveSwarmModeState(optedOut, 4);
    assert.equal(resolved.enforceSwarmDispatchEnabled, false);
    assert.equal(resolved.enforceSwarmDispatch, false);
    assert.equal(Object.hasOwn(SwarmModeSummarySchema.parse(toSwarmModeSummary(resolved)), "enforceSwarmDispatch"), false);
    assert.equal(SwarmModeSummarySchema.safeParse({ ...summary, enforceSwarmDispatch: true }).success, false);
    const values = { swarmMode: { ...legacy, extra: 1 }, desktopQA: { enabled: false }, peerWake: 3 };
    const raw = { ...values, swarmMode: {
      ...values.swarmMode, autoDispatch: true, peerWake: false, fixedExpiresAt: 100, enforceSwarmDispatch: false,
    } };
    const envelope = { version: 9, revision: 7, values: raw, custom: { peerWake: true } };
    const original = structuredClone(envelope);
    const projected = downgradeTeamSettingsV019ToV018(envelope);
    assert.deepEqual(projected, { ...envelope, values });
    assert.deepEqual(downgradeTeamSettingsV019ToV018(downgradeTeamSettingsV020ToV019(envelope)), projected);
    assert.deepEqual(downgradeTeamSettingsV019ToV018(raw), values);
    assert.deepEqual(downgradeTeamSettingsV019ToV018({ swarmMode: { enforceSwarmDispatch: true } }), { swarmMode: {} });
    assert.equal(downgradeTeamSettingsV019ToV018(projected), projected);
    assert.deepEqual(envelope, original);
    for (const value of [null, "v9", [], {}, values]) assert.equal(downgradeTeamSettingsV019ToV018(value), value);
  });

  test("v0.19 tool candidates fit 4096 UTF-8 bytes through both host projections in both directions", () => {
    const task = swarmPlanInputSchema.shape.tasks.unwrap().element.safeExtend(swarmPlanTaskExtensionFields);
    const plan = swarmPlanInputSchema.safeExtend({
      tasks: z.array(task).min(1).max(MAX_SWARM_PLAN_BATCH).optional(),
    }).refine(input => !input.tasks || validSwarmWorkspaceTargets(input.tasks));
    assert.ok(Object.hasOwn(task.shape, "existingWorkspaceId"));
    assert.equal(Object.hasOwn(plan.shape.fanout.unwrap().shape, "existingWorkspaceId"), false);
    assert.equal(Object.hasOwn(swarmBoardInputSchema.shape, "autoDispatch"), false);
    const schemas: z.ZodType[] = [plan, swarmBoardInputSchema, WorkspaceSwarmBoardSummarySchema, swarmUpdatesEventSchema,
      swarmChangesOutputSchema, SwarmModeSummarySchema, SwarmEventSchema];
    for (const schema of Object.values(runtime)) {
      if (schema instanceof z.ZodType) schemas.push(schema);
    }
    for (const schema of schemas) {
      for (const io of ["input", "output"] as const) {
        const draft = z.toJSONSchema(schema, { io, target: "draft-7" });
        const projections: unknown[] = [draft, z.toJSONSchema(schema, { io, target: "draft-2020-12" })];
        const tool = schema === plan || schema === swarmBoardInputSchema;
        if (tool) projections.push(z.toJSONSchema(z.fromJSONSchema(draft), { io }));
        for (const projection of projections) {
          const json = JSON.stringify(projection);
          assert.doesNotMatch(json, /\$ref|\$defs|\\[pP]\{/);
          if (tool) assert.ok(swarmUtf8ByteLength(json) < 4096, io + " " + swarmUtf8ByteLength(json));
        }
      }
    }
    const work = { roleId: "backend", title: "fix", goal: "verify", existingWorkspaceId: "ws", isolation: "worktree" } as const;
    const input = { operationId: "op", autoDispatch: true, tasks: [work] };
    assert.deepEqual(plan.parse(input), input);
    for (const tasks of [[{ ...work, isolation: "inherit" as const }], [work, { ...work, taskId: "next" }]]) {
      assert.equal(plan.safeParse({ ...input, tasks }).success, false);
      assert.throws(() => expandSwarmPlanInput({ tasks }), TypeError);
    }
    const [expanded] = expandSwarmPlanInput(input);
    assert.equal(expanded.existingWorkspaceId, "ws");
    const registered = success(registerSwarmTasks(kit.empty(), {
      actor: commander, operationId: "register", nowMs: 2, tasks: [expanded],
    }));
    assert.equal(restore(registered.board).tasks[0].workspaceId, "ws");
    assert.equal(SWARM_TICKET_LABEL_KEY, "ptm_swarm");
    assert.ok(isValidSwarmTicket("a0_-".repeat(6)));
    assert.ok(isValidSwarmTicket("03af".repeat(8)));
    for (const value of [null, "a".repeat(21), "a".repeat(22) + "/", "a".repeat(22) + " "]) {
      assert.equal(isValidSwarmTicket(value), false);
    }
  });

  const wake: SwarmEvent = {
    kind: "peer_wake", seq: 2, revision: 1, atMs: 2, actorAgentId: "w1", actorRoleId: "backend", targetAgentId: "w2",
    targetRoleId: "frontend", taskId: "T1", attempt: 1, wakeReason: "mention", deliveryStatus: "queued",
    fromSeq: 1, throughSeq: 1, count: 1, summary: "ready",
  };
  test("peer_wake is a strict delivery record with disjoint fields and independent per-recipient outcomes", () => {
    assert.deepEqual(SwarmEventSchema.parse(wake), wake);
    for (const change of [{ kind: "task_updated" }, { ownerAgentId: "w1" }, { path: "src/a" }, { body: "raw" },
      { fromSeq: 2 }, { wakeReason: "read" }, { deliveryStatus: "started" }, { summary: "providerOptions" },
      { summary: "ptm_swarm=" + "x".repeat(32) }, { targetRoleId: "/Users/private" }]) {
      assert.equal(SwarmEventSchema.safeParse({ ...wake, ...change }).success, false);
    }
    const state = { board: running(), reservations: [] };
    const { seq, revision, atMs, ...draft } = wake;
    const explicitEvents = [draft, { ...draft, targetAgentId: "w3", summary: "x".repeat(250) + " password=bad" }];
    const drafts = deriveSwarmEvents(state, state, { atMs, explicitEvents });
    const journal = appendSwarmEvents(readSwarmJournal(null), drafts, { revision, atMs });
    assert.deepEqual(journal.events.map(event => event.summary), ["ready", "[REDACTED]"]);
    const message = { messageId: "m", kind: "blocker", fromAgentId: "w1", fromRoleId: "backend",
      toAgentId: null, toRoleId: null, toTaskId: "T2", taskId: "T1", body: "help", createdAtMs: 2 };
    assert.deepEqual(WorkspaceSwarmMessageSummarySchema.parse(message), message);
    assert.equal(WorkspaceSwarmMessageSummarySchema.safeParse({ ...message, toAgentIds: ["w2"] }).success, false);
    assert.equal(swarmUpdatesEventSchema.shape.reason.parse("peer_wake"), "peer_wake");
    const delta = { ok: true, runId: "run", generation: 1, revision, eventSeq: 2, events: journal.events,
      nextAfterSeq: 2, hasMore: false, needsResync: false, tasks: [], recentMessages: [message], changedSections: ["events"] };
    assert.deepEqual(swarmChangesOutputSchema.parse(delta), delta);
  });

  const root: SwarmRunMember = { ...commander, roleKind: "commander", status: "idle", parentAgentId: null };
  function context(board: SwarmBoard, owner: SwarmReservation["deliveryOwner"] = "doorbell") {
    const members: SwarmRunMember[] = [root];
    const reservations: SwarmReservation[] = [];
    for (const [index, item] of board.tasks.entries()) {
      const agentId = item.ownerAgentId ?? "w" + (index + 1);
      const parent = board.tasks.find(task => task.taskId === item.parentTaskId);
      const parentAgentId = parent?.ownerAgentId ?? root.agentId;
      const dispatchId = "dispatch-" + item.taskId;
      const binding = { ...scope, taskId: item.taskId, roleId: item.roleId, dispatchId, parentAgentId, workspaceId: "ws" };
      members.push({ ...binding, agentId, bound: true, attempt: item.attempt, status: "idle", provider: "codex",
        roleKind: parent ? "helper" : item.allowLeadSpawn ? "lead" : "worker" });
      reservations.push(SwarmReservationSchema.parse({ ...binding, taskAttempt: item.attempt, status: "bound",
        boundAgentId: agentId, depth: parent ? 2 : 1, deliveryOwner: owner, targetProvider: "codex",
        createdAtMs: 1, updatedAtMs: 2, expiresAtMs: 500, isReuse: false }));
    }
    return { board, reservations, members, swarmActive: true, peerWakeEnabled: true, actorAgentId: worker.agentId };
  }
  const work = running(register([spec(), spec("T2", { roleId: "frontend", dependsOn: ["T1"] }), spec("T3")]));
  const post = { ...context(work), action: "post", messageKind: "mention", toTaskId: "T2" } as const;
  const routes = (input: SwarmWakeInput) => {
    const result = computeSwarmWakeRoutes(input);
    assert.ok(result.ok);
    return result;
  };
  const targets = (input: SwarmWakeInput) => routes(input).routes.map(route => route.targetAgentId);

  test("directed messages freeze pending recipients at commit and replay without broadening read access", () => {
    const routed = routes(post);
    assert.deepEqual(routed.toAgentIds, ["w2"]);
    const input = { actor: worker, operationId: "direct", nowMs: 6, taskId: "T1", toTaskId: "T2",
      kind: "mention" as const, summary: "verify", body: "check API" };
    const result = success(postSwarmMessage(work, input, routed.toAgentIds));
    const board = restore(result.board);
    assert.equal(success(postSwarmMessage(board, input, ["w3"])).replayed, true);
    const message = board.messages[0];
    assert.deepEqual(message.toAgentIds, ["w2"]);
    const current = context(board);
    const event = { kind: "message_posted" as const, seq: 1, atMs: 6, revision: board.revision, messageId: message.messageId };
    assert.equal(projectVisibleSwarmMessages(current, "w2")[0].body, input.body);
    assert.equal(Object.hasOwn(projectVisibleSwarmMessages(current, "w2")[0], "operationId"), false);
    assert.deepEqual(projectVisibleSwarmEvents(current, "w2", [event, wake]), [event, wake]);
    assert.deepEqual(projectVisibleSwarmEvents(current, "w3", [event, wake]), []);
    const replacement = context(board);
    replacement.members[2].agentId = replacement.reservations[1].boundAgentId = "new";
    assert.deepEqual(projectVisibleSwarmMessages(replacement, "new"), []);
    assert.deepEqual(projectVisibleSwarmEvents(replacement, "new", [event, wake]), []);
    const roleInput = { ...input, operationId: "role", toTaskId: undefined, toRoleIds: ["frontend"] };
    const role = success(postSwarmMessage(work, roleInput, ["w2"])).board;
    assert.deepEqual(projectVisibleSwarmMessages({ ...replacement, board: role }, "new"), []);
    assert.deepEqual(targets({ ...post, ...replacement, board: role, messageId: role.messages[0].messageId,
      toTaskId: undefined, toRoleId: "frontend" }), []);
    assert.equal(success(postSwarmMessage(board, { ...input, operationId: "again" }, ["w2"])).receipt.deduplicated, true);
  });

  test("same-run routing rejects mismatched bindings, unauthorized senders and ambiguous mentions", () => {
    const { members, reservations } = post;
    assert.equal(isSwarmRunMember(work, members[1], [{ ...reservations[0], autoDispatch: true }]), false);
    assert.ok(isSwarmRunMember(work, { ...members[1], createNonce: "proof" },
      [{ ...reservations[0], autoDispatch: true, createNonce: "proof" }]));
    for (const change of [{ serverId: "other" }, { rootCommanderId: "other" }, { generation: 2 }, { runId: "other" },
      { attempt: 2 }, { archived: true }, { background: true }, { status: "closed" }, { bound: false }, { provider: "other" },
      { workspaceId: "other" }, { dispatchId: "other" }, { parentAgentId: "other" }, { createNonce: "other" }]) {
      const invalid = { ...members[2], ...change };
      assert.equal(isSwarmRunMember(work, invalid, reservations), false);
      assert.equal(computeSwarmWakeRoutes({ ...post, members: [root, members[1], invalid] }).ok, false);
    }
    assert.deepEqual(targets({ ...post, toTaskId: undefined, toAgentId: "w2" }), ["w2"]);
    for (const input of [{ ...post, toRoleId: "backend" }, { ...post, toTaskId: undefined, body: "@w2" },
      { ...post, taskId: "T2" }, { ...post, actorAgentId: "w2" }, { ...post, toTaskId: "unknown" }]) {
      assert.equal(computeSwarmWakeRoutes(input).ok, false);
    }
    for (const messageKind of ["finding", "evidence"] as const) {
      assert.deepEqual(targets({ ...post, messageKind }), ["w2"]);
      assert.deepEqual(targets({ ...post, messageKind, toTaskId: undefined }), []);
    }
    assert.deepEqual(targets({ ...post, messageKind: "blocker" }), [root.agentId, "w2"]);
    assert.deepEqual(targets({ ...post, messageKind: "blocker", toTaskId: undefined, toAgentId: root.agentId }), [root.agentId]);
    for (const change of [{ replayed: true }, { deduplicated: true }, { body: "收到" }, { lateProposal: true },
      { swarmActive: false }, { peerWakeEnabled: false }]) assert.deepEqual(targets({ ...post, ...change }), []);
  });

  test("role expansion is atomic at 8 for Worker and Lead and 32 for Root", () => {
    for (const role of ["worker", "lead", "commander"]) {
      const limit = role === "commander" ? 32 : 8;
      for (const count of [limit, limit + 1]) {
        const board = running(register([spec("T1", { allowLeadSpawn: role === "lead" }),
          ...Array.from({ length: count }, (_, index) => spec("f" + index, { roleId: "frontend" }))]));
        const input = { ...context(board), action: "post", actorAgentId: role === "commander" ? root.agentId : worker.agentId,
          messageKind: "mention", toRoleId: "frontend" } as const;
        if (count === limit) assert.equal(targets(input).length, count);
        else assert.deepEqual(computeSwarmWakeRoutes(input), { ok: false, code: "FANOUT_LIMIT" });
      }
    }
  });

  test("completion wakes ready dependencies and reports independent branches to the Commander once", () => {
    const before = running(register([spec(), spec("T2", { dependsOn: ["T1"] }), spec("T3", { dependsOn: ["T1"], contractRefs: ["api"] }),
      spec("T4"), spec("T5", { dependsOn: ["T1", "T4"] })]));
    const after = success(updateSwarmTask(before, done)).board;
    assert.equal(isSwarmTaskReady(before, "T2"), false);
    assert.equal(isSwarmTaskReady(after, "T2"), true);
    assert.equal(isSwarmTaskReady(after, "T3"), false);
    assert.equal(isSwarmTaskReady({ ...after, status: "draining" }, "T2"), false);
    const writers = running(register([spec("T1", { writePaths: ["src"] }), spec("T2", { writePaths: ["src/api.ts"] })]));
    assert.equal(isSwarmTaskReady(writers, "T2"), false);
    assert.equal(isSwarmTaskReady(success(updateSwarmTask(writers, done)).board, "T2"), true);
    const update = { ...context(after), action: "update", taskId: "T1", previousBoard: before } as const;
    assert.deepEqual(targets(update), ["w2"]);
    assert.deepEqual(targets({ ...update, board: { ...after, status: "draining" }, swarmActive: false }), []);
    assert.deepEqual(targets({ ...update, members: update.members.slice(0, 2) }), []);
    assert.deepEqual(targets({ ...update, previousBoard: after }), []);
    assert.deepEqual(targets({ ...update, board: { ...after, status: "completed" } }), []);
    const independent = running(register([spec(), spec("T2")]));
    const branch = success(updateSwarmTask(independent, done)).board;
    const notify = { ...update, ...context(branch), previousBoard: independent };
    assert.deepEqual(targets(notify), [root.agentId]);
    assert.deepEqual(targets({ ...notify, previousBoard: branch }), []);
    const ended = structuredClone(after);
    for (const task of ended.tasks.filter(item => item.dependsOn.includes("T1"))) task.status = "failed";
    assert.deepEqual(targets({ ...update, ...context(ended) }), [root.agentId]);
    const single = running();
    const finished = success(updateSwarmTask(single, done)).board;
    for (const owner of ["native", "legacy_unknown", "doorbell"] as const) {
      const input = { ...update, ...context(finished, owner), previousBoard: single };
      assert.deepEqual(targets(input), owner === "doorbell" ? [root.agentId] : []);
      assert.deepEqual(targets({ ...input, board: { ...finished, status: "draining" }, swarmActive: false }),
        owner === "doorbell" ? [root.agentId] : []);
    }
    const returned = success(sendBackSwarmTask(finished, { actor: commander, taskId: "T1", operationId: "return",
      nowMs: 6, feedback: "retry", expectedVersion: 4, attempt: 1 })).board;
    const back = routes({ ...context(returned), action: "send_back", actorAgentId: root.agentId,
      previousBoard: finished, taskId: "T1" });
    assert.deepEqual(back.cancelAttempt, { taskId: "T1", attempt: 1 });
    assert.deepEqual(back.routes, []);
  });

  test("Helpers require an unambiguous bound Lead, can contact peers and aggregate only the last completion", () => {
    const lead = running(register([spec("T1", { allowLeadSpawn: true }), spec("T2", { parentTaskId: "T1" }),
      spec("T3", { parentTaskId: "T1" }), spec("T4")]));
    const start = (board: SwarmBoard, taskId: string, agentId: string) => {
      const input = { taskId, actor: { ...worker, agentId }, nowMs: board.updatedAtMs + 1 };
      const claimed = success(claimSwarmTask(board, { ...kit.claim, ...input })).board;
      return success(updateSwarmTask(claimed, { ...kit.start, ...input })).board;
    };
    const previousBoard = start(start(lead, "T2", "w2"), "T3", "w3");
    const helper = { ...post, ...context(previousBoard), actorAgentId: "w2", toTaskId: "T4" };
    assert.deepEqual(targets(helper), ["w4"]);
    const alert = routes({ ...helper, messageKind: "blocker", body: "private detail" });
    assert.deepEqual(alert.toAgentIds, ["w4"]);
    assert.deepEqual(alert.routes.map(route => route.targetAgentId), ["w1", "w4"]);
    assert.equal(alert.routes[0].summary, "TASK_BLOCKED");
    assert.equal(computeSwarmWakeRoutes({ ...helper, members: helper.members.filter(m => m.agentId !== "w1") }).ok, false);
    const duplicate = context(previousBoard);
    for (const i of [1, 2]) {
      duplicate.members[i].createNonce = duplicate.reservations[i - 1].createNonce = "same";
    }
    assert.equal(computeSwarmWakeRoutes({ ...helper, ...duplicate, actorAgentId: "w2" }).ok, false);
    const first = success(updateSwarmTask(previousBoard, { ...done, actor: kit.other, taskId: "T2", nowMs: 8 })).board;
    assert.deepEqual(targets({ ...context(first), previousBoard, actorAgentId: "w2", action: "update", taskId: "T2" }), []);
    const unbound = context(structuredClone(first));
    unbound.members = unbound.members.filter(member => member.agentId !== "w3");
    unbound.reservations = unbound.reservations.filter(ticket => ticket.taskId !== "T3");
    assert.equal(unbound.board.tasks[2].ownerAgentId, "w3");
    assert.deepEqual(targets({ ...unbound, previousBoard, actorAgentId: "w2", action: "update", taskId: "T2" }), ["w1"]);
    Object.assign(unbound.board.tasks[2], { status: "pending", ownerAgentId: null });
    assert.deepEqual(targets({ ...unbound, previousBoard, actorAgentId: "w2", action: "update", taskId: "T2" }), ["w1"]);
    const last = success(updateSwarmTask(first, { ...done, actor: { ...worker, agentId: "w3" }, taskId: "T3", nowMs: 9 })).board;
    assert.deepEqual(targets({ ...context(last), previousBoard: first, actorAgentId: "w3", action: "update", taskId: "T3" }), ["w1"]);
    assert.deepEqual(targets({ ...helper, messageKind: "blocker", toTaskId: undefined, pausedAgentIds: new Set(["w1"]) }),
      [root.agentId]);
  });

  test("breaking proposals reach consumers and Root once, then acceptance re-evaluates pending work", () => {
    const before = running(register([spec(), spec("T2", { contractRefs: ["api"] }), spec("T3")]));
    const proposed = success(postSwarmMessage(before, { ...kit.proposal, taskId: "T1", breaking: true })).board;
    const contract = { ...context(proposed), action: "post", messageKind: "contract",
      messageId: proposed.messages[0].messageId, previousBoard: before } as const;
    assert.deepEqual(targets(contract), ["w2", root.agentId]);
    assert.deepEqual(targets({ ...contract, previousBoard: proposed }), []);
    const accepted = success(resolve(proposed, { kind: "accept_contract", contractKey: "api", version: 1 })).board;
    const accept = { ...context(accepted), actorAgentId: root.agentId, action: "resolve", resolution: "accept_contract",
      contractKey: "api", previousBoard: proposed } as const;
    assert.deepEqual(targets(accept), ["w2"]);
    assert.deepEqual(targets({ ...accept, previousBoard: accepted }), []);
    assert.equal(projectVisibleSwarmMessages(contract, "w2").length, 1);
    assert.deepEqual(projectVisibleSwarmMessages(contract, "w3"), []);
  });

  test("blockers and failures route to the direct parent, cancellation pauses and stale turn outcomes are silent", () => {
    const previousBoard = running();
    const blocked = success(updateSwarmTask(previousBoard, { ...done, status: "blocked", blocker: "/Users/private" })).board;
    const input = { ...context(blocked), action: "update", taskId: "T1", previousBoard } as const;
    assert.partialDeepStrictEqual(routes(input).routes[0], { targetAgentId: root.agentId, summary: "[REDACTED]" });
    const resumed = success(resolve(blocked, { kind: "unblock_task", taskId: "T1", expectedVersion: 4 })).board;
    assert.deepEqual(targets({ ...context(resumed), action: "resolve", actorAgentId: root.agentId,
      resolution: "unblock_task", taskId: "T1", previousBoard: blocked }), ["w1"]);
    const failed = success(updateSwarmTask(previousBoard, { ...done, status: "failed" })).board;
    assert.deepEqual(targets({ ...input, ...context(failed) }), [root.agentId]);
    const turn = { ...context(previousBoard), action: "turn.after", outcome: "failed", turnId: "turn" } as const;
    assert.deepEqual(targets(turn), [root.agentId]);
    assert.deepEqual(targets({ ...turn, ...context(failed) }), []);
    assert.equal(routes(turn).pause?.reason, "turn_failed");
    assert.equal(routes({ ...turn, outcome: "canceled" }).pause?.reason, "user_canceled");
    assert.equal(routes({ ...turn, outcome: "completed" }).flushAgentId, "w1");
    assert.equal(routes({ ...turn, currentTurnId: "later" }).pause, undefined);
    assert.equal(routes({ ...turn, action: "archive" }).cancelAgentId, "w1");
  });

  test("private v1 state prunes confirmed history first, then retains a single resync range", () => {
    const rootKey = runtime.swarmDeliveryKey(scope);
    const deliveryKey = runtime.swarmDeliveryKey({ ...scope, agentId: "w1", dispatchId: "d", attempt: 1 });
    assert.notEqual(rootKey, deliveryKey);
    const cursor = { ...runtime.initialSwarmDeliveryState(5), lastReadSeq: 1 };
    const small = { deliveryState: { [deliveryKey]: cursor } };
    const intent = { deliveryKey, wakeReason: "mention" as const, fromSeq: 6, throughSeq: 7 };
    const pending = [{ ...intent, fromSeq: 1, throughSeq: 5 }, intent];
    const state = { ...small, pendingNotifications: pending };
    const retained = { ...small, pendingNotifications: [intent] };
    const bytes = (value: unknown) => swarmUtf8ByteLength(JSON.stringify(value));
    assert.deepEqual(runtime.pruneSwarmRuntimePrivateState(state, bytes(retained)), retained);
    const stale = { ...state, deliveryState: { ...state.deliveryState,
      [rootKey]: { ...cursor, pausedReason: "closed" as const } } };
    assert.deepEqual(runtime.pruneSwarmRuntimePrivateState(stale, bytes(retained)), retained);
    assert.deepEqual(state.pendingNotifications, pending);
    const unread = { ...intent, throughSeq: 10 };
    const count = Math.ceil(runtime.MAX_SWARM_RUNTIME_PRIVATE_BYTES / bytes(unread));
    const large = { ...state, pendingNotifications: [...pending, ...Array(count).fill(unread)] };
    assert.equal(runtime.SwarmRuntimePrivateStateSchema.safeParse(large).success, false);
    const compact = runtime.pruneSwarmRuntimePrivateState(large);
    assert.deepEqual(compact, { ...small, pendingNotifications: [{ needsResync: true, fromSeq: 6, throughSeq: 10 }] });
    assert.deepEqual(runtime.pruneSwarmRuntimePrivateState(compact), compact);
    assert.throws(() => runtime.pruneSwarmRuntimePrivateState(compact, bytes(small)), /SNAPSHOT_TOO_LARGE/);
    assert.deepEqual(runtime.SwarmRuntimePrivateStateSchema.parse({}), {});
    assert.equal(runtime.SwarmRuntimePrivateStateSchema.safeParse({ deliveryState: { bogus: cursor } }).success, false);
    assert.equal(runtime.SwarmDeliveryStateSchema.safeParse({ ...cursor, inFlightMessageId: "only" }).success, false);
    assert.equal(runtime.SwarmPendingNotificationSchema.safeParse({ ...intent, body: "raw" }).success, false);
    assert.equal(runtime.SwarmStallStateSchema.safeParse({ lastProgressAtMs: 1, lastProgressEventSeq: 1,
      reminderCount: 4, lastReminderAtMs: null, paused: false }).success, false);
  });

  test("private handoff lists have identical task, tool and snapshot bounds and reject credentials", () => {
    const fields = ["blueprintRefs", "decisions", "acceptance", "forbidden"] as const;
    const notes = ["/Users/local/contract.md", "C:\\work\\design.md", "file:///tmp/notes", "verify nonce rotation",
      "Do NOT edit outside /Users/local/worktree", "x".repeat(1500)];
    const limit = Array.from({ length: 64 }, (_, index) => notes[index] ?? "note " + index);
    for (const field of fields) {
      const input = { taskId: "one", roleId: "backend", title: "Title", goal: "Verify", [field]: ["  nonce ", " /tmp/reference ", " " + "x".repeat(1500)] };
      const normalized = ["nonce", "/tmp/reference", "x".repeat(1500)];
      assert.deepEqual(SwarmTaskInputSchema.parse(input)[field], normalized);
      assert.deepEqual(swarmPlanInputSchema.parse({ operationId: "plan", tasks: [input] }).tasks![0][field], normalized);
      assert.deepEqual(runtime.SwarmHandoffSchema.parse({ taskId: "one", attempt: 1, [field]: input[field] })[field], normalized);
      for (const [value, valid] of [
        [limit, true], [[...limit, "overflow"], false], [[" "], false], [["x".repeat(1501)], false],
        [["apiKey=private"], false], [["sk-example"], false], [["Bearer example"], false],
        [["-----BEGIN PRIVATE KEY-----"], false], [["bad\u0000input"], false], [["a\u061cb"], false],
        [["path /tmp/notes\tverify nonce\r\n🚀"], true],
        [["a\u001bb"], false], [["\u000btrim"], false], [["trim\u000c"], false], [["a\u007fb"], false],
        [["a\u0085b"], false], [["a\u009fb"], false], [["a\ud800b"], false], [["a\udfffb"], false],
        [["x\u200fy"], false], [["a\u202eb"], false], [["\u2066abc\u2069"], false],
      ] as const) {
        const task = { taskId: "check-nonce", roleId: "backend", title: "Check", goal: "Verify", [field]: value };
        const handoff = { taskId: task.taskId, attempt: 1, [field]: value };
        assert.equal(SwarmTaskInputSchema.safeParse(task).success, valid, field);
        assert.equal(swarmPlanInputSchema.safeParse({ operationId: "plan", tasks: [task] }).success, valid, field);
        assert.equal(runtime.SwarmHandoffSchema.safeParse(handoff).success, valid, field);
      }
    }
  });

  test("new task and plan identifiers meet the persisted dispatch constraints before registration", () => {
    for (const field of ["taskId", "roleId", "branchName", "workspaceId", "existingWorkspaceId"]) {
      for (const invalid of ["/Users/private", "file:///tmp/id", "nonce=unsafe", "bad\u202eid"]) {
        assert.equal(SwarmTaskInputSchema.safeParse({ ...spec(), [field]: invalid }).success, false, field);
      }
    }
    const result = registerSwarmTasks(kit.empty(), {
      actor: commander, operationId: "/Users/private", nowMs: 2, tasks: [spec()],
    });
    assert.equal(result.ok, false);
    assert.ok(SwarmTaskInputSchema.safeParse(spec("check-nonce", { branchName: "feature/nonce" })).success);
  });

  test("normalized write paths must round-trip through the board snapshot", () => {
    for (const path of ["./ /a", "./   /", "./ . /a"]) {
      assert.equal(SwarmTaskInputSchema.safeParse(spec("T1", { writePaths: [path] })).success, false, path);
    }
    const board = register([spec("T1", { writePaths: ["./src/a b.ts"] })]);
    assert.deepEqual(restore(board).tasks[0].writePaths, ["src/a b.ts"]);
  });

  test("dispatch jobs and normalized manual bindings preserve only bounded recovery evidence", () => {
    const common = { ...scope, dispatchId: "d1", parentAgentId: root.agentId, roleId: "backend", provider: "codex",
      taskId: "T1", attempt: 1 };
    const job = { ...common, phase: "outcome_unknown", operationId: "op", model: "model", targetWorkspaceId: "ws",
      branchName: "feature/work", preallocatedAgentId: "w1", workspaceIdempotencyKey: "workspace-key",
      agentIdempotencyKey: "agent-key", initialMessageId: "first", configDigest: "a".repeat(64), policyVersion: 1,
      deliveryOwner: "doorbell", errorCode: "TIMEOUT", phaseUpdatedAtMs: 1, recoveryCount: 2 };
    const manual = { ...common, taskId: "T2", dispatchId: "d2", workspaceId: "ws", agentId: "w2", presetId: "team",
      depth: 1, leadFlag: false };
    const handoff = { taskId: "T1", attempt: 1, blueprintRefs: ["spec"], decisions: ["keep"], acceptance: ["tests"] };
    const state = { dispatchJobs: [job], manualBindings: [manual], handoffs: [handoff] };
    assert.deepEqual(runtime.SwarmRuntimePrivateStateSchema.parse(state), state);
    for (const invalid of [
      { dispatchJobs: [job, job] }, { dispatchJobs: [{ ...job, env: {} }] },
      { manualBindings: [{ ...manual, ticket: "private" }] }, { manualBindings: [{ ...manual, depth: 2 }] },
      { handoffs: [handoff, handoff] }, { handoffs: [{ ...handoff, forbidden: ["apiKey=private"] }] },
    ]) assert.equal(runtime.SwarmRuntimePrivateStateSchema.safeParse(invalid).success, false);
  });

  test("doorbell rendering caps UTF-8 bytes, references a read on resync and suppresses private or oversized content", () => {
    const render = (events: SwarmEvent[]) => formatDoorbellWakeMessage({ events, afterSeq: 7 });
    assert.match(render([wake]), /T1 有消息等你查看/);
    assert.doesNotMatch(render([wake]), /peer_wake|queued|ready/);
    assert.doesNotMatch(render([{ ...wake, summary: "x".repeat(280) + " token=unsafe" }]), /xxx|unsafe/);
    for (const events of [Array(7).fill(wake), Array(3).fill({ ...wake, summary: "界".repeat(230) })]) {
      const message = render(events);
      assert.doesNotMatch(message, /界|ready/);
      assert.ok(swarmUtf8ByteLength(message) <= SWARM_DOORBELL_LIMITS.maxInlineBytes);
      assert.match(message, /team_swarm_board\(action:"events", afterSeq:7\)/);
    }
    assert.match(formatDoorbellWakeMessage({ events: [], afterSeq: 0, needsResync: true }), /action:"read"/);
  });

  test("each wake gives a task and next step without journal fields or diagnostic codes", () => {
    for (const [wakeReason, phrase] of [
      ["mention", "消息"], ["contract", "契约"], ["dependency", "就绪"], ["completion", "已完成"],
      ["blocker", "受阻"], ["stall", "没有进展"],
    ] as const) {
      const event = { ...wake, wakeReason, summary: "HOST_UNAVAILABLE" };
      const text = formatDoorbellWakeMessage({ events: [event], afterSeq: 1 });
      assert.ok(text.includes("T1") && text.includes(phrase) && text.includes("请"), text);
      assert.doesNotMatch(text, /HOST_UNAVAILABLE|peer_wake|queued/);
    }
    for (const summary of ["directed_request", "continue_work", "dispatch_ready", "unblock_task", "review", "stalled_lead", "orphan_task"]) {
      const event = { ...wake, wakeReason: "stall" as const, summary };
      const text = formatDoorbellWakeMessage({ events: [event], afterSeq: 1 });
      assert.match(text, /T1 .*请/);
      assert.ok(!text.includes(summary));
    }
  });

  test("mention previews shrink by byte budget and validate the whole source before shortening", () => {
    const taskId = "界".repeat(256);
    const event = { kind: "message_posted" as const, seq: 1, revision: 1, atMs: 1, messageId: "m1", taskId };
    const render = (body: string) => formatDoorbellWakeMessage({
      events: [event], afterSeq: 0, messages: [{ messageId: "m1", kind: "mention", body }],
    });
    const body = "这个接口怎么用？" + "示例".repeat(350);
    const text = render(body);
    assert.ok(text.includes(taskId) && text.includes("在问你「这个接口怎么用？"));
    assert.match(text, /action:"read"/);
    assert.ok(swarmUtf8ByteLength(text) <= SWARM_DOORBELL_LIMITS.maxInlineBytes);
    assert.doesNotMatch(render(body + " password=secret"), /接口|secret|message_posted/);
  });

  test("capacity counts running, reserved and pending wakes once and excludes Root", () => {
    const { reservations, members } = context(work);
    const [first, second] = reservations;
    const { deliveryOwner, ...old } = first;
    assert.deepEqual(SwarmReservationSchema.parse(old), old);
    const ticket = { ...second, targetWorkspaceId: "ws", ticketDigest: "a".repeat(64), autoDispatch: true };
    assert.deepEqual(SwarmReservationSchema.parse(ticket), ticket);
    const capacity = computeSwarmAuthoritativeCapacity({
      ...scope, currentGeneration: 1, nowMs: 10, localServerId: scope.serverId,
      capacityKnown: true, totalCap: 4, roleCaps: { backend: 4, frontend: 2 },
      agents: [{ ...members[1], status: "running" }, members[3]], reservations: [first, ticket],
      pendingWakeupAgentIds: ["w1", "w2", "w3", "w3", root.agentId],
    });
    assert.partialDeepStrictEqual(capacity, { totalRunning: 1, totalReserved: 1, totalPendingWakeup: 1, totalAvailableSlots: 1 });
  });
}
