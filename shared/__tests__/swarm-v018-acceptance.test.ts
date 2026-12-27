import { z } from "zod";
import * as contracts from "../contracts.ts";
import * as boardApi from "../swarm-board.ts";
import * as capacity from "../swarm-capacity.ts";
import * as claims from "../swarm-claims.ts";
import * as brief from "../swarm-brief.ts";
import * as events from "../swarm-events.ts";
import * as project from "../project-team.ts";
import * as planning from "../team-planning.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testV018Acceptance(kit: SwarmTestKit) {
  const { test, register, restore, success, spec, claim, scope, commander, empty } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;
  const root = {
    version: 1, serverId: scope.serverId, rootCommanderId: scope.rootCommanderId,
    runGeneration: scope.generation, configGeneration: "old", updatedAtMs: 12, reservations: [],
  };

  test("v0.17 snapshots round-trip without new keys or fabricated history, unsafe offline downgrades fail", () => {
    const { briefMode, ...board } = register();
    assert.equal(briefMode, "auto");
    const legacy = { ...root, board };
    assert.deepEqual(restore(legacy.board), legacy.board);
    assert.equal(Object.hasOwn(legacy.board.tasks[0], "claimScopes"), false);
    assert.deepEqual(events.readSwarmJournal({}), { seq: 0, evictedThroughSeq: 0, events: [] });
    const result = events.downgradeSwarmRootV018ToV017(legacy);
    assert.equal(result.ok, true);
    assert.deepEqual(result.snapshot, legacy);
    const pending = success(boardApi.setSwarmBrief(empty(), {
      actor: commander, operationId: "brief", expectedVersion: 0, nowMs: 3, brief: "test", briefApproval: "required",
    })).board;
    assert.deepEqual(events.downgradeSwarmRootV018ToV017({ ...root, board: pending }).issues, ["PENDING_BRIEF"]);
    const claimed = success(boardApi.claimSwarmTask(register([spec("T1", { claimScopes: ["lib"] })]), claim)).board;
    const withFile = success(boardApi.claimSwarmFiles(claimed, {
      ...claim, operationId: "file", expectedVersion: 2, attempt: 1, paths: ["lib/app.ts"],
    }, { workspaceId: "ws" })).board;
    const drafts = events.deriveSwarmEvents({ ...root, board: claimed }, { ...root, board: withFile }, { atMs: 4 });
    assert.deepEqual(drafts.map(item => item.kind), ["file_claimed"]);
    const journal = events.appendSwarmEvents(events.readSwarmJournal(null), drafts, { revision: withFile.revision, atMs: 4 });
    const blocked = events.downgradeSwarmRootV018ToV017({ ...root, board: withFile, journal });
    assert.ok(blocked.issues.includes("ACTIVE_FILE_CLAIMS"));
    const running = success(boardApi.updateSwarmTask(withFile, { ...kit.start, expectedVersion: 3 })).board;
    const finished = success(boardApi.updateSwarmTask(running, { ...kit.done, expectedVersion: 4 })).board;
    const projected = events.downgradeSwarmRootV018ToV017({ ...root, board: finished, journal });
    assert.equal(projected.ok, true);
    for (const key of ["claimScopes", "fileClaims", "journal", "claimedAtMs", "claimedPaths", "alreadyHeldPaths"]) {
      assert.equal(JSON.stringify(projected.snapshot).includes(key), false, key);
    }
    assert.equal(withFile.fileClaims?.length, 1);
  });

  test("the v0.18 public input and output schemas are inline and host-compatible", () => {
    for (const module of [contracts, boardApi, capacity, claims, brief, events, project, planning]) {
      for (const [name, schema] of Object.entries(module)) {
        if (!(schema instanceof z.ZodType)) continue;
        for (const io of ["input", "output"] as const) {
          const json = JSON.stringify(z.toJSONSchema(schema, { io }));
          assert.doesNotMatch(json, /\$ref|\$defs|\\[pP]\{/, name + " " + io);
        }
      }
    }
  });

  test("failure hints discard the entire private field before applying the public length budget", () => {
    const hint = "请使用 resolve、send_back 或 complete_run";
    const base = { ok: false, code: "FORBIDDEN_ROLE" };
    assert.deepEqual(contracts.SwarmFailureSchema.parse({ ...base, hint }), { ...base, hint });
    for (const unsafe of ["password=secret", "/Users/private", "C:\\project", "nonce", "sk-example", "x".repeat(300) + " token=private"]) {
      assert.equal(boardApi.sanitizeSwarmHint(unsafe), undefined);
      assert.equal(contracts.SwarmFailureSchema.safeParse({ ...base, hint: unsafe }).success, false);
    }
  });
}
