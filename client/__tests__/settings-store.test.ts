import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  type TeamSettingsValues,
} from "../../shared/settings.ts";
import {
  bindSettingsStore,
  getSettingsStoreSnapshot,
  patchTeamSettings,
  refreshTeamSettings,
} from "../settings-store.ts";
import { updateWorkspaceOverride } from "../team-state.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type UnknownResult = unknown;

function makeMockClient(
  rpcImpl: (contract: { readonly name: string }, input: UnknownResult) => Promise<UnknownResult>,
): PluginClientContext {
  return {
    rpc: rpcImpl as PluginClientContext["rpc"],
    openSettings: () => {},
  } as unknown as PluginClientContext;
}

let activeUnbind: (() => void) | null = null;

afterEach(() => {
  if (activeUnbind) {
    activeUnbind();
    activeUnbind = null;
  }
});

describe("client settings-store hardening", () => {
  it("marks invalid reads with null revision and refuses writes without overwriting user settings", async () => {
    const writeCalls: unknown[] = [];
    const client = makeMockClient(async (contract, input) => {
      if (contract.name === "settings.team.read") {
        return {
          status: "invalid",
          revision: "rev-corrupt",
          error: "Schema validation failed",
        };
      }
      if (contract.name === "settings.team.write") {
        writeCalls.push(input);
        return { status: "saved", revision: "rev-2", values: DEFAULT_TEAM_SETTINGS };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    });

    activeUnbind = bindSettingsStore(client);
    const snap = await refreshTeamSettings();

    assert.equal(snap.status, "invalid");
    assert.equal(snap.revision, null);
    assert.equal(snap.loaded, true);
    assert.deepEqual(snap.values, DEFAULT_TEAM_SETTINGS);

    const ok = await patchTeamSettings((current) => ({
      workspaceOverrides: updateWorkspaceOverride(current, "ws-1", {
        enabled: false,
      }).workspaceOverrides,
    }));

    assert.equal(ok, false);
    assert.equal(writeCalls.length, 0);
    assert.equal(getSettingsStoreSnapshot().status, "invalid");
    assert.equal(getSettingsStoreSnapshot().saving, false);
  });

  it("marks initial read failure as error and preserves ready snapshot on transient read failure", async () => {
    let shouldFail = true;
    const customValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: false,
    };

    const client = makeMockClient(async (contract) => {
      if (contract.name === "settings.team.read") {
        if (shouldFail) {
          throw new Error("Host disconnected");
        }
        return { status: "ready", revision: "rev-1", values: customValues };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    });

    activeUnbind = bindSettingsStore(client);
    await refreshTeamSettings();
    assert.equal(getSettingsStoreSnapshot().status, "error");
    assert.equal(getSettingsStoreSnapshot().revision, null);

    shouldFail = false;
    await refreshTeamSettings();
    assert.equal(getSettingsStoreSnapshot().status, "ready");
    assert.equal(getSettingsStoreSnapshot().revision, "rev-1");
    assert.equal(getSettingsStoreSnapshot().values.enabled, false);

    shouldFail = true;
    await refreshTeamSettings();
    assert.equal(getSettingsStoreSnapshot().status, "ready");
    assert.equal(getSettingsStoreSnapshot().revision, "rev-1");
    assert.equal(getSettingsStoreSnapshot().values.enabled, false);
  });

  it("discards out-of-order read responses so revision never regresses", async () => {
    const read1 = createDeferred<UnknownResult>();
    const read2 = createDeferred<UnknownResult>();
    let readCount = 0;

    const client = makeMockClient(async (contract) => {
      if (contract.name === "settings.team.read") {
        readCount += 1;
        if (readCount === 1) return read1.promise;
        if (readCount === 2) return read2.promise;
        return {
          status: "ready",
          revision: "rev-3",
          values: { ...DEFAULT_TEAM_SETTINGS, enabled: true },
        };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    });

    activeUnbind = bindSettingsStore(client);
    // bindSettingsStore already kicked off readCount === 1; trigger readCount === 2 now
    const secondRefresh = refreshTeamSettings();

    // Newer read resolves first with rev-2
    read2.resolve({
      status: "ready",
      revision: "rev-2",
      values: { ...DEFAULT_TEAM_SETTINGS, enabled: false },
    });
    await secondRefresh;
    assert.equal(getSettingsStoreSnapshot().revision, "rev-2");
    assert.equal(getSettingsStoreSnapshot().values.enabled, false);

    // Older read resolves later with stale rev-1 and must be discarded
    read1.resolve({
      status: "ready",
      revision: "rev-1",
      values: { ...DEFAULT_TEAM_SETTINGS, enabled: true },
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(getSettingsStoreSnapshot().revision, "rev-2");
    assert.equal(getSettingsStoreSnapshot().values.enabled, false);
  });

  it("serializes concurrent functional writes in FIFO order and replays updater on conflict", async () => {
    let serverRevision = "rev-1";
    let serverValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      workspaceOverrides: {},
    };
    const writeRevisions: string[] = [];
    let forceFirstConflict = true;

    const client = makeMockClient(async (contract, input) => {
      if (contract.name === "settings.team.read") {
        return {
          status: "ready",
          revision: serverRevision,
          values: serverValues,
        };
      }
      if (contract.name === "settings.team.write") {
        const req = input as { revision: string; values: TeamSettingsValues };
        writeRevisions.push(req.revision);

        if (forceFirstConflict) {
          forceFirstConflict = false;
          // Simulate concurrent remote edit on workspace-remote
          serverRevision = "rev-remote";
          serverValues = updateWorkspaceOverride(serverValues, "ws-remote", {
            enabled: false,
            presetId: "default-fullstack",
          });
          return { status: "conflict", error: "Revision mismatch" };
        }

        if (req.revision !== serverRevision) {
          return { status: "conflict", error: "Revision mismatch" };
        }

        const nextSeq = writeRevisions.length + 1;
        serverRevision = `rev-saved-${nextSeq}`;
        serverValues = req.values;
        return {
          status: "saved",
          revision: serverRevision,
          values: serverValues,
        };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    });

    activeUnbind = bindSettingsStore(client);
    await refreshTeamSettings();

    // Launch two concurrent patches for ws-a and ws-b
    const [okA, okB] = await Promise.all([
      patchTeamSettings((current) => ({
        workspaceOverrides: updateWorkspaceOverride(current, "ws-a", {
          ...current.workspaceOverrides["ws-a"],
          enabled: true,
        }).workspaceOverrides,
      })),
      patchTeamSettings((current) => ({
        workspaceOverrides: updateWorkspaceOverride(current, "ws-b", {
          ...current.workspaceOverrides["ws-b"],
          enabled: false,
        }).workspaceOverrides,
      })),
    ]);

    assert.equal(okA, true);
    assert.equal(okB, true);
    assert.equal(getSettingsStoreSnapshot().saving, false);

    // Remote override, ws-a, and ws-b must all be preserved!
    assert.deepEqual(getSettingsStoreSnapshot().values.workspaceOverrides, {
      "ws-remote": { enabled: false, presetId: "default-fullstack" },
      "ws-a": { enabled: true },
      "ws-b": { enabled: false },
    });
    // First attempt conflicted on rev-1, retried on rev-remote, then ws-b wrote on the saved revision
    assert.equal(writeRevisions[0], "rev-1");
    assert.equal(writeRevisions[1], "rev-remote");
    assert.equal(writeRevisions[2], "rev-saved-3");
  });

  it("deep-merges nested desktopQA patches, mirrors legacy enableFreefallMcp toggles, and replays safely on conflict", async () => {
    let serverRevision = "rev-1";
    let serverValues: TeamSettingsValues = applyDesktopQaPatch(
      DEFAULT_TEAM_SETTINGS,
      {
        enabled: true,
        strategy: "hybrid",
        settleMs: 500,
        reuseWorkflows: false,
      },
    );
    let forceConflictOnce = true;
    const writePayloads: TeamSettingsValues[] = [];

    const client = makeMockClient(async (contract, input) => {
      if (contract.name === "settings.team.read") {
        return {
          status: "ready",
          revision: serverRevision,
          values: serverValues,
        };
      }
      if (contract.name === "settings.team.write") {
        const req = input as { revision: string; values: TeamSettingsValues };
        writePayloads.push(req.values);

        if (forceConflictOnce) {
          forceConflictOnce = false;
          // Remote updates a sibling desktopQA field concurrently
          serverRevision = "rev-remote-2";
          serverValues = applyDesktopQaPatch(serverValues, {
            frameTimeoutMs: 4500,
            performanceReport: false,
          });
          return { status: "conflict", error: "Revision mismatch" };
        }

        if (req.revision !== serverRevision) {
          return { status: "conflict", error: "Revision mismatch" };
        }

        serverRevision = `rev-saved-${writePayloads.length}`;
        serverValues = req.values;
        return {
          status: "saved",
          revision: serverRevision,
          values: serverValues,
        };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    });

    activeUnbind = bindSettingsStore(client);
    await refreshTeamSettings();

    // 1. Partial nested desktopQA patch triggers conflict, refreshes remote sibling changes, and preserves both
    const strategyOk = await patchTeamSettings({
      desktopQA: { strategy: "fast" },
    });
    assert.equal(strategyOk, true);
    const afterStrategy = getSettingsStoreSnapshot().values;
    assert.equal(afterStrategy.desktopQA.enabled, true);
    assert.equal(afterStrategy.enableFreefallMcp, true);
    assert.equal(afterStrategy.desktopQA.strategy, "fast");
    assert.equal(afterStrategy.desktopQA.settleMs, 500);
    assert.equal(afterStrategy.desktopQA.reuseWorkflows, false);
    assert.equal(afterStrategy.desktopQA.frameTimeoutMs, 4500);
    assert.equal(afterStrategy.desktopQA.performanceReport, false);

    // 2. Legacy enableFreefallMcp=false patch without desktopQA cleanly turns off desktopQA.enabled while preserving siblings
    const legacyDisableOk = await patchTeamSettings({
      enableFreefallMcp: false,
    });
    assert.equal(legacyDisableOk, true);
    const afterDisable = getSettingsStoreSnapshot().values;
    assert.equal(afterDisable.enableFreefallMcp, false);
    assert.equal(afterDisable.desktopQA.enabled, false);
    assert.equal(afterDisable.desktopQA.strategy, "fast");
    assert.equal(afterDisable.desktopQA.settleMs, 500);
    assert.equal(afterDisable.desktopQA.frameTimeoutMs, 4500);

    // 3. Invalid nested desktopQA patch (frameTimeoutMs <= settleMs) fails without issuing an invalid RPC write
    const writesBeforeInvalid = writePayloads.length;
    const invalidOk = await patchTeamSettings({
      desktopQA: { settleMs: 1200, frameTimeoutMs: 1000 },
    });
    assert.equal(invalidOk, false);
    assert.equal(writePayloads.length, writesBeforeInvalid);
  });

  it("merges desktopQADeciderPolicy via applyDesktopQaPatch without injecting it on v0.13 patches", async () => {
    let serverRevision = "rev-v14-1";
    let serverValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      enableFreefallMcp: true,
      desktopQA: {
        ...DEFAULT_TEAM_SETTINGS.desktopQA,
        enabled: true,
      },
    };
    let forceConflictOnce = true;
    const writePayloads: TeamSettingsValues[] = [];

    const client = makeMockClient(async (contract, input) => {
      if (contract.name === "settings.team.read") {
        return {
          status: "ready",
          revision: serverRevision,
          values: serverValues,
        };
      }
      if (contract.name === "settings.team.write") {
        const req = input as { revision: string; values: TeamSettingsValues };
        writePayloads.push(req.values);

        if (forceConflictOnce) {
          forceConflictOnce = false;
          serverRevision = "rev-v14-2";
          serverValues = applyDesktopQaPatch(serverValues, {
            desktopQADeciderPolicy: {
              detectQuotaExhaustion: false,
            },
          });
          return { status: "conflict", error: "Revision mismatch" };
        }

        if (req.revision !== serverRevision) {
          return { status: "conflict", error: "Revision mismatch" };
        }

        serverRevision = `rev-v14-saved-${writePayloads.length}`;
        serverValues = req.values;
        return {
          status: "saved",
          revision: serverRevision,
          values: serverValues,
        };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    });

    activeUnbind = bindSettingsStore(client);
    await refreshTeamSettings();

    // 1. Unrelated v0.13 patch MUST NOT invent desktopQADeciderPolicy (disable conflict first for clean check)
    forceConflictOnce = false;
    const unrelatedOk = await patchTeamSettings({
      desktopQA: { strategy: "explore" },
    });
    assert.equal(unrelatedOk, true);
    assert.equal(
      "desktopQADeciderPolicy" in writePayloads[writePayloads.length - 1]!,
      false,
    );
    assert.equal(getSettingsStoreSnapshot().values.desktopQADeciderPolicy, undefined);

    // 2. Patching desktopQADeciderPolicy under conflict merges remote sibling policy changes cleanly
    forceConflictOnce = true;
    const policyOk = await patchTeamSettings({
      desktopQADeciderPolicy: {
        fallbackEnabled: true,
        fallbackProviders: ["openai:gpt-6-luna", "gemini:gemini-decision-2"],
        authorizedProviders: ["openai:gpt-6-luna"],
        maxRetries: 1,
      },
    });
    assert.equal(policyOk, true);
    const saved = getSettingsStoreSnapshot().values;
    assert.deepEqual(saved.desktopQADeciderPolicy, {
      fallbackEnabled: true,
      fallbackProviders: ["openai:gpt-6-luna", "gemini:gemini-decision-2"],
      authorizedProviders: ["openai:gpt-6-luna"],
      maxRetries: 1,
      detectQuotaExhaustion: false,
      reportActualBackend: true,
    });

    // 3. Subsequent unrelated patch preserves existing desktopQADeciderPolicy
    const keepOk = await patchTeamSettings({
      autoArchiveStaleSubagents: false,
    });
    assert.equal(keepOk, true);
    assert.deepEqual(
      getSettingsStoreSnapshot().values.desktopQADeciderPolicy,
      saved.desktopQADeciderPolicy,
    );
  });
});
