import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  teamSettings,
  type TeamPreset,
  type TeamSettingsValues,
} from "../../shared/settings.ts";
import {
  applySwarmModePatch,
  buildSwarmModeTogglePatch,
} from "../../shared/swarm-mode.ts";
import {
  applySwarmProviderMutation,
  reconcileLocalSettingsAfterQueueSettle,
} from "../settings-layout-model.ts";
import {
  appendNewTeamPresetIdempotently,
  applySavedPresetScope,
  areTeamPresetsEquivalent,
  bindSettingsStore,
  createSettingsSaveQueueDriver,
  drainSerializedSettingsSaveQueue,
  enqueueTeamSettingsWrite,
  getSettingsStoreReadyVersion,
  getSettingsStoreRpcReadSeq,
  getSettingsStoreSnapshot,
  isStaleConfirmedSettingsRevision,
  MAX_SETTINGS_WRITE_CONFLICT_RETRIES,
  patchTeamSettings,
  readFreshTeamSettings,
  refreshTeamSettings,
  runWithSettingsWriteConflictRetry,
  syncSettingsSnapshot,
  type SerializedSaveBatch,
  type SettingsSaveQueueRevisionGuard,
} from "../settings-store.ts";
import {
  applyPresetTextFieldPatches,
  updateWorkspaceOverride,
  type PresetTextFieldPatch,
} from "../team-state.ts";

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

  it("normalizes swarmMode on explicit patch, preserves it across unrelated patches, and never injects it on legacy settings", async () => {
    let serverRevision = "rev-v15-1";
    let serverValues: TeamSettingsValues = { ...DEFAULT_TEAM_SETTINGS };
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
        if (req.revision !== serverRevision) {
          return { status: "conflict", error: "Revision mismatch" };
        }
        serverRevision = `rev-v15-saved-${writePayloads.length}`;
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

    // 1. Unrelated patch must NOT inject swarmMode
    const unrelatedOk = await patchTeamSettings({
      autoApplyToNewTopLevelAgents: false,
    });
    assert.equal(unrelatedOk, true);
    assert.equal("swarmMode" in writePayloads[writePayloads.length - 1]!, false);
    assert.equal(getSettingsStoreSnapshot().values.swarmMode, undefined);

    // 2. Explicit swarmMode patch normalizes invalid/out-of-range fields safely
    const swarmOk = await patchTeamSettings({
      swarmMode: {
        enabled: true,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 999 as number,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: 1_700_000_000_000,
        expiresAt: 1_700_021_600_000,
      },
    });
    assert.equal(swarmOk, true);
    const savedSwarm = getSettingsStoreSnapshot().values.swarmMode;
    assert.ok(savedSwarm);
    assert.equal(savedSwarm.enabled, true);
    assert.equal(savedSwarm.multiplier, 4); // tolerant fallback for out-of-range wire value
    assert.equal(savedSwarm.durationHours, 6);

    // 3. Subsequent unrelated patch keeps existing swarmMode intact
    const keepSwarmOk = await patchTeamSettings({
      showComposerControl: false,
    });
    assert.equal(keepSwarmOk, true);
    assert.deepEqual(getSettingsStoreSnapshot().values.swarmMode, savedSwarm);
  });

  it("serializes patchTeamSettings and enqueueTeamSettingsWrite FIFO on the shared queue and retries up to 2 conflicts", async () => {
    assert.equal(MAX_SETTINGS_WRITE_CONFLICT_RETRIES, 2);

    let serverRevision = "rev-q-1";
    let serverValues: TeamSettingsValues = { ...DEFAULT_TEAM_SETTINGS };
    const events: string[] = [];
    const firstWriteGate = createDeferred<void>();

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
        events.push(`write-start:${req.revision}`);
        if (events.length === 1) {
          await firstWriteGate.promise;
        }
        if (req.revision !== serverRevision) {
          return { status: "conflict", error: "Revision mismatch" };
        }
        serverRevision = `rev-q-${events.length + 1}`;
        serverValues = req.values;
        events.push(`write-end:${serverRevision}`);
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

    // Queue a panel Swarm patch followed immediately by a settings-screen write task
    const panelPromise = patchTeamSettings({
      swarmMode: {
        enabled: true,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: 1_700_000_000_000,
        expiresAt: 1_700_021_600_000,
      },
    });
    const screenTaskPromise = enqueueTeamSettingsWrite(async () => {
      events.push(`screen-start:${getSettingsStoreSnapshot().revision}`);
      assert.equal(getSettingsStoreSnapshot().values.swarmMode?.enabled, true);
      return "screen-ok";
    });

    // Release first write and verify strict FIFO ordering
    firstWriteGate.resolve();
    const [panelOk, screenResult] = await Promise.all([
      panelPromise,
      screenTaskPromise,
    ]);
    assert.equal(panelOk, true);
    assert.equal(screenResult, "screen-ok");
    assert.deepEqual(events, [
      "write-start:rev-q-1",
      "write-end:rev-q-2",
      "screen-start:rev-q-2",
    ]);

    // Verify patchTeamSettings retries up to 2 conflicts (3 attempts total) and succeeds on attempt 3
    let remainingConflicts = 2;
    let writeAttempts = 0;
    const retryClient = makeMockClient(async (contract, input) => {
      if (contract.name === "settings.team.read") {
        return {
          status: "ready",
          revision: serverRevision,
          values: serverValues,
        };
      }
      if (contract.name === "settings.team.write") {
        writeAttempts += 1;
        const req = input as { revision: string; values: TeamSettingsValues };
        if (remainingConflicts > 0) {
          remainingConflicts -= 1;
          serverRevision = `rev-conflict-${writeAttempts}`;
          return { status: "conflict", error: "Revision mismatch" };
        }
        if (req.revision !== serverRevision) {
          return { status: "conflict", error: "Revision mismatch" };
        }
        serverRevision = `rev-saved-${writeAttempts}`;
        serverValues = req.values;
        return {
          status: "saved",
          revision: serverRevision,
          values: serverValues,
        };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    });

    activeUnbind();
    activeUnbind = bindSettingsStore(retryClient);
    await refreshTeamSettings();

    const retryOk = await patchTeamSettings({ showComposerControl: false });
    assert.equal(retryOk, true);
    assert.equal(writeAttempts, 3);
    assert.equal(getSettingsStoreSnapshot().values.showComposerControl, false);

    // Verify 3 consecutive conflicts exhaust the 2-retry limit (3 attempts total, returns false)
    remainingConflicts = 5;
    writeAttempts = 0;
    const exhaustedOk = await patchTeamSettings({ showComposerControl: true });
    assert.equal(exhaustedOk, false);
    assert.equal(writeAttempts, 3);
  });

  it("runWithSettingsWriteConflictRetry re-merges pending edits onto refreshed baseline without dropping queued saves", async () => {
    let hostRevision = "rev-1";
    let hostValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      autoApplyToNewTopLevelAgents: true,
      showComposerControl: true,
    };

    const resolvedFlags: boolean[] = [];
    let pendingBatch: {
      readonly updaters: readonly ((c: TeamSettingsValues) => TeamSettingsValues)[];
      readonly resolvers: readonly ((ok: boolean) => void)[];
    } | null = null;
    let saveCalls = 0;

    const outcome = await runWithSettingsWriteConflictRetry({
      initialBatch: {
        updaters: [
          (cur) => ({ ...cur, autoApplyToNewTopLevelAgents: false }),
        ],
        resolvers: [(ok) => resolvedFlags.push(ok)],
      },
      getLatestBaseline: () => ({
        values: hostValues,
        revision: hostRevision,
      }),
      takePendingBatch: () => {
        const next = pendingBatch;
        pendingBatch = null;
        return next;
      },
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          // Simulate concurrent panel Swarm write advancing hostRevision while another edit queues up
          hostRevision = "rev-2";
          hostValues = {
            ...hostValues,
            swarmMode: {
              enabled: true,
              providers: [],
              providerPolicy: "filter",
              concurrencyMode: "target",
              multiplier: 4,
              targetConcurrency: 32,
              durationHours: 2,
              activatedAt: 1_700_000_000_000,
              expiresAt: 1_700_007_200_000,
            },
          };
          pendingBatch = {
            updaters: [(cur) => ({ ...cur, showComposerControl: false })],
            resolvers: [(ok) => resolvedFlags.push(ok)],
          };
          return false;
        }
        assert.equal(revision, "rev-2");
        hostRevision = "rev-3";
        hostValues = values;
        return true;
      },
      reload: async () => {
        // Baseline already updated to rev-2
      },
    });

    assert.equal(outcome.ok, true);
    assert.equal(outcome.attempts, 2);
    assert.equal(outcome.resolvers.length, 2);
    for (const resolve of outcome.resolvers) resolve(true);
    assert.deepEqual(resolvedFlags, [true, true]);

    // Both settings-screen edits AND the concurrent remote Swarm change survived!
    assert.equal(hostValues.autoApplyToNewTopLevelAgents, false);
    assert.equal(hostValues.showComposerControl, false);
    assert.equal(hostValues.swarmMode?.enabled, true);
    assert.equal(hostValues.swarmMode?.targetConcurrency, 32);
  });

  it("drainSerializedSettingsSaveQueue drains edit B queued during final conflict retry with an independent retry quota (P1-2)", async () => {
    let hostRevision = "rev-1";
    let hostValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      autoApplyToNewTopLevelAgents: true,
      showComposerControl: true,
    };

    const batchAResult = createDeferred<boolean>();
    const batchBResult = createDeferred<boolean>();
    const thirdSaveStarted = createDeferred<void>();
    const releaseThirdSave = createDeferred<void>();

    let pendingBatch: SerializedSaveBatch | null = {
      updaters: [(cur) => ({ ...cur, autoApplyToNewTopLevelAgents: false })],
      resolvers: [(ok) => batchAResult.resolve(ok)],
    };

    let saveCalls = 0;
    let reloadCalls = 0;
    const settledLog: Array<{ ok: boolean; attempts: number }> = [];

    const drainPromise = drainSerializedSettingsSaveQueue({
      takePendingBatch: () => {
        const next = pendingBatch;
        pendingBatch = null;
        return next;
      },
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getLatestBaseline: () => ({
        values: hostValues,
        revision: hostRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        // Batch A exhausts all 3 attempts (1 initial + 2 retries) with conflicts
        if (saveCalls <= 2) {
          hostRevision = `rev-conflict-${saveCalls}`;
          return false;
        }
        if (saveCalls === 3) {
          thirdSaveStarted.resolve();
          await releaseThirdSave.promise;
          hostRevision = "rev-conflict-3";
          return false;
        }
        // Batch B gets its own independent retry quota: fails attempt 1, succeeds attempt 2!
        if (saveCalls === 4) {
          assert.equal(revision, "rev-reloaded-after-A");
          hostRevision = "rev-b-conflict-1";
          return false;
        }
        assert.equal(revision, "rev-b-reloaded-1");
        hostRevision = "rev-b-saved";
        hostValues = values;
        return true;
      },
      reload: async () => {
        reloadCalls += 1;
        if (saveCalls === 3) {
          hostRevision = "rev-reloaded-after-A";
        } else if (saveCalls === 4) {
          hostRevision = "rev-b-reloaded-1";
        }
      },
      onBatchSettled: (outcome) => {
        settledLog.push({ ok: outcome.ok, attempts: outcome.attempts });
        return true;
      },
    });

    // Wait until Batch A's 3rd (final) CAS save is in flight, then enqueue Edit B
    await thirdSaveStarted.promise;
    pendingBatch = {
      updaters: [(cur) => ({ ...cur, showComposerControl: false })],
      resolvers: [(ok) => batchBResult.resolve(ok)],
    };
    releaseThirdSave.resolve();

    const outcomes = await drainPromise;
    assert.equal(await batchAResult.promise, false);
    assert.equal(await batchBResult.promise, true);
    assert.equal(outcomes.length, 2);
    assert.deepEqual(settledLog, [
      { ok: false, attempts: 3 },
      { ok: true, attempts: 2 },
    ]);
    assert.equal(saveCalls, 5);
    assert.ok(reloadCalls >= 3);
    assert.equal(pendingBatch, null);
    // Batch A failed so autoApplyToNewTopLevelAgents stayed true; Batch B succeeded!
    assert.equal(hostValues.autoApplyToNewTopLevelAgents, true);
    assert.equal(hostValues.showComposerControl, false);
  });

  it("createSettingsSaveQueueDriver resumes pending edit B when host revision arrives before inFlight exits (P1-1)", async () => {
    let hostRevision = "rev-1";
    let hostValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      autoApplyToNewTopLevelAgents: true,
      showComposerControl: true,
    };

    const saveAStarted = createDeferred<void>();
    const releaseSaveA = createDeferred<void>();
    let saveCalls = 0;
    let sawRevisionDuringInFlight = false;
    let sawPendingClearedOnlyAfterB = false;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hostRevision,
      // Long fallback timer proves B settles immediately via the post-inFlight wakeup, not the timer.
      revisionWaitFallbackMs: 60_000,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hostValues, revision: hostRevision }),
      getStoreState: () => ({ ready: false, values: null, revision: null }),
      getLatestBaseline: () => ({ values: hostValues, revision: hostRevision }),
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          assert.equal(revision, "rev-1");
          saveAStarted.resolve();
          await releaseSaveA.promise;
          hostValues = values;
          return true;
        }
        assert.equal(revision, "rev-2");
        hostRevision = "rev-3";
        hostValues = values;
        return true;
      },
      reload: async () => {},
      onBatchSucceeded: () => {
        if (saveCalls === 1) {
          // Fires right after onBatchSettled enters awaitingRevisionFrom="rev-1",
          // while flush() is STILL inFlight (before finally releases inFlight = false).
          queueMicrotask(() => {
            assert.equal(driver.isInFlight(), true);
            assert.equal(driver.isAwaitingRevision(), true);
            assert.equal(driver.hasPending(), true);
            sawRevisionDuringInFlight = true;
            hostRevision = "rev-2";
            driver.onHostRevision("rev-2", hostValues);
            // Fallback timer and awaitingRevisionFrom are cleared, while B is still pending inside inFlight.
            assert.equal(driver.isInFlight(), true);
            assert.equal(driver.isAwaitingRevision(), false);
            assert.equal(driver.hasPending(), true);
          });
        }
      },
      onReconcileConfirmed: () => {
        if (saveCalls === 2) {
          sawPendingClearedOnlyAfterB = !driver.hasPending();
        }
      },
    });

    try {
      const pA = driver.enqueue((cur) => ({
        ...cur,
        autoApplyToNewTopLevelAgents: false,
      }));
      await saveAStarted.promise;

      const pB = driver.enqueue((cur) => ({
        ...cur,
        showComposerControl: false,
      }));
      releaseSaveA.resolve();

      const [okA, okB] = await Promise.all([pA, pB]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(okA, true);
      assert.equal(okB, true);
      assert.equal(sawRevisionDuringInFlight, true);
      assert.equal(sawPendingClearedOnlyAfterB, true);
      assert.equal(saveCalls, 2);
      assert.equal(driver.hasPending(), false);
      assert.equal(driver.isInFlight(), false);
      assert.equal(driver.isAwaitingRevision(), false);
      assert.equal(hostValues.autoApplyToNewTopLevelAgents, false);
      assert.equal(hostValues.showComposerControl, false);
    } finally {
      driver.dispose();
    }
  });

  it("reconciles localValues to host confirmed enabled=true when A fails and B succeeds with revision arriving during drain (P1-2)", async () => {
    let hostRevision = "rev-1";
    let hostValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      excludedDirectories: [],
    };
    let localValues: TeamSettingsValues = structuredClone(hostValues);
    const dirtyPatches: PresetTextFieldPatch[] = [];
    let autoSaving = false;
    let localSaveError: string | null = null;

    const thirdSaveAStarted = createDeferred<void>();
    const releaseThirdSaveA = createDeferred<void>();
    let saveCalls = 0;
    let revisionArrivedWhileInFlight = false;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hostRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hostValues, revision: hostRevision }),
      getStoreState: () => ({ ready: false, values: null, revision: null }),
      getLatestBaseline: () => ({ values: hostValues, revision: hostRevision }),
      prepare: (candidate) => candidate,
      save: async (values) => {
        saveCalls += 1;
        // Batch A (enabled=false) exhausts all 3 attempts with conflicts
        if (saveCalls <= 2) {
          hostRevision = `rev-a-conflict-${saveCalls}`;
          return false;
        }
        if (saveCalls === 3) {
          thirdSaveAStarted.resolve();
          await releaseThirdSaveA.promise;
          hostRevision = "rev-a-conflict-3";
          return false;
        }
        // Batch B (excludedDirectories=["~/Downloads"]) succeeds on top of confirmed enabled=true
        hostRevision = "rev-b-saved";
        hostValues = values;
        // Host delivers the new revision while flush() is still inFlight!
        revisionArrivedWhileInFlight = driver.isInFlight();
        driver.onHostRevision(hostRevision, hostValues);
        return true;
      },
      reload: async () => {
        if (saveCalls === 3) {
          hostRevision = "rev-reloaded-after-a";
        }
      },
      onFlushStart: () => {
        localSaveError = null;
      },
      onAutoSavingChange: (saving) => {
        autoSaving = saving;
      },
      onBatchSucceeded: () => {
        localSaveError = null;
      },
      onBatchFailed: () => {
        localSaveError = "conflict";
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: dirtyPatches,
          cloneValues: (v) => structuredClone(v),
          applyTextPatches: applyPresetTextFieldPatches,
        });
      },
    });

    try {
      // User clicks A: disable enabled (optimistic localValues.enabled = false)
      const updaterA = (cur: TeamSettingsValues): TeamSettingsValues => ({
        ...cur,
        enabled: false,
      });
      localValues = updaterA(localValues);
      const pA = driver.enqueue(updaterA);

      await thirdSaveAStarted.promise;

      // User clicks B while A's final retry is in flight: add ~/Downloads
      const updaterB = (cur: TeamSettingsValues): TeamSettingsValues => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Downloads"],
      });
      localValues = updaterB(localValues);
      assert.equal(localValues.enabled, false);
      const pB = driver.enqueue(updaterB);

      releaseThirdSaveA.resolve();

      const [okA, okB] = await Promise.all([pA, pB]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(okA, false);
      assert.equal(okB, true);
      assert.equal(revisionArrivedWhileInFlight, true);

      // Flush settled cleanly: status is Saved (no error, not saving) AND
      // localValues.enabled is reconciled back to confirmed host value `true`!
      assert.equal(autoSaving, false);
      assert.equal(localSaveError, null);
      assert.equal(hostValues.enabled, true);
      assert.equal(localValues.enabled, true);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);
      assert.equal(driver.getLastSyncedRevision(), "rev-b-saved");

      // Also verify reconcileLocalSettingsAfterQueueSettle preserves uncommitted text drafts
      const presetId = hostValues.presets[0]!.id;
      const withDraft = reconcileLocalSettingsAfterQueueSettle({
        confirmedValues: hostValues,
        pendingUpdaters: [],
        dirtyTextPatches: [{ presetId, field: "name", value: "" }],
        cloneValues: (v) => structuredClone(v),
        applyTextPatches: applyPresetTextFieldPatches,
      });
      assert.equal(withDraft.enabled, true);
      assert.equal(withDraft.presets[0]!.name, "");
    } finally {
      driver.dispose();
    }
  });

  it("dispose() immediately flushes pending edit B waiting on revision fallback timer when A wrote unchanged revision (round-4 P1-1)", async () => {
    let hostRevision = "rev-same";
    let hostValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      autoApplyToNewTopLevelAgents: true,
      showComposerControl: true,
    };

    const saveAStarted = createDeferred<void>();
    const releaseSaveA = createDeferred<void>();
    let saveCalls = 0;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hostRevision,
      // 60s timer proves B completes via dispose() immediate drain, never waiting on timer
      revisionWaitFallbackMs: 60_000,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hostValues, revision: hostRevision }),
      getStoreState: () => ({ ready: false, values: null, revision: null }),
      getLatestBaseline: () => ({ values: hostValues, revision: hostRevision }),
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          assert.equal(revision, "rev-same");
          saveAStarted.resolve();
          await releaseSaveA.promise;
          // Same-content write: host keeps revision unchanged ("rev-same")
          hostValues = values;
          return true;
        }
        assert.equal(saveCalls, 2);
        hostRevision = "rev-after-b";
        hostValues = values;
        return true;
      },
      reload: async () => {},
      onReconcileConfirmed: () => {},
    });

    // A writes unchanged content; while A is in flight, B is enqueued
    const pA = driver.enqueue((cur) => ({ ...cur }));
    await saveAStarted.promise;
    const pB = driver.enqueue((cur) => ({
      ...cur,
      showComposerControl: false,
    }));
    releaseSaveA.resolve();

    assert.equal(await pA, true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    // A finished with unchanged revision -> driver is now waiting on fallback timer for B
    assert.equal(driver.isInFlight(), false);
    assert.equal(driver.isAwaitingRevision(), true);
    assert.equal(driver.hasPending(), true);

    // User leaves settings screen -> dispose() clears timer and immediately flushes B!
    driver.dispose();
    assert.equal(driver.isAwaitingRevision(), false);

    assert.equal(await pB, true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(saveCalls, 2);
    assert.equal(driver.hasPending(), false);
    assert.equal(driver.isInFlight(), false);
    assert.equal(driver.isAwaitingRevision(), false);
    assert.equal(hostValues.showComposerControl, false);
  });

  it("prefers confirmed post-write store revision r2 over lagging hook r0 and ignores delayed intermediate r1 until r2 arrives (round-4 P1-2)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...r0Values,
      enabled: true,
      excludedDirectories: [],
    };

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    let storeRevision = "r0";
    let storeValues: TeamSettingsValues = structuredClone(r0Values);
    let localValues: TeamSettingsValues = structuredClone(r0Values);
    let autoSaving = false;
    let localSaveError: string | null = null;
    let reconcileCalls = 0;

    const thirdSaveAStarted = createDeferred<void>();
    const releaseThirdSaveA = createDeferred<void>();
    let saveCalls = 0;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => ({
        ready: true,
        values: storeValues,
        revision: storeRevision,
      }),
      getLatestBaseline: (lastSynced) => {
        if (storeRevision !== lastSynced && hookRevision === lastSynced) {
          return { values: structuredClone(storeValues), revision: storeRevision };
        }
        return { values: structuredClone(hookValues), revision: hookRevision };
      },
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        // Batch A (enabled=false) exhausts all 3 attempts with conflicts
        if (saveCalls <= 2) {
          return false;
        }
        if (saveCalls === 3) {
          thirdSaveAStarted.resolve();
          await releaseThirdSaveA.promise;
          return false;
        }
        // Batch B saves on top of reloaded store revision r1!
        assert.equal(revision, "r1");
        storeValues = structuredClone(values);
        return true;
      },
      reload: async () => {
        if (saveCalls === 3) {
          // A's post-failure reload advances store to r1 while React hook still lags at r0!
          storeRevision = "r1";
          storeValues = structuredClone(r1Values);
        }
      },
      afterSuccess: async () => {
        // B's afterSuccess refreshes store to r2 while React hook STILL lags at r0!
        storeRevision = "r2";
      },
      onFlushStart: () => {
        localSaveError = null;
      },
      onAutoSavingChange: (saving) => {
        autoSaving = saving;
      },
      onBatchSucceeded: () => {
        localSaveError = null;
      },
      onBatchFailed: () => {
        localSaveError = "conflict";
      },
      onReconcileConfirmed: (confirmedValues) => {
        reconcileCalls += 1;
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      // User clicks A (enabled=false)
      const updaterA = (cur: TeamSettingsValues): TeamSettingsValues => ({
        ...cur,
        enabled: false,
      });
      localValues = updaterA(localValues);
      const pA = driver.enqueue(updaterA);

      await thirdSaveAStarted.promise;

      // User clicks B (add ~/Downloads) during A's final retry
      const updaterB = (cur: TeamSettingsValues): TeamSettingsValues => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Downloads"],
      });
      localValues = updaterB(localValues);
      const pB = driver.enqueue(updaterB);

      releaseThirdSaveA.resolve();

      const [okA, okB] = await Promise.all([pA, pB]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(okA, false);
      assert.equal(okB, true);
      assert.equal(autoSaving, false);
      assert.equal(localSaveError, null);
      // Hook still lags at r0, but localValues MUST reflect confirmed store r2 (enabled=true + ~/Downloads), NEVER regress to r0!
      assert.equal(hookRevision, "r0");
      assert.equal(storeRevision, "r2");
      assert.equal(localValues.enabled, true);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // Delayed intermediate hook revision r1 arrives -> MUST NOT regress localValues back to r1!
      const callsBeforeR1 = reconcileCalls;
      hookRevision = "r1";
      hookValues = structuredClone(r1Values);
      driver.onHostRevision("r1", hookValues);
      assert.equal(reconcileCalls, callsBeforeR1);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // Hook catches up to r2 -> clears stale guard and aligns cleanly on r2!
      const r2Values: TeamSettingsValues = structuredClone(storeValues);
      hookRevision = "r2";
      hookValues = r2Values;
      driver.onHostRevision("r2", hookValues);
      assert.equal(reconcileCalls, callsBeforeR1 + 1);
      assert.equal(driver.getLastSyncedRevision(), "r2");
      assert.equal(localValues.enabled, true);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // Subsequent third-party r3 update syncs normally
      const r3Values: TeamSettingsValues = {
        ...r2Values,
        excludedDirectories: ["~/Downloads", "~/Temp"],
      };
      hookRevision = "r3";
      hookValues = r3Values;
      storeRevision = "r3";
      storeValues = structuredClone(r3Values);
      driver.onHostRevision("r3", hookValues);
      assert.equal(driver.getLastSyncedRevision(), "r3");
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Downloads",
        "~/Temp",
      ]);
    } finally {
      driver.dispose();
    }
  });

  it("gates real shared settings-store sync behind queueDriver stale revision guard across delayed r1 and multi-step r1/r2 (round-5 P1-2)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...r0Values,
      enabled: true,
      excludedDirectories: [],
    };

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    let localValues: TeamSettingsValues = structuredClone(r0Values);
    let reconcileCalls = 0;

    // Seed real shared settings-store with initial r0 via the exact settings-screen wiring
    syncSettingsSnapshot(r0Values, "r0");
    assert.equal(getSettingsStoreSnapshot().revision, "r0");

    const thirdSaveAStarted = createDeferred<void>();
    const releaseThirdSaveA = createDeferred<void>();
    let saveCalls = 0;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
        };
      },
      getLatestBaseline: (lastSynced) => {
        const snap = getSettingsStoreSnapshot();
        if (
          snap.status === "ready" &&
          snap.revision !== null &&
          snap.revision !== lastSynced &&
          hookRevision === lastSynced
        ) {
          return { values: structuredClone(snap.values), revision: snap.revision };
        }
        return { values: structuredClone(hookValues), revision: hookRevision };
      },
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        if (saveCalls <= 2) return false;
        if (saveCalls === 3) {
          thirdSaveAStarted.resolve();
          await releaseThirdSaveA.promise;
          return false;
        }
        if (saveCalls === 4) {
          assert.equal(revision, "r1");
          // Simulate afterSuccess refreshing real shared settings-store to r2
          syncSettingsSnapshot(values, "r2");
          return true;
        }
        assert.equal(revision, "r2");
        syncSettingsSnapshot(values, "r3");
        return true;
      },
      reload: async () => {
        if (saveCalls === 3) {
          // A's failure reload refreshes real shared settings-store to r1 while hook stays at r0
          syncSettingsSnapshot(r1Values, "r1");
        }
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        reconcileCalls += 1;
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      // Initial mount sync (same revision r0) calls onSyncHostSnapshot once safely
      driver.onHostRevision("r0", hookValues);
      assert.equal(getSettingsStoreSnapshot().revision, "r0");

      // A (enabled=false) fails all 3 attempts; B (add ~/Downloads) succeeds -> store becomes r2
      const pA = driver.enqueue((cur) => ({ ...cur, enabled: false }));
      await thirdSaveAStarted.promise;
      const pB = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Downloads"],
      }));
      releaseThirdSaveA.resolve();

      assert.deepEqual(await Promise.all([pA, pB]), [false, true]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/Downloads",
      ]);
      assert.equal(localValues.enabled, true);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // Delayed intermediate r1 arrives -> MUST NOT overwrite real shared settings-store OR localValues!
      const callsBeforeR1 = reconcileCalls;
      hookRevision = "r1";
      hookValues = structuredClone(r1Values);
      driver.onHostRevision("r1", hookValues);
      assert.equal(reconcileCalls, callsBeforeR1);
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/Downloads",
      ]);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // Second write C while hook STILL lags at r1 -> uses store(r2), advances store to r3!
      const r2Values = structuredClone(getSettingsStoreSnapshot().values);
      const pC = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Desktop"],
      }));
      assert.equal(await pC, true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Downloads",
        "~/Desktop",
      ]);

      // Delayed intermediate r2 arrives -> ALSO blocked from regressing real store(r3) or localValues!
      const callsBeforeR2 = reconcileCalls;
      hookRevision = "r2";
      hookValues = r2Values;
      driver.onHostRevision("r2", hookValues);
      assert.equal(reconcileCalls, callsBeforeR2);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Downloads",
        "~/Desktop",
      ]);

      // Hook catches up to r3 -> clears stale set and syncs both shared store and local UI!
      const r3Values = structuredClone(getSettingsStoreSnapshot().values);
      hookRevision = "r3";
      hookValues = r3Values;
      driver.onHostRevision("r3", hookValues);
      assert.equal(reconcileCalls, callsBeforeR2 + 1);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.equal(driver.getLastSyncedRevision(), "r3");

      // Subsequent external r4 syncs both real shared store and local UI cleanly
      const r4Values: TeamSettingsValues = {
        ...r3Values,
        excludedDirectories: ["~/Downloads", "~/Desktop", "~/Docs"],
      };
      hookRevision = "r4";
      hookValues = r4Values;
      driver.onHostRevision("r4", hookValues);
      assert.equal(getSettingsStoreSnapshot().revision, "r4");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/Downloads",
        "~/Desktop",
        "~/Docs",
      ]);
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Downloads",
        "~/Desktop",
        "~/Docs",
      ]);
    } finally {
      driver.dispose();
    }
  });

  it("blocks BOTH delayed r1 and r2 after same-pass B (r1->r2) + C (r2->r3) while hook lags at r0 (round-6 P1-1a)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...r0Values,
      excludedDirectories: ["~/Base"],
    };

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);
    let reconcileCalls = 0;

    // Shared store is already at r1 while hook lags at r0
    syncSettingsSnapshot(r1Values, "r1");

    const saveBStarted = createDeferred<void>();
    const releaseSaveB = createDeferred<void>();
    let saveCalls = 0;
    let r2ValuesSnapshot: TeamSettingsValues | null = null;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
        };
      },
      getLatestBaseline: (lastSynced) => {
        const snap = getSettingsStoreSnapshot();
        if (
          snap.status === "ready" &&
          snap.revision !== null &&
          snap.revision !== lastSynced &&
          hookRevision === lastSynced
        ) {
          return { values: structuredClone(snap.values), revision: snap.revision };
        }
        return { values: structuredClone(hookValues), revision: hookRevision };
      },
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          assert.equal(revision, "r1");
          saveBStarted.resolve();
          await releaseSaveB.promise;
          r2ValuesSnapshot = structuredClone(values);
          syncSettingsSnapshot(values, "r2");
          return true;
        }
        assert.equal(saveCalls, 2);
        assert.equal(revision, "r2");
        syncSettingsSnapshot(values, "r3");
        return true;
      },
      reload: async () => {},
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        reconcileCalls += 1;
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      // Enqueue B (r1->r2), then enqueue C (r2->r3) BEFORE B finishes so both run in the SAME drain pass!
      const pB = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Downloads"],
      }));
      await saveBStarted.promise;
      const pC = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Desktop"],
      }));
      releaseSaveB.resolve();

      assert.deepEqual(await Promise.all([pB, pC]), [true, true]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(saveCalls, 2);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Base",
        "~/Downloads",
        "~/Desktop",
      ]);

      // Delayed r1 MUST be blocked
      const callsAfterDrain = reconcileCalls;
      hookRevision = "r1";
      hookValues = structuredClone(r1Values);
      driver.onHostRevision("r1", hookValues);
      assert.equal(reconcileCalls, callsAfterDrain);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Base",
        "~/Downloads",
        "~/Desktop",
      ]);

      // Delayed r2 MUST ALSO be blocked
      assert.notEqual(r2ValuesSnapshot, null);
      hookRevision = "r2";
      hookValues = structuredClone(r2ValuesSnapshot!);
      driver.onHostRevision("r2", hookValues);
      assert.equal(reconcileCalls, callsAfterDrain);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Base",
        "~/Downloads",
        "~/Desktop",
      ]);

      // r3 catches up -> guard clears and syncs cleanly
      const r3Values = structuredClone(getSettingsStoreSnapshot().values);
      hookRevision = "r3";
      hookValues = r3Values;
      driver.onHostRevision("r3", hookValues);
      assert.equal(reconcileCalls, callsAfterDrain + 1);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.equal(driver.getLastSyncedRevision(), "r3");
    } finally {
      driver.dispose();
    }
  });

  it("preserves stale guard when follow-up C writes identical content (r2->r2) while hook stays at r0 (round-6 P1-1b)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...r0Values,
      excludedDirectories: [],
    };

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    let localValues: TeamSettingsValues = structuredClone(r0Values);
    let reconcileCalls = 0;

    syncSettingsSnapshot(r1Values, "r1");
    let saveCalls = 0;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
        };
      },
      getLatestBaseline: (lastSynced) => {
        const snap = getSettingsStoreSnapshot();
        if (
          snap.status === "ready" &&
          snap.revision !== null &&
          snap.revision !== lastSynced &&
          hookRevision === lastSynced
        ) {
          return { values: structuredClone(snap.values), revision: snap.revision };
        }
        return { values: structuredClone(hookValues), revision: hookRevision };
      },
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          assert.equal(revision, "r1");
          syncSettingsSnapshot(values, "r2");
          return true;
        }
        // Same-content write C: revision remains "r2"
        assert.equal(revision, "r2");
        syncSettingsSnapshot(values, "r2");
        return true;
      },
      reload: async () => {},
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        reconcileCalls += 1;
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      // Pass 1: B advances r1 -> r2
      const pB = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: ["~/Downloads"],
      }));
      assert.equal(await pB, true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      // Pass 2: C writes identical content (revision stays r2, hook still r0)
      const pC = driver.enqueue((cur) => ({ ...cur }));
      assert.equal(await pC, true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // Delayed r1 MUST STILL be blocked (same-content C did NOT clear guard!)
      const callsBeforeR1 = reconcileCalls;
      hookRevision = "r1";
      hookValues = structuredClone(r1Values);
      driver.onHostRevision("r1", hookValues);
      assert.equal(reconcileCalls, callsBeforeR1);
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // r2 arrives -> clears guard and syncs cleanly
      const r2Values = structuredClone(getSettingsStoreSnapshot().values);
      hookRevision = "r2";
      hookValues = r2Values;
      driver.onHostRevision("r2", hookValues);
      assert.equal(reconcileCalls, callsBeforeR1 + 1);
      assert.equal(driver.getLastSyncedRevision(), "r2");
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);
    } finally {
      driver.dispose();
    }
  });

  it("keeps blocking delayed r1 after an independent external RPC advances shared store from r2 to r3 (round-6 P1-2)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...r0Values,
      excludedDirectories: [],
    };

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    let localValues: TeamSettingsValues = structuredClone(r0Values);
    let reconcileCalls = 0;

    syncSettingsSnapshot(r1Values, "r1");

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
        };
      },
      getLatestBaseline: (lastSynced) => {
        const snap = getSettingsStoreSnapshot();
        if (
          snap.status === "ready" &&
          snap.revision !== null &&
          snap.revision !== lastSynced &&
          hookRevision === lastSynced
        ) {
          return { values: structuredClone(snap.values), revision: snap.revision };
        }
        return { values: structuredClone(hookValues), revision: hookRevision };
      },
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        assert.equal(revision, "r1");
        syncSettingsSnapshot(values, "r2");
        return true;
      },
      reload: async () => {},
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        reconcileCalls += 1;
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      // B confirms r2 while hook stays at r0
      const pB = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: ["~/Downloads"],
      }));
      assert.equal(await pB, true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      // Independent RPC (e.g., team panel Swarm toggle) advances real shared store to external r3!
      const r3Values: TeamSettingsValues = {
        ...getSettingsStoreSnapshot().values,
        excludedDirectories: ["~/Downloads", "~/External"],
      };
      syncSettingsSnapshot(r3Values, "r3");
      assert.equal(getSettingsStoreSnapshot().revision, "r3");

      // Delayed r1 arrives from hook -> MUST STILL be blocked even though store is now r3 (!== r2)!
      const callsBeforeR1 = reconcileCalls;
      hookRevision = "r1";
      hookValues = structuredClone(r1Values);
      driver.onHostRevision("r1", hookValues);
      assert.equal(reconcileCalls, callsBeforeR1);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/Downloads",
        "~/External",
      ]);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);

      // Hook catches up to r3 -> clears guard and aligns both shared store and local UI to r3!
      hookRevision = "r3";
      hookValues = structuredClone(r3Values);
      driver.onHostRevision("r3", hookValues);
      assert.equal(reconcileCalls, callsBeforeR1 + 1);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(localValues.excludedDirectories, [
        "~/Downloads",
        "~/External",
      ]);
      assert.equal(driver.getLastSyncedRevision(), "r3");
    } finally {
      driver.dispose();
    }
  });

  it("backfills shared settings-store to r1 when hook receives r1 during write but afterSuccess RPC read fails (round-6 P2)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: [],
    };
    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    let localValues: TeamSettingsValues = structuredClone(r0Values);

    syncSettingsSnapshot(r0Values, "r0");
    assert.equal(getSettingsStoreSnapshot().revision, "r0");

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(hookValues),
        revision: hookRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        assert.equal(revision, "r0");
        // Host delivers r1 to React hook while write is still inFlight
        hookRevision = "r1";
        hookValues = structuredClone(values);
        driver.onHostRevision("r1", hookValues);
        return true;
      },
      reload: async () => {},
      afterSuccess: async () => {
        // Simulate transient RPC refresh failure: shared settings-store stays stuck at r0!
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      const ok = await driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: ["~/Downloads"],
      }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      // Settlement adopted hook(r1) and backfilled shared settings-store from r0 -> r1!
      assert.equal(getSettingsStoreSnapshot().revision, "r1");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/Downloads",
      ]);
      assert.deepEqual(localValues.excludedDirectories, ["~/Downloads"]);
      assert.equal(driver.getLastSyncedRevision(), "r1");
    } finally {
      driver.dispose();
    }
  });

  it("never uses blocked stale hook r1 as CAS baseline when C waits in write queue and screen unmounts (round-7 P1-1)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...r0Values,
      excludedDirectories: ["~/Base"],
    };

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    syncSettingsSnapshot(r1Values, "r1");

    const saveRevisions: (string | null)[] = [];
    let cAttempts = 0;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
        };
      },
      // Mirrors settings-screen.tsx resolveConfirmedBaseline with guard
      getLatestBaseline: (
        lastSynced: string | null,
        guard?: SettingsSaveQueueRevisionGuard,
      ) => {
        const snap = getSettingsStoreSnapshot();
        const storeReadyAndFresh =
          snap.status === "ready" &&
          snap.revision !== null &&
          !guard?.stalePreWriteRevisions.has(snap.revision);
        if (storeReadyAndFresh) {
          const hookIsKnownStale =
            hookRevision !== null &&
            Boolean(guard?.stalePreWriteRevisions.has(hookRevision));
          const storeIsConfirmedAhead =
            guard?.confirmedStoreRevision != null &&
            snap.revision === guard.confirmedStoreRevision &&
            hookRevision !== guard.confirmedStoreRevision;
          const storeAdvancedWhileHookUnchanged =
            snap.revision !== lastSynced && hookRevision === lastSynced;
          if (
            hookIsKnownStale ||
            storeIsConfirmedAhead ||
            storeAdvancedWhileHookUnchanged
          ) {
            return {
              values: structuredClone(snap.values),
              revision: snap.revision,
            };
          }
        }
        return { values: structuredClone(hookValues), revision: hookRevision };
      },
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        saveRevisions.push(revision);
        if (saveRevisions.length === 1) {
          // Batch B: r1 -> r2
          assert.equal(revision, "r1");
          syncSettingsSnapshot(values, "r2");
          return true;
        }
        cAttempts += 1;
        if (cAttempts === 1) {
          // C attempt 1 MUST use r2 (NEVER stale hook r1); simulate CAS conflict against external r3
          assert.equal(revision, "r2");
          return false;
        }
        // C retry MUST use r3 (NEVER stale hook r1) and succeed -> r4
        assert.equal(revision, "r3");
        syncSettingsSnapshot(values, "r4");
        return true;
      },
      reload: async () => {
        // External write moved server to r3 while hook remains stuck at stale r1
        const r3Values: TeamSettingsValues = {
          ...getSettingsStoreSnapshot().values,
          excludedDirectories: [
            ...getSettingsStoreSnapshot().values.excludedDirectories,
            "~/External",
          ],
        };
        syncSettingsSnapshot(r3Values, "r3");
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: () => {},
    });

    try {
      // Step 1: B confirms r2 while hook lags at r0 -> guard holds stale={"r1"}, confirmed="r2"
      const okB = await driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Downloads"],
      }));
      assert.equal(okB, true);
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      // Step 2: Occupy shared write queue (e.g., concurrent panel write)
      const releaseExternalQueue = createDeferred<void>();
      const externalQueueEntered = createDeferred<void>();
      const externalQueuePromise = enqueueTeamSettingsWrite(async () => {
        externalQueueEntered.resolve();
        await releaseExternalQueue.promise;
      });
      await externalQueueEntered.promise;

      // Step 3: Enqueue C (waits in shared write queue with inFlight = true)
      const pC = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Desktop"],
      }));
      assert.equal(driver.isInFlight(), true);

      // Step 4: Delayed stale r1 arrives while inFlight === true (lastSynced stays "r0", hook becomes "r1")
      hookRevision = "r1";
      hookValues = structuredClone(r1Values);
      driver.onHostRevision("r1", hookValues);
      assert.equal(driver.getLastSyncedRevision(), "r0");

      // Step 5: User leaves settings screen (dispose) while C is still queued
      driver.dispose();

      // Step 6: Release shared write queue -> C must use r2, conflict-retry on r3, and succeed!
      releaseExternalQueue.resolve();
      await externalQueuePromise;
      const okC = await pC;

      assert.equal(okC, true);
      assert.deepEqual(saveRevisions, ["r1", "r2", "r3"]);
      assert.equal(getSettingsStoreSnapshot().revision, "r4");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/Base",
        "~/Downloads",
        "~/External",
        "~/Desktop",
      ]);
    } finally {
      driver.dispose();
    }
  });

  it("does not overwrite hook(r2) with stale store(r0) when post-write refreshTeamSettings RPC fails (round-7 P1-2)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/OldR0"],
    };
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/CurrentR1"],
    };

    // Bind real settings store with a client whose settings read RPC fails
    const mockClient = {
      rpc: async () => {
        throw new Error("transient RPC read failure");
      },
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);

    // Real shared store is stuck behind at r0 while hook is at r1
    syncSettingsSnapshot(r0Values, "r0");
    assert.equal(getSettingsStoreSnapshot().revision, "r0");

    let hookRevision = "r1";
    let hookValues: TeamSettingsValues = structuredClone(r1Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(hookValues),
        revision: hookRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        assert.equal(revision, "r1");
        // Host confirms r2 to React hook
        hookRevision = "r2";
        hookValues = structuredClone(values);
        driver.onHostRevision("r2", hookValues);
        return true;
      },
      reload: async () => {},
      // Exact settings-screen.tsx afterSuccess contract using real refreshTeamSettings()
      afterSuccess: async () => {
        const beforeVersion = getSettingsStoreReadyVersion();
        const snap = await refreshTeamSettings();
        return (
          snap.status === "ready" &&
          getSettingsStoreReadyVersion() !== beforeVersion
        );
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      const ok = await driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/NewR2"],
      }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      // Must adopt hook(r2) and backfill real shared store from r0 -> r2 (NEVER regress to r0!)
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/CurrentR1",
        "~/NewR2",
      ]);
      assert.deepEqual(localValues.excludedDirectories, [
        "~/CurrentR1",
        "~/NewR2",
      ]);
      assert.equal(driver.getLastSyncedRevision(), "r2");
    } finally {
      driver.dispose();
    }
  });

  it("allows RPC-confirmed content-hash reuse of r1 both directly and after conflict reload when another client reverts content (round-8 P1-1)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...r0Values,
      excludedDirectories: ["~/Base"],
    };

    // Host server state (content-hash revision model: reverting content reuses "r1")
    let hostServerValues: TeamSettingsValues = structuredClone(r1Values);
    let hostServerRevision = "r1";

    const mockClient = {
      rpc: async () => ({
        status: "ready",
        revision: hostServerRevision,
        values: structuredClone(hostServerValues),
      }),
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);

    // Seed store via live RPC read at r1
    const initialRead = await readFreshTeamSettings();
    assert.equal(initialRead.ok, true);
    assert.equal(getSettingsStoreSnapshot().source, "rpc");

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    const saveRevisions: (string | null)[] = [];

    const createDriver = () =>
      createSettingsSaveQueueDriver({
        initialRevision: hookRevision,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookValues, revision: hookRevision }),
        getStoreState: () => {
          const snap = getSettingsStoreSnapshot();
          return {
            ready: snap.status === "ready",
            values: snap.status === "ready" ? snap.values : null,
            revision: snap.status === "ready" ? snap.revision : null,
            source: snap.source,
          };
        },
        getLatestBaseline: (
          lastSynced: string | null,
          guard?: SettingsSaveQueueRevisionGuard,
        ) => {
          const snap = getSettingsStoreSnapshot();
          const storeReadyAndFresh =
            snap.status === "ready" &&
            snap.revision !== null &&
            (snap.source === "rpc" ||
              !guard?.stalePreWriteRevisions.has(snap.revision));
          if (storeReadyAndFresh) {
            const hookIsKnownStale =
              hookRevision !== null &&
              Boolean(guard?.stalePreWriteRevisions.has(hookRevision));
            const storeIsConfirmedAhead =
              guard?.confirmedStoreRevision != null &&
              snap.revision === guard.confirmedStoreRevision &&
              hookRevision !== guard.confirmedStoreRevision;
            const storeAdvancedWhileHookUnchanged =
              snap.revision !== lastSynced && hookRevision === lastSynced;
            if (
              hookIsKnownStale ||
              storeIsConfirmedAhead ||
              storeAdvancedWhileHookUnchanged
            ) {
              return {
                values: structuredClone(snap.values),
                revision: snap.revision,
              };
            }
          }
          return {
            values: structuredClone(hookValues),
            revision: hookRevision,
          };
        },
        prepare: (candidate) => candidate,
        save: async (values, revision) => {
          saveRevisions.push(revision);
          if (revision !== hostServerRevision) {
            return false;
          }
          hostServerValues = structuredClone(values);
          hostServerRevision =
            values.excludedDirectories.length === 1 &&
            values.excludedDirectories[0] === "~/Base"
              ? "r1"
              : `r${saveRevisions.length + 1}`;
          return true;
        },
        reload: async () => readFreshTeamSettings(),
        afterSuccess: async () => readFreshTeamSettings(),
        onSyncHostSnapshot: (values, revision) => {
          if (revision !== null) {
            syncSettingsSnapshot(values, revision);
          }
        },
        onReconcileConfirmed: () => {},
      });

    // Sub-case A: B moves r1 -> r2, external client reverts host back to r1 and
    // shared store reads r1 via live RPC (source="rpc"), then screen unmounts and C writes.
    const driverA = createDriver();
    try {
      const okB = await driverA.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Downloads"],
      }));
      assert.equal(okB, true);
      assert.equal(hostServerRevision, "r2");
      assert.equal(driverA.getRevisionGuard().stalePreWriteRevisions.has("r1"), true);

      // Another client reverts host back to r1 content, and RPC read refreshes shared store
      hostServerValues = structuredClone(r1Values);
      hostServerRevision = "r1";
      const revertedRead = await readFreshTeamSettings();
      assert.equal(revertedRead.ok, true);
      assert.equal(getSettingsStoreSnapshot().revision, "r1");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");

      // Unmount settings screen and enqueue C: must directly CAS against RPC-confirmed r1!
      driverA.dispose();
      const okC = await driverA.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Desktop"],
      }));
      assert.equal(okC, true);
      assert.equal(saveRevisions.at(-1), "r1");
      assert.deepEqual(hostServerValues.excludedDirectories, [
        "~/Base",
        "~/Desktop",
      ]);
    } finally {
      driverA.dispose();
    }

    // Sub-case B: B writes r1 -> r2 (store stays at r2), external client reverts host to r1
    // WITHOUT pre-updating store -> C hits CAS conflict on r2 -> reload() reads r1 via RPC
    // -> retry directly uses r1 and succeeds!
    hostServerValues = structuredClone(r1Values);
    hostServerRevision = "r1";
    await readFreshTeamSettings();
    saveRevisions.length = 0;

    const driverB = createDriver();
    try {
      const okB = await driverB.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/Downloads"],
      }));
      assert.equal(okB, true);
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      // External client reverts host to r1 silently (shared store still has r2)
      hostServerValues = structuredClone(r1Values);
      hostServerRevision = "r1";

      driverB.dispose();
      const okC = await driverB.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/AfterConflict"],
      }));
      assert.equal(okC, true);
      assert.deepEqual(saveRevisions, ["r1", "r2", "r1"]);
      assert.deepEqual(hostServerValues.excludedDirectories, [
        "~/Base",
        "~/AfterConflict",
      ]);
    } finally {
      driverB.dispose();
    }
  });

  it("ignores concurrent syncSettingsSnapshot(r0) while in-flight readFreshTeamSettings fails and adopts hook(r2) (round-8 P1-2)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/StaleR0"],
    };
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/CurrentR1"],
    };

    const readStarted = createDeferred<void>();
    const failRead = createDeferred<never>();
    // Ignore initial bindSettingsStore fire-and-forget read, gate the post-write read
    let rpcCallCount = 0;
    const mockClient = {
      rpc: async () => {
        rpcCallCount += 1;
        if (rpcCallCount === 1) {
          return {
            status: "ready",
            revision: "r0",
            values: structuredClone(r0Values),
          };
        }
        readStarted.resolve();
        return failRead.promise;
      },
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(getSettingsStoreSnapshot().revision, "r0");
    const initialRpcSeq = getSettingsStoreSnapshot().rpcConfirmedSeq;

    let hookRevision = "r1";
    let hookValues: TeamSettingsValues = structuredClone(r1Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);
    let afterSuccessOutcome: { readonly ok: boolean } | null = null;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
          source: snap.source,
          rpcConfirmedSeq: snap.rpcConfirmedSeq,
          rpcIssuedSeq: getSettingsStoreRpcReadSeq(),
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(hookValues),
        revision: hookRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        assert.equal(revision, "r1");
        hookRevision = "r2";
        hookValues = structuredClone(values);
        driver.onHostRevision("r2", hookValues);
        return true;
      },
      reload: async () => readFreshTeamSettings(),
      afterSuccess: async () => {
        const res = await readFreshTeamSettings();
        afterSuccessOutcome = res;
        return res;
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      const savePromise = driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/SavedR2"],
      }));

      // Wait until post-write readFreshTeamSettings() RPC is in flight
      await readStarted.promise;

      // Another entry concurrently pushes stale r0 via syncSettingsSnapshot!
      // Same-revision sync preserves prior RPC evidence without bumping rpcConfirmedSeq,
      // and must NOT fool afterSuccess or the post-write watermark.
      syncSettingsSnapshot(r0Values, "r0");
      assert.equal(getSettingsStoreSnapshot().revision, "r0");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");
      assert.equal(getSettingsStoreSnapshot().rpcConfirmedSeq, initialRpcSeq);

      // Now the in-flight RPC read fails
      failRead.reject(new Error("RPC timeout after concurrent sync"));

      const ok = await savePromise;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      assert.deepEqual(afterSuccessOutcome, { ok: false });
      // Must NOT trust stale r0; must adopt hook(r2) and backfill real shared store to r2!
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/CurrentR1",
        "~/SavedR2",
      ]);
      assert.deepEqual(localValues.excludedDirectories, [
        "~/CurrentR1",
        "~/SavedR2",
      ]);
      assert.equal(driver.getLastSyncedRevision(), "r2");
    } finally {
      driver.dispose();
    }
  });

  it("keeps RPC-confirmed same-revision r1 snapshot as authoritative and never regresses to delayed hook(r2) (round-9 P1-1)", async () => {
    const r0Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: [],
    };
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/RevertedR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/DelayedHookR2"],
    };

    const mockClient = {
      rpc: async () => ({
        status: "ready",
        revision: "r1",
        values: structuredClone(r1Values),
      }),
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);

    // Host has reverted to r1; live RPC read confirms r1
    const preRead = await readFreshTeamSettings();
    assert.equal(preRead.ok, true);
    assert.equal(getSettingsStoreSnapshot().revision, "r1");

    let hookRevision = "r0";
    let hookValues: TeamSettingsValues = structuredClone(r0Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);
    const syncedSnapshots: Array<{ revision: string | null; dirs: string[] }> = [];

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
          source: snap.source,
          rpcConfirmedSeq: snap.rpcConfirmedSeq,
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(getSettingsStoreSnapshot().values),
        revision: getSettingsStoreSnapshot().revision,
      }),
      prepare: (candidate) => candidate,
      save: async (_values, revision) => {
        assert.equal(revision, "r1");
        // Delayed hook notification for stale r2 arrives while C's same-content
        // write against r1 is in flight!
        hookRevision = "r2";
        hookValues = structuredClone(r2Values);
        driver.onHostRevision("r2", hookValues);
        return true;
      },
      reload: async () => readFreshTeamSettings(),
      afterSuccess: async () => readFreshTeamSettings(),
      onSyncHostSnapshot: (values, revision) => {
        syncedSnapshots.push({
          revision,
          dirs: [...values.excludedDirectories],
        });
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      // C writes back the exact same r1 content -> post-write RPC confirms r1
      const ok = await driver.enqueue(() => structuredClone(r1Values));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      // Shared store and local UI must both stay at authoritative RPC r1
      assert.equal(getSettingsStoreSnapshot().revision, "r1");
      assert.deepEqual(getSettingsStoreSnapshot().values.excludedDirectories, [
        "~/RevertedR1",
      ]);
      assert.deepEqual(localValues.excludedDirectories, ["~/RevertedR1"]);
      // Delayed hook(r2) must NEVER have been written back to shared store
      assert.equal(
        syncedSnapshots.some((s) => s.revision === "r2"),
        false,
      );
      assert.equal(driver.getRevisionGuard().confirmedStoreRevision, "r1");
    } finally {
      driver.dispose();
    }
  });

  it("preserves newer RPC-confirmed external r3 when an earlier post-write RPC is superseded and never overwrites store with older hook(r2) (round-9 P1-2)", async () => {
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/BaseR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/SavedR2"],
    };
    const r3Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/ExternalR3"],
    };

    // --- Sub-case A: seq=1 hangs, seq=2 resolves r3 first, then seq=1 resolves r2 ---
    {
      const seq1Gate = createDeferred<{
        status: "ready";
        revision: string;
        values: TeamSettingsValues;
      }>();
      const seq2Gate = createDeferred<{
        status: "ready";
        revision: string;
        values: TeamSettingsValues;
      }>();
      let rpcCall = 0;

      const mockClient = {
        rpc: async () => {
          rpcCall += 1;
          if (rpcCall === 1) {
            return {
              status: "ready",
              revision: "r1",
              values: structuredClone(r1Values),
            };
          }
          if (rpcCall === 2) {
            return seq1Gate.promise;
          }
          return seq2Gate.promise;
        },
      } as unknown as PluginClientContext;
      bindSettingsStore(mockClient);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      let hookRevision = "r1";
      let hookValues: TeamSettingsValues = structuredClone(r1Values);
      let localValues: TeamSettingsValues = structuredClone(r1Values);
      let seq1Result: Awaited<ReturnType<typeof readFreshTeamSettings>> | null =
        null;
      const syncedRevisions: Array<string | null> = [];

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hookRevision,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookValues, revision: hookRevision }),
        getStoreState: () => {
          const snap = getSettingsStoreSnapshot();
          return {
            ready: snap.status === "ready",
            values: snap.status === "ready" ? snap.values : null,
            revision: snap.status === "ready" ? snap.revision : null,
            source: snap.source,
            rpcConfirmedSeq: snap.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hookValues),
          revision: hookRevision,
        }),
        prepare: (candidate) => candidate,
        save: async (values, revision) => {
          assert.equal(revision, "r1");
          hookRevision = "r2";
          hookValues = structuredClone(values);
          driver.onHostRevision("r2", hookValues);
          return true;
        },
        reload: async () => readFreshTeamSettings(),
        afterSuccess: async () => {
          const res = await readFreshTeamSettings();
          seq1Result = res;
          return res;
        },
        onSyncHostSnapshot: (values, revision) => {
          syncedRevisions.push(revision);
          if (revision !== null) {
            syncSettingsSnapshot(values, revision);
          }
        },
        onReconcileConfirmed: (confirmedValues) => {
          localValues = reconcileLocalSettingsAfterQueueSettle({
            confirmedValues,
            pendingUpdaters: driver.getPendingUpdaters(),
            dirtyTextPatches: [],
            cloneValues: (v) => structuredClone(v),
          });
        },
      });

      try {
        const savePromise = driver.enqueue(() => structuredClone(r2Values));
        // Wait until seq=1 RPC read has been dispatched
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        assert.equal(rpcCall, 2);

        // Another RPC read (seq=2) starts and returns external r3 BEFORE seq=1 finishes
        const seq2Promise = readFreshTeamSettings();
        seq2Gate.resolve({
          status: "ready",
          revision: "r3",
          values: structuredClone(r3Values),
        });
        const seq2Res = await seq2Promise;
        assert.equal(seq2Res.ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r3");

        // Now seq=1 returns stale r2 -> must return r3, NOT { ok: false }!
        seq1Gate.resolve({
          status: "ready",
          revision: "r2",
          values: structuredClone(r2Values),
        });
        const ok = await savePromise;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        assert.equal(ok, true);
        const resolvedSeq1 = seq1Result as Awaited<
          ReturnType<typeof readFreshTeamSettings>
        > | null;
        assert.equal(resolvedSeq1?.ok, true);
        if (resolvedSeq1?.ok) {
          assert.equal(resolvedSeq1.revision, "r3");
          assert.deepEqual(resolvedSeq1.values, r3Values);
          assert.equal(
            resolvedSeq1.rpcConfirmedSeq,
            getSettingsStoreSnapshot().rpcConfirmedSeq,
          );
        }
        assert.equal(getSettingsStoreSnapshot().revision, "r3");
        assert.deepEqual(
          getSettingsStoreSnapshot().values.excludedDirectories,
          ["~/ExternalR3"],
        );
        assert.deepEqual(localValues.excludedDirectories, ["~/ExternalR3"]);
        assert.equal(syncedRevisions.includes("r2"), false);
      } finally {
        driver.dispose();
      }
    }

    // --- Sub-case B & C: seq=1 throws after seq=2 already resolved r3, AND seq=1 finishes while seq=2 is still in flight ---
    {
      const callGates = [
        createDeferred<{
          status: "ready";
          revision: string;
          values: TeamSettingsValues;
        }>(),
        createDeferred<{
          status: "ready";
          revision: string;
          values: TeamSettingsValues;
        }>(),
        createDeferred<{
          status: "ready";
          revision: string;
          values: TeamSettingsValues;
        }>(),
        createDeferred<{
          status: "ready";
          revision: string;
          values: TeamSettingsValues;
        }>(),
      ];
      let callIdx = 0;

      const mockClient = {
        rpc: async () => {
          const idx = callIdx;
          callIdx += 1;
          if (idx === 0) {
            return {
              status: "ready",
              revision: "r1",
              values: structuredClone(r1Values),
            };
          }
          return callGates[idx - 1]!.promise;
        },
      } as unknown as PluginClientContext;
      bindSettingsStore(mockClient);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      // Sub-case B: seq=1 rejects after seq=2 already resolved r3
      const p1 = readFreshTeamSettings();
      const p2 = readFreshTeamSettings();
      callGates[1]!.resolve({
        status: "ready",
        revision: "r3",
        values: structuredClone(r3Values),
      });
      await p2;
      callGates[0]!.reject(new Error("late seq=1 network error"));
      const res1 = await p1;
      assert.equal(res1.ok, true);
      if (res1.ok) {
        assert.equal(res1.revision, "r3");
        assert.deepEqual(res1.values, r3Values);
        assert.equal(
          res1.rpcConfirmedSeq,
          getSettingsStoreSnapshot().rpcConfirmedSeq,
        );
      }

      // Sub-case C: seq=3 finishes/throws while seq=4 is STILL in flight, then seq=4 resolves r3
      const p3 = readFreshTeamSettings();
      const p4 = readFreshTeamSettings();
      callGates[2]!.reject(new Error("seq=3 failed while seq=4 in flight"));
      // p3 should wait for in-flight p4 rather than immediately failing
      callGates[3]!.resolve({
        status: "ready",
        revision: "r3",
        values: structuredClone(r3Values),
      });
      const [res3, res4] = await Promise.all([p3, p4]);
      assert.equal(res4.ok, true);
      assert.equal(res3.ok, true);
      if (res4.ok && res3.ok) {
        assert.equal(res4.revision, "r3");
        assert.deepEqual(res4.values, r3Values);
        assert.equal(res3.revision, "r3");
        assert.deepEqual(res3.values, r3Values);
        assert.equal(res3.rpcConfirmedSeq, res4.rpcConfirmedSeq);
      }
    }

    // --- Sub-case D: Driver finally depth-of-defense against newer RPC in store ---
    {
      let hostRev = "r1";
      let hostVals = structuredClone(r1Values);
      let localVals = structuredClone(r1Values);
      const syncedRevs: Array<string | null> = [];
      let rpcCall = 0;

      const mockClient = {
        rpc: async () => {
          rpcCall += 1;
          if (rpcCall === 1) {
            return {
              status: "ready",
              revision: "r1",
              values: structuredClone(r1Values),
            };
          }
          return {
            status: "ready",
            revision: "r3",
            values: structuredClone(r3Values),
          };
        },
      } as unknown as PluginClientContext;
      bindSettingsStore(mockClient);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hostRev,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hostVals, revision: hostRev }),
        getStoreState: () => {
          const snap = getSettingsStoreSnapshot();
          return {
            ready: snap.status === "ready",
            values: snap.status === "ready" ? snap.values : null,
            revision: snap.status === "ready" ? snap.revision : null,
            source: snap.source,
            rpcConfirmedSeq: snap.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hostVals),
          revision: hostRev,
        }),
        prepare: (candidate) => candidate,
        save: async (values) => {
          hostRev = "r2";
          hostVals = structuredClone(values);
          driver.onHostRevision("r2", hostVals);
          return true;
        },
        reload: async () => {},
        // Simulate a concurrent live RPC moving store to r3 while afterSuccess itself returns { ok: false }
        afterSuccess: async () => {
          await readFreshTeamSettings();
          return { ok: false } as const;
        },
        onSyncHostSnapshot: (values, revision) => {
          syncedRevs.push(revision);
          if (revision !== null) {
            syncSettingsSnapshot(values, revision);
          }
        },
        onReconcileConfirmed: (confirmedValues) => {
          localVals = structuredClone(confirmedValues);
        },
      });

      try {
        const ok = await driver.enqueue(() => structuredClone(r2Values));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        assert.equal(ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r3");
        assert.deepEqual(localVals.excludedDirectories, ["~/ExternalR3"]);
        assert.equal(syncedRevs.includes("r2"), false);
      } finally {
        driver.dispose();
      }
    }
  });

  it("does not mistake pre-retry reload(r2) or mid-write baseline pre-read for a newer post-write RPC snapshot when post-write RPC fails (round-10 P1-1)", async () => {
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/BaseR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/ConflictR2"],
    };

    // --- Sub-case A: CAS conflict on r1 -> reload() reads r2 -> retry based on r2 writes r3 (hook=r3) -> post-write RPC fails ---
    {
      let rpcCall = 0;
      const mockClient = {
        rpc: async () => {
          rpcCall += 1;
          if (rpcCall === 1) {
            return {
              status: "ready",
              revision: "r1",
              values: structuredClone(r1Values),
            };
          }
          if (rpcCall === 2) {
            // reload() before retry 2 reads r2 and increments rpcConfirmedSeq
            return {
              status: "ready",
              revision: "r2",
              values: structuredClone(r2Values),
            };
          }
          // post-write readFreshTeamSettings() fails
          throw new Error("post-write RPC failed after retry success");
        },
      } as unknown as PluginClientContext;
      bindSettingsStore(mockClient);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "r1");

      let hookRevision = "r1";
      let hookValues: TeamSettingsValues = structuredClone(r1Values);
      let localValues: TeamSettingsValues = structuredClone(r1Values);
      let saveAttempt = 0;

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hookRevision,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookValues, revision: hookRevision }),
        getStoreState: () => {
          const snap = getSettingsStoreSnapshot();
          return {
            ready: snap.status === "ready",
            values: snap.status === "ready" ? snap.values : null,
            revision: snap.status === "ready" ? snap.revision : null,
            source: snap.source,
            rpcConfirmedSeq: snap.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hookValues),
          revision: hookRevision,
        }),
        prepare: (candidate) => candidate,
        save: async (values, revision) => {
          saveAttempt += 1;
          if (saveAttempt === 1) {
            assert.equal(revision, "r1");
            return false; // CAS conflict
          }
          assert.equal(revision, "r2");
          hookRevision = "r3";
          hookValues = structuredClone(values);
          driver.onHostRevision("r3", hookValues);
          return true;
        },
        reload: async () => readFreshTeamSettings(),
        afterSuccess: async () => readFreshTeamSettings(),
        onSyncHostSnapshot: (values, revision) => {
          if (revision !== null) {
            syncSettingsSnapshot(values, revision);
          }
        },
        onReconcileConfirmed: (confirmedValues) => {
          localValues = reconcileLocalSettingsAfterQueueSettle({
            confirmedValues,
            pendingUpdaters: driver.getPendingUpdaters(),
            dirtyTextPatches: [],
            cloneValues: (v) => structuredClone(v),
          });
        },
      });

      try {
        const ok = await driver.enqueue((cur) => ({
          ...cur,
          excludedDirectories: [...cur.excludedDirectories, "~/AddedOnR3"],
        }));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        assert.equal(ok, true);
        assert.equal(saveAttempt, 2);
        // Must adopt hook(r3) and update shared store + local UI to r3, NOT regress to reload(r2)
        assert.equal(getSettingsStoreSnapshot().revision, "r3");
        assert.deepEqual(
          getSettingsStoreSnapshot().values.excludedDirectories,
          ["~/ConflictR2", "~/AddedOnR3"],
        );
        assert.deepEqual(localValues.excludedDirectories, [
          "~/ConflictR2",
          "~/AddedOnR3",
        ]);
        assert.equal(driver.getLastSyncedRevision(), "r3");
      } finally {
        driver.dispose();
      }
    }

    // --- Sub-case B: mid-write concurrent RPC pre-reads stale baseline r2 during save -> save writes r3 (hook=r3) -> post-write RPC fails ---
    {
      let rpcCall = 0;
      const mockClient = {
        rpc: async () => {
          rpcCall += 1;
          if (rpcCall === 1 || rpcCall === 2) {
            // Initial read + mid-write concurrent pre-read of baseline r2
            return {
              status: "ready",
              revision: "r2",
              values: structuredClone(r2Values),
            };
          }
          throw new Error("post-write RPC failed after mid-write baseline read");
        },
      } as unknown as PluginClientContext;
      bindSettingsStore(mockClient);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      let hookRevision = "r2";
      let hookValues: TeamSettingsValues = structuredClone(r2Values);
      let localValues: TeamSettingsValues = structuredClone(r2Values);

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hookRevision,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookValues, revision: hookRevision }),
        getStoreState: () => {
          const snap = getSettingsStoreSnapshot();
          return {
            ready: snap.status === "ready",
            values: snap.status === "ready" ? snap.values : null,
            revision: snap.status === "ready" ? snap.revision : null,
            source: snap.source,
            rpcConfirmedSeq: snap.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hookValues),
          revision: hookRevision,
        }),
        prepare: (candidate) => candidate,
        save: async (values, revision) => {
          assert.equal(revision, "r2");
          // Mid-write concurrent RPC pre-reads stale baseline r2 (bumping rpcConfirmedSeq)
          await readFreshTeamSettings();
          hookRevision = "r3";
          hookValues = structuredClone(values);
          driver.onHostRevision("r3", hookValues);
          return true;
        },
        reload: async () => readFreshTeamSettings(),
        afterSuccess: async () => readFreshTeamSettings(),
        onSyncHostSnapshot: (values, revision) => {
          if (revision !== null) {
            syncSettingsSnapshot(values, revision);
          }
        },
        onReconcileConfirmed: (confirmedValues) => {
          localValues = reconcileLocalSettingsAfterQueueSettle({
            confirmedValues,
            pendingUpdaters: driver.getPendingUpdaters(),
            dirtyTextPatches: [],
            cloneValues: (v) => structuredClone(v),
          });
        },
      });

      try {
        const ok = await driver.enqueue((cur) => ({
          ...cur,
          excludedDirectories: [...cur.excludedDirectories, "~/MidWriteR3"],
        }));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        assert.equal(ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r3");
        assert.deepEqual(
          getSettingsStoreSnapshot().values.excludedDirectories,
          ["~/ConflictR2", "~/MidWriteR3"],
        );
        assert.deepEqual(localValues.excludedDirectories, [
          "~/ConflictR2",
          "~/MidWriteR3",
        ]);
      } finally {
        driver.dispose();
      }
    }
  });

  it("checks newer RPC snapshot watermark before post-queue reconciliation so external r3 never regresses to post-write r2 (round-10 P1-2)", async () => {
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/BaseR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/SavedR2"],
    };
    const r3Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/ExternalR3"],
    };

    // --- Sub-case A: post-write RPC confirms r2 (seq=N), then before finally settles both independent RPC (seq=N+1) and hook converge to r3 ---
    {
      let rpcCall = 0;
      const mockClient = {
        rpc: async () => {
          rpcCall += 1;
          if (rpcCall === 1) {
            return {
              status: "ready",
              revision: "r1",
              values: structuredClone(r1Values),
            };
          }
          if (rpcCall === 2) {
            return {
              status: "ready",
              revision: "r2",
              values: structuredClone(r2Values),
            };
          }
          return {
            status: "ready",
            revision: "r3",
            values: structuredClone(r3Values),
          };
        },
      } as unknown as PluginClientContext;
      bindSettingsStore(mockClient);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      let hookRevision = "r1";
      let hookValues: TeamSettingsValues = structuredClone(r1Values);
      let localValues: TeamSettingsValues = structuredClone(r1Values);
      const syncedRevs: Array<string | null> = [];

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hookRevision,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookValues, revision: hookRevision }),
        getStoreState: () => {
          const snap = getSettingsStoreSnapshot();
          return {
            ready: snap.status === "ready",
            values: snap.status === "ready" ? snap.values : null,
            revision: snap.status === "ready" ? snap.revision : null,
            source: snap.source,
            rpcConfirmedSeq: snap.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hookValues),
          revision: hookRevision,
        }),
        prepare: (candidate) => candidate,
        save: async (_values, revision) => {
          assert.equal(revision, "r1");
          return true;
        },
        reload: async () => readFreshTeamSettings(),
        afterSuccess: async () => {
          // Post-write RPC confirms r2 (seq=N)
          const postWriteRes = await readFreshTeamSettings();
          assert.equal(postWriteRes.ok, true);
          if (postWriteRes.ok) {
            assert.equal(postWriteRes.revision, "r2");
          }
          // Before finally settles, an independent RPC confirms external r3 (seq=N+1)
          // AND host hook also updates to r3!
          const extRes = await readFreshTeamSettings();
          assert.equal(extRes.ok, true);
          hookRevision = "r3";
          hookValues = structuredClone(r3Values);
          driver.onHostRevision("r3", hookValues);
          // Return the earlier post-write snapshot r2
          return postWriteRes;
        },
        onSyncHostSnapshot: (values, revision) => {
          syncedRevs.push(revision);
          if (revision !== null) {
            syncSettingsSnapshot(values, revision);
          }
        },
        onReconcileConfirmed: (confirmedValues) => {
          localValues = reconcileLocalSettingsAfterQueueSettle({
            confirmedValues,
            pendingUpdaters: driver.getPendingUpdaters(),
            dirtyTextPatches: [],
            cloneValues: (v) => structuredClone(v),
          });
        },
      });

      try {
        const ok = await driver.enqueue(() => structuredClone(r2Values));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        assert.equal(ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r3");
        assert.deepEqual(localValues.excludedDirectories, ["~/ExternalR3"]);
        assert.equal(driver.getLastSyncedRevision(), "r3");
        assert.equal(driver.getRevisionGuard().confirmedStoreRevision, null);
        assert.equal(syncedRevs.includes("r2"), false);
      } finally {
        driver.dispose();
      }
    }

    // --- Sub-case B: independent RPC confirms external r3 (seq=N+1), while hook still lags at r2 ---
    {
      let rpcCall = 0;
      const mockClient = {
        rpc: async () => {
          rpcCall += 1;
          if (rpcCall === 1) {
            return {
              status: "ready",
              revision: "r1",
              values: structuredClone(r1Values),
            };
          }
          if (rpcCall === 2) {
            return {
              status: "ready",
              revision: "r2",
              values: structuredClone(r2Values),
            };
          }
          return {
            status: "ready",
            revision: "r3",
            values: structuredClone(r3Values),
          };
        },
      } as unknown as PluginClientContext;
      bindSettingsStore(mockClient);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      let hookRevision = "r1";
      let hookValues: TeamSettingsValues = structuredClone(r1Values);
      let localValues: TeamSettingsValues = structuredClone(r1Values);
      const syncedRevs: Array<string | null> = [];

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hookRevision,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookValues, revision: hookRevision }),
        getStoreState: () => {
          const snap = getSettingsStoreSnapshot();
          return {
            ready: snap.status === "ready",
            values: snap.status === "ready" ? snap.values : null,
            revision: snap.status === "ready" ? snap.revision : null,
            source: snap.source,
            rpcConfirmedSeq: snap.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hookValues),
          revision: hookRevision,
        }),
        prepare: (candidate) => candidate,
        save: async (values, revision) => {
          assert.equal(revision, "r1");
          hookRevision = "r2";
          hookValues = structuredClone(values);
          driver.onHostRevision("r2", hookValues);
          return true;
        },
        reload: async () => readFreshTeamSettings(),
        afterSuccess: async () => {
          const postWriteRes = await readFreshTeamSettings();
          // Independent RPC reads external r3 while hook stays at r2
          await readFreshTeamSettings();
          return postWriteRes;
        },
        onSyncHostSnapshot: (values, revision) => {
          syncedRevs.push(revision);
          if (revision !== null) {
            syncSettingsSnapshot(values, revision);
          }
        },
        onReconcileConfirmed: (confirmedValues) => {
          localValues = reconcileLocalSettingsAfterQueueSettle({
            confirmedValues,
            pendingUpdaters: driver.getPendingUpdaters(),
            dirtyTextPatches: [],
            cloneValues: (v) => structuredClone(v),
          });
        },
      });

      try {
        const ok = await driver.enqueue(() => structuredClone(r2Values));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        assert.equal(ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r3");
        assert.deepEqual(localValues.excludedDirectories, ["~/ExternalR3"]);
        // Must mark only lagging hook "r2", never unarrived "r3", and keep confirmedStoreRevision = "r3"
        assert.equal(driver.getLastSyncedRevision(), "r2");
        assert.equal(driver.getRevisionGuard().confirmedStoreRevision, "r3");
        assert.equal(syncedRevs.includes("r2"), false);
      } finally {
        driver.dispose();
      }
    }
  });

  it("linearizes post-write watermark by rpcIssuedSeq so a pre-write RPC resolving after CAS write is never mistaken for post-write confirmation (round-11 P1-1)", async () => {
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/BaseR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/PreWriteStaleR2"],
    };

    const preWriteReadGate = createDeferred<{
      status: "ready";
      revision: string;
      values: TeamSettingsValues;
    }>();

    let rpcCall = 0;
    const mockClient = {
      rpc: async () => {
        rpcCall += 1;
        if (rpcCall === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (rpcCall === 2) {
          // Independent RPC issued BEFORE save(), suspended until after save() returns
          return preWriteReadGate.promise;
        }
        // Post-write readFreshTeamSettings() fails
        throw new Error("post-write RPC failed");
      },
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(getSettingsStoreSnapshot().revision, "r1");

    // Issue independent RPC BEFORE CAS write (increments rpcReadSeq to 2 while rpcConfirmedSeq is still 1)
    const preWriteRpcPromise = readFreshTeamSettings();
    const issuedBeforeSave = getSettingsStoreRpcReadSeq();
    assert.equal(
      issuedBeforeSave > (getSettingsStoreSnapshot().rpcConfirmedSeq ?? 0),
      true,
    );

    let hookRevision = "r1";
    let hookValues: TeamSettingsValues = structuredClone(r1Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
          source: snap.source,
          rpcConfirmedSeq: snap.rpcConfirmedSeq,
          rpcIssuedSeq: getSettingsStoreRpcReadSeq(),
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(hookValues),
        revision: hookRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (values, revision) => {
        assert.equal(revision, "r1");
        hookRevision = "r3";
        hookValues = structuredClone(values);
        driver.onHostRevision("r3", hookValues);
        return true;
      },
      reload: async () => readFreshTeamSettings(),
      afterSuccess: async () => {
        // Now the pre-write RPC (seq=2) resolves AFTER save() returned, writing stale r2 into store
        preWriteReadGate.resolve({
          status: "ready",
          revision: "r2",
          values: structuredClone(r2Values),
        });
        await preWriteRpcPromise;
        assert.equal(getSettingsStoreSnapshot().revision, "r2");
        assert.equal(
          getSettingsStoreSnapshot().rpcConfirmedSeq,
          issuedBeforeSave,
        );
        // Post-write RPC (seq=3) fails
        return readFreshTeamSettings();
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      const ok = await driver.enqueue((cur) => ({
        ...cur,
        excludedDirectories: [...cur.excludedDirectories, "~/WrittenR3"],
      }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      // Pre-write RPC (r2, seq=2 <= rpcIssuedSeqAfterWrite=2) MUST NOT win over hook(r3)
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.deepEqual(
        getSettingsStoreSnapshot().values.excludedDirectories,
        ["~/BaseR1", "~/WrittenR3"],
      );
      assert.deepEqual(localValues.excludedDirectories, [
        "~/BaseR1",
        "~/WrittenR3",
      ]);
      assert.equal(driver.getLastSyncedRevision(), "r3");
    } finally {
      driver.dispose();
    }
  });

  it("does not mark an unadopted newer hook revision (r3) as lastSyncedRevision during settlement so later RPC+hook convergence is not skipped (round-11 P1-2)", async () => {
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/BaseR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/SavedR2"],
    };
    const r3Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/ExternalR3"],
    };

    let rpcCall = 0;
    const mockClient = {
      rpc: async () => {
        rpcCall += 1;
        if (rpcCall === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (rpcCall === 2) {
          return {
            status: "ready",
            revision: "r2",
            values: structuredClone(r2Values),
          };
        }
        return {
          status: "ready",
          revision: "r3",
          values: structuredClone(r3Values),
        };
      },
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    let hookRevision = "r1";
    let hookValues: TeamSettingsValues = structuredClone(r1Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
          source: snap.source,
          rpcConfirmedSeq: snap.rpcConfirmedSeq,
          rpcIssuedSeq: getSettingsStoreRpcReadSeq(),
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(hookValues),
        revision: hookRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (_values, revision) => {
        assert.equal(revision, "r1");
        return true;
      },
      reload: async () => readFreshTeamSettings(),
      afterSuccess: async () => {
        // Post-write RPC confirms r2
        const postWriteRes = await readFreshTeamSettings();
        assert.equal(postWriteRes.ok, true);
        // Before finally settles, external r3 arrives ONLY at hook (store is still r2)
        hookRevision = "r3";
        hookValues = structuredClone(r3Values);
        driver.onHostRevision("r3", hookValues);
        return postWriteRes;
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      const ok = await driver.enqueue(() => structuredClone(r2Values));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      // Settlement adopted post-write r2, NOT unadopted hook(r3)
      assert.deepEqual(localValues.excludedDirectories, ["~/SavedR2"]);
      // CRITICAL: lastSyncedRevision MUST NOT be marked as "r3"!
      assert.equal(driver.getLastSyncedRevision(), "r1");
      assert.equal(driver.getRevisionGuard().confirmedStoreRevision, "r2");

      // Now shared store reads external r3 via RPC, and duplicate hook(r3) / convergence effect triggers onHostRevision
      const extRes = await readFreshTeamSettings();
      assert.equal(extRes.ok, true);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");

      driver.onHostRevision("r3", hookValues);

      // Must NOT be skipped; local UI and revision guard must converge to r3!
      assert.deepEqual(localValues.excludedDirectories, ["~/ExternalR3"]);
      assert.equal(driver.getLastSyncedRevision(), "r3");
      assert.equal(driver.getRevisionGuard().confirmedStoreRevision, null);
    } finally {
      driver.dispose();
    }
  });

  it("reconciles onHostRevision when revision matches lastSyncedRevision but host RPC reverted to that content-hash revision while locked on confirmedStoreRevision (round-12 P1-1)", async () => {
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/BaseR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/SavedR2"],
    };

    let rpcCall = 0;
    const mockClient = {
      rpc: async () => {
        rpcCall += 1;
        if (rpcCall === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (rpcCall === 2) {
          return {
            status: "ready",
            revision: "r2",
            values: structuredClone(r2Values),
          };
        }
        // Host reverted to original content, reusing content-hash revision r1
        return {
          status: "ready",
          revision: "r1",
          values: structuredClone(r1Values),
        };
      },
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    let hookRevision = "r1";
    let hookValues: TeamSettingsValues = structuredClone(r1Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
          source: snap.source,
          rpcConfirmedSeq: snap.rpcConfirmedSeq,
          rpcIssuedSeq: getSettingsStoreRpcReadSeq(),
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(hookValues),
        revision: hookRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (_values, revision) => {
        assert.equal(revision, "r1");
        return true;
      },
      reload: async () => readFreshTeamSettings(),
      afterSuccess: async () => readFreshTeamSettings(),
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      // Save writes r2; post-write RPC confirms r2 while hook stays lagging on r1
      const ok = await driver.enqueue(() => structuredClone(r2Values));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      assert.deepEqual(localValues.excludedDirectories, ["~/SavedR2"]);
      assert.equal(driver.getLastSyncedRevision(), "r1");
      assert.equal(driver.getRevisionGuard().confirmedStoreRevision, "r2");
      assert.equal(driver.getRevisionGuard().stalePreWriteRevisions.has("r1"), true);

      // Negative check: while store is still at r2, stale hook r1 must remain blocked
      driver.onHostRevision("r1", r1Values);
      assert.deepEqual(localValues.excludedDirectories, ["~/SavedR2"]);
      assert.equal(driver.getRevisionGuard().confirmedStoreRevision, "r2");
      assert.equal(driver.getRevisionGuard().stalePreWriteRevisions.has("r1"), true);

      // Positive check: host reverts content reusing r1 and store confirms r1 via RPC
      const revertRead = await readFreshTeamSettings();
      assert.equal(revertRead.ok, true);
      assert.equal(getSettingsStoreSnapshot().revision, "r1");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");

      // Subscriber notifies onHostRevision("r1", r1Values) -> must converge instead of returning early
      driver.onHostRevision("r1", r1Values);
      assert.deepEqual(localValues.excludedDirectories, ["~/BaseR1"]);
      assert.equal(driver.getLastSyncedRevision(), "r1");
      assert.equal(driver.getRevisionGuard().confirmedStoreRevision, null);
      assert.equal(driver.getRevisionGuard().stalePreWriteRevisions.has("r1"), false);
      // P2-3: superseded r2 is retained in stalePreWriteRevisions so late r2 cannot roll back
      assert.equal(driver.getRevisionGuard().stalePreWriteRevisions.has("r2"), true);
    } finally {
      driver.dispose();
    }
  });

  it("preserves source='rpc' and rpcConfirmedSeq when syncSettingsSnapshot syncs the same revision as the current RPC snapshot (round-12 P1-2)", async () => {
    const r1Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/BaseR1"],
    };
    const r2Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/SavedR2"],
    };
    const r3Values: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      excludedDirectories: ["~/ExternalR3"],
    };

    let rpcCall = 0;
    const mockClient = {
      rpc: async () => {
        rpcCall += 1;
        if (rpcCall === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (rpcCall === 2) {
          return {
            status: "ready",
            revision: "r2",
            values: structuredClone(r2Values),
          };
        }
        return {
          status: "ready",
          revision: "r3",
          values: structuredClone(r3Values),
        };
      },
    } as unknown as PluginClientContext;
    bindSettingsStore(mockClient);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    let hookRevision = "r1";
    let hookValues: TeamSettingsValues = structuredClone(r1Values);
    let localValues: TeamSettingsValues = structuredClone(r1Values);
    let r3RpcSeq = -1;

    const driver = createSettingsSaveQueueDriver({
      initialRevision: hookRevision,
      runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
      getHostState: () => ({ values: hookValues, revision: hookRevision }),
      getStoreState: () => {
        const snap = getSettingsStoreSnapshot();
        return {
          ready: snap.status === "ready",
          values: snap.status === "ready" ? snap.values : null,
          revision: snap.status === "ready" ? snap.revision : null,
          source: snap.source,
          rpcConfirmedSeq: snap.rpcConfirmedSeq,
          rpcIssuedSeq: getSettingsStoreRpcReadSeq(),
        };
      },
      getLatestBaseline: () => ({
        values: structuredClone(hookValues),
        revision: hookRevision,
      }),
      prepare: (candidate) => candidate,
      save: async (_values, revision) => {
        assert.equal(revision, "r1");
        return true;
      },
      reload: async () => readFreshTeamSettings(),
      afterSuccess: async () => {
        // Post-write RPC confirms r2
        const postWriteRes = await readFreshTeamSettings();
        assert.equal(postWriteRes.ok, true);
        // Before finally settles, independent RPC confirms external r3
        const extRes = await readFreshTeamSettings();
        assert.equal(extRes.ok, true);
        const snapBeforeHookSync = getSettingsStoreSnapshot();
        assert.equal(snapBeforeHookSync.revision, "r3");
        assert.equal(snapBeforeHookSync.source, "rpc");
        r3RpcSeq = snapBeforeHookSync.rpcConfirmedSeq ?? -1;
        assert.ok(r3RpcSeq > 0);
        // A second settings entry immediately calls syncSettingsSnapshot with the same r3
        syncSettingsSnapshot(r3Values, "r3");
        // Must NOT downgrade source to "hook" or alter rpcConfirmedSeq
        assert.equal(getSettingsStoreSnapshot().source, "rpc");
        assert.equal(getSettingsStoreSnapshot().rpcConfirmedSeq, r3RpcSeq);
        return postWriteRes;
      },
      onSyncHostSnapshot: (values, revision) => {
        if (revision !== null) {
          syncSettingsSnapshot(values, revision);
        }
      },
      onReconcileConfirmed: (confirmedValues) => {
        localValues = reconcileLocalSettingsAfterQueueSettle({
          confirmedValues,
          pendingUpdaters: driver.getPendingUpdaters(),
          dirtyTextPatches: [],
          cloneValues: (v) => structuredClone(v),
        });
      },
    });

    try {
      const ok = await driver.enqueue(() => structuredClone(r2Values));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      assert.equal(ok, true);
      // First entry's finally still sees source='rpc' with newer rpcConfirmedSeq and adopts r3!
      assert.deepEqual(localValues.excludedDirectories, ["~/ExternalR3"]);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");
      assert.equal(getSettingsStoreSnapshot().rpcConfirmedSeq, r3RpcSeq);

      // Once hook converges to r3, driver clears confirmedStoreRevision cleanly
      hookRevision = "r3";
      hookValues = structuredClone(r3Values);
      driver.onHostRevision("r3", hookValues);
      assert.equal(driver.getLastSyncedRevision(), "r3");
      assert.equal(driver.getRevisionGuard().confirmedStoreRevision, null);

      // P2-3: Delayed sync of superseded r2 is rejected by staleConfirmedRevisions
      syncSettingsSnapshot(r2Values, "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");

      // Syncing a DIFFERENT unseen revision still marks source="hook" without bumping rpcConfirmedSeq
      const r4Values: TeamSettingsValues = {
        ...DEFAULT_TEAM_SETTINGS,
        excludedDirectories: ["~/ExternalR4"],
      };
      syncSettingsSnapshot(r4Values, "r4");
      assert.equal(getSettingsStoreSnapshot().revision, "r4");
      assert.equal(getSettingsStoreSnapshot().source, "hook");
      assert.equal(getSettingsStoreSnapshot().rpcConfirmedSeq, r3RpcSeq);

      // Syncing r3 again from a "hook" snapshot does NOT fabricate source="rpc"
      syncSettingsSnapshot(r3Values, "r3");
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.equal(getSettingsStoreSnapshot().source, "hook");
      assert.equal(getSettingsStoreSnapshot().rpcConfirmedSeq, r3RpcSeq);
    } finally {
      driver.dispose();
    }
  });

  it("[P1-3] patchTeamSettings CAS retry with applySwarmProviderMutation keeps sole provider and only widens on clear_all", async () => {
    const t0 = 1_700_000_000_000;
    const makeValues = (providers: string[]): TeamSettingsValues => ({
      ...DEFAULT_TEAM_SETTINGS,
      swarmMode: buildSwarmModeTogglePatch(undefined, true, {
        providers,
        providerPolicy: "override",
        nowMs: t0,
      }),
    });

    // Scenario 1: Local starts at ["codex"], concurrent window already saved ["codex", "claude"] on server.
    // Deselecting "codex" conflicts on r1, refreshes r2 (["codex", "claude"]), and writes ["claude"].
    let serverRev = "r2";
    let serverValues = makeValues(["codex", "claude"]);
    let readCount = 0;
    const writtenProviderHistory: string[][] = [];

    const mockClient1 = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          if (input.revision !== serverRev) {
            return { status: "conflict" };
          }
          serverRev = "r3";
          serverValues = structuredClone(input.values);
          writtenProviderHistory.push([
            ...(input.values.swarmMode?.providers ?? []),
          ]);
          return {
            status: "saved",
            revision: serverRev,
            values: structuredClone(serverValues),
          };
        }
        readCount += 1;
        // Initial bind read sees stale r1=["codex"]; conflict refresh sees r2=["codex", "claude"]
        if (readCount === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: makeValues(["codex"]),
          };
        }
        return {
          status: "ready",
          revision: serverRev,
          values: structuredClone(serverValues),
        };
      },
    } as unknown as PluginClientContext;

    const unbind1 = bindSettingsStore(mockClient1);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(
        getSettingsStoreSnapshot().values.swarmMode?.providers,
        ["codex"],
      );

      const ok = await patchTeamSettings((current) => ({
        swarmMode: applySwarmModePatch(
          current.swarmMode,
          {
            providers: applySwarmProviderMutation(
              current.swarmMode?.providers,
              { kind: "set_provider", provider: "codex", selected: false },
            ),
          },
          t0 + 1000,
        ),
      }));
      assert.equal(ok, true);
      assert.deepEqual(writtenProviderHistory, [["claude"]]);
      assert.deepEqual(
        getSettingsStoreSnapshot().values.swarmMode?.providers,
        ["claude"],
      );
    } finally {
      unbind1();
    }

    // Scenario 2: Local starts at ["codex", "claude"], concurrent window already removed "claude" (server has ["codex"]).
    // Deselecting "codex" conflicts on r1, refreshes r2 (["codex"]), and MUST keep ["codex"] — NEVER write []!
    let serverRev2 = "r2";
    let serverValues2 = makeValues(["codex"]);
    let readCount2 = 0;
    const writtenProviderHistory2: string[][] = [];

    const mockClient2 = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          if (input.revision !== serverRev2) {
            return { status: "conflict" };
          }
          serverRev2 = `r-${writtenProviderHistory2.length + 3}`;
          serverValues2 = structuredClone(input.values);
          writtenProviderHistory2.push([
            ...(input.values.swarmMode?.providers ?? []),
          ]);
          return {
            status: "saved",
            revision: serverRev2,
            values: structuredClone(serverValues2),
          };
        }
        readCount2 += 1;
        if (readCount2 === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: makeValues(["codex", "claude"]),
          };
        }
        return {
          status: "ready",
          revision: serverRev2,
          values: structuredClone(serverValues2),
        };
      },
    } as unknown as PluginClientContext;

    const unbind2 = bindSettingsStore(mockClient2);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(
        getSettingsStoreSnapshot().values.swarmMode?.providers,
        ["codex", "claude"],
      );

      const okKeep = await patchTeamSettings((current) => ({
        swarmMode: applySwarmModePatch(
          current.swarmMode,
          {
            providers: applySwarmProviderMutation(
              current.swarmMode?.providers,
              { kind: "set_provider", provider: "codex", selected: false },
            ),
          },
          t0 + 2000,
        ),
      }));
      assert.equal(okKeep, true);
      // Never wrote [] on CAS retry; preserved ["codex"]
      assert.deepEqual(writtenProviderHistory2, [["codex"]]);
      assert.deepEqual(
        getSettingsStoreSnapshot().values.swarmMode?.providers,
        ["codex"],
      );

      // Explicit clear_all is the only path that writes []
      const okClear = await patchTeamSettings((current) => ({
        swarmMode: applySwarmModePatch(
          current.swarmMode,
          {
            providers: applySwarmProviderMutation(
              current.swarmMode?.providers,
              { kind: "clear_all" },
            ),
          },
          t0 + 3000,
        ),
      }));
      assert.equal(okClear, true);
      assert.deepEqual(writtenProviderHistory2, [["codex"], []]);
      assert.deepEqual(
        getSettingsStoreSnapshot().values.swarmMode?.providers,
        [],
      );
    } finally {
      unbind2();
    }
  });

  it("appendNewTeamPresetIdempotently saves without mutating default/workspace overrides and deduplicates retries", async () => {
    const initialPreset = DEFAULT_TEAM_SETTINGS.presets[0]!;
    const newPreset = {
      ...initialPreset,
      id: "imported-team-fixed-id",
      name: "Imported Team",
      description: "",
    };
    assert.equal(areTeamPresetsEquivalent(newPreset, { ...newPreset }), true);
    assert.equal(
      areTeamPresetsEquivalent(newPreset, { ...newPreset, name: "Other" }),
      false,
    );

    // Scenario A: Conflict on first attempt, fresh server already contains the exact same preset -> idempotent deduplicated=true!
    let serverRevA = "r2";
    let serverValuesA: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      defaultPresetId: initialPreset.id,
      workspaceOverrides: { "ws-existing": { enabled: true, presetId: initialPreset.id } },
      presets: [...DEFAULT_TEAM_SETTINGS.presets, structuredClone(newPreset)],
    };
    let readCallsA = 0;
    let writeCallsA = 0;

    const clientA = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          writeCallsA += 1;
          if (input.revision !== serverRevA) {
            return { status: "conflict" };
          }
          serverRevA = "r3";
          serverValuesA = structuredClone(input.values);
          return {
            status: "saved",
            revision: serverRevA,
            values: structuredClone(serverValuesA),
          };
        }
        readCallsA += 1;
        if (readCallsA === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: {
              ...DEFAULT_TEAM_SETTINGS,
              defaultPresetId: initialPreset.id,
              workspaceOverrides: {
                "ws-existing": { enabled: true, presetId: initialPreset.id },
              },
            },
          };
        }
        return {
          status: "ready",
          revision: serverRevA,
          values: structuredClone(serverValuesA),
        };
      },
    } as unknown as PluginClientContext;

    const unbindA = bindSettingsStore(clientA);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const resA = await appendNewTeamPresetIdempotently(newPreset);
      assert.equal(resA.ok, true);
      if (resA.ok) {
        assert.equal(resA.deduplicated, true);
        assert.equal(resA.preset.id, newPreset.id);
      }
      // Must NOT duplicate the preset on retry!
      const matchingCount = getSettingsStoreSnapshot().values.presets.filter(
        (p) => p.id === newPreset.id,
      ).length;
      assert.equal(matchingCount, 1);
      // Must NEVER mutate defaultPresetId or workspaceOverrides!
      assert.equal(
        getSettingsStoreSnapshot().values.defaultPresetId,
        initialPreset.id,
      );
      assert.equal(
        getSettingsStoreSnapshot().values.workspaceOverrides["ws-existing"]?.presetId,
        initialPreset.id,
      );
      assert.equal(writeCallsA, 1);
    } finally {
      unbindA();
    }

    // Scenario B: Same preset ID exists with DIFFERENT content -> explicit PRESET_ID_CONFLICT error!
    let serverRevB = "rb-1";
    const serverValuesB: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      presets: [
        ...DEFAULT_TEAM_SETTINGS.presets,
        { ...newPreset, name: "Different Concurrent Preset" },
      ],
    };
    const clientB = {
      rpc: async () => ({
        status: "ready",
        revision: serverRevB,
        values: structuredClone(serverValuesB),
      }),
    } as unknown as PluginClientContext;

    const unbindB = bindSettingsStore(clientB);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const resB = await appendNewTeamPresetIdempotently(newPreset);
      assert.equal(resB.ok, false);
      if (!resB.ok) {
        assert.equal(resB.error, "PRESET_ID_CONFLICT");
      }
    } finally {
      unbindB();
    }

    // Scenario C: Normal save + explicit applySavedPresetScope (default + workspace override)
    let serverRevC = "rc-1";
    let serverValuesC: TeamSettingsValues = structuredClone(DEFAULT_TEAM_SETTINGS);
    const clientC = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          if (input.revision !== serverRevC) {
            return { status: "conflict" };
          }
          serverRevC = `${serverRevC}-next`;
          serverValuesC = structuredClone(input.values);
          return {
            status: "saved",
            revision: serverRevC,
            values: structuredClone(serverValuesC),
          };
        }
        return {
          status: "ready",
          revision: serverRevC,
          values: structuredClone(serverValuesC),
        };
      },
    } as unknown as PluginClientContext;

    const unbindC = bindSettingsStore(clientC);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const saved = await appendNewTeamPresetIdempotently(newPreset);
      assert.equal(saved.ok, true);
      if (saved.ok) {
        assert.equal(saved.deduplicated, false);
      }
      // Still not default before explicit user action!
      assert.equal(
        getSettingsStoreSnapshot().values.defaultPresetId,
        DEFAULT_TEAM_SETTINGS.defaultPresetId,
      );

      // Explicit applySavedPresetScope updates defaultPresetId and workspaceOverrides
      const appliedDefault = await applySavedPresetScope({
        presetId: newPreset.id,
        setAsDefault: true,
      });
      assert.equal(appliedDefault, true);
      assert.equal(
        getSettingsStoreSnapshot().values.defaultPresetId,
        newPreset.id,
      );

      const appliedWs = await applySavedPresetScope({
        presetId: newPreset.id,
        workspaceId: "ws-project-42",
      });
      assert.equal(appliedWs, true);
      assert.equal(
        getSettingsStoreSnapshot().values.workspaceOverrides["ws-project-42"]?.presetId,
        newPreset.id,
      );
    } finally {
      unbindC();
    }
  });

  it("blocks delayed intermediate host snapshot r1 after append (r1) + applySavedPresetScope (r2) (R3-P2-1)", async () => {
    const importedPreset: TeamPreset = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS.presets[0]!),
      id: "imported-rev-guard-team",
      name: "Imported Rev Guard Team",
    };

    let serverRev = "r0";
    let serverValues: TeamSettingsValues = structuredClone(DEFAULT_TEAM_SETTINGS);
    let r1SnapshotValues: TeamSettingsValues | null = null;
    let writeCount = 0;

    const client = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          if (input.revision !== serverRev) return { status: "conflict" };
          writeCount += 1;
          serverRev = `r${writeCount}`;
          serverValues = structuredClone(input.values);
          if (serverRev === "r1") {
            r1SnapshotValues = structuredClone(serverValues);
          }
          return {
            status: "saved",
            revision: serverRev,
            values: structuredClone(serverValues),
          };
        }
        return {
          status: "ready",
          revision: serverRev,
          values: structuredClone(serverValues),
        };
      },
    } as unknown as PluginClientContext;

    const unbind = bindSettingsStore(client);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      let hookRev = "r0";
      let hookVals = structuredClone(DEFAULT_TEAM_SETTINGS);
      let localVals = structuredClone(DEFAULT_TEAM_SETTINGS);

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hookRev,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookVals, revision: hookRev }),
        getStoreState: () => {
          const s = getSettingsStoreSnapshot();
          return {
            ready: s.status === "ready",
            values: s.status === "ready" ? s.values : null,
            revision: s.status === "ready" ? s.revision : null,
            source: s.source,
            rpcConfirmedSeq: s.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hookVals),
          revision: hookRev,
        }),
        prepare: (candidate) => candidate,
        save: async () => true,
        reload: async () => {},
        onSyncHostSnapshot: (values, revision) => {
          if (revision !== null) syncSettingsSnapshot(values, revision);
        },
        onReconcileConfirmed: (confirmedValues) => {
          localVals = structuredClone(confirmedValues);
        },
      });

      try {
        // Step 1: Append -> r1
        const appended = await appendNewTeamPresetIdempotently(importedPreset);
        assert.equal(appended.ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r1");
        driver.adoptExternalConfirmedSnapshot(
          getSettingsStoreSnapshot().values,
          "r1",
          ["r0"],
        );
        assert.ok(
          localVals.presets.some((p) => p.id === importedPreset.id),
          "Settings screen immediately adopts new preset before editing",
        );

        // Step 2: Set as default -> r2
        const applied = await applySavedPresetScope({
          presetId: importedPreset.id,
          setAsDefault: true,
        });
        assert.equal(applied, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r2");
        assert.equal(
          getSettingsStoreSnapshot().values.defaultPresetId,
          importedPreset.id,
        );
        driver.adoptExternalConfirmedSnapshot(
          getSettingsStoreSnapshot().values,
          "r2",
          ["r1", "r0"],
        );
        assert.equal(localVals.defaultPresetId, importedPreset.id);

        // Step 3: Delayed host snapshot r1 arrives -> MUST be ignored by BOTH store and driver!
        assert.ok(r1SnapshotValues);
        hookRev = "r1";
        hookVals = structuredClone(r1SnapshotValues!);
        driver.onHostRevision("r1", hookVals);
        syncSettingsSnapshot(hookVals, "r1");

        assert.equal(getSettingsStoreSnapshot().revision, "r2");
        assert.equal(
          getSettingsStoreSnapshot().values.defaultPresetId,
          importedPreset.id,
        );
        assert.equal(localVals.defaultPresetId, importedPreset.id);
      } finally {
        driver.dispose();
      }
    } finally {
      unbind();
    }
  });

  it("rejects append with PRESET_ID_CONFLICT when CAS retry discovers a dangling workspaceOverride or defaultPresetId reference (R3-P2-2)", async () => {
    const candidatePreset: TeamPreset = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS.presets[0]!),
      id: "dangling-ref-preset",
      name: "Dangling Ref Preset",
    };

    // Scenario 1: Concurrent write during CAS conflict adds a dangling workspaceOverride pointing to candidatePreset.id
    let readCount = 0;
    let writeCount = 0;
    const clientWsDangling = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          writeCount += 1;
          return { status: "conflict" };
        }
        readCount += 1;
        if (readCount === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(DEFAULT_TEAM_SETTINGS),
          };
        }
        // Concurrent update introduced dangling workspace override referencing candidatePreset.id
        return {
          status: "ready",
          revision: "r2",
          values: {
            ...structuredClone(DEFAULT_TEAM_SETTINGS),
            workspaceOverrides: {
              "ws-target": { enabled: true, presetId: candidatePreset.id },
            },
          },
        };
      },
    } as unknown as PluginClientContext;

    const unbindWs = bindSettingsStore(clientWsDangling);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const res = await appendNewTeamPresetIdempotently(candidatePreset);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "PRESET_ID_CONFLICT");
      }
      // Must NOT issue a second write after discovering the dangling workspace reference!
      assert.equal(writeCount, 1);
    } finally {
      unbindWs();
    }

    // Scenario 2: Dangling defaultPresetId reference also returns PRESET_ID_CONFLICT
    const clientDefaultDangling = {
      rpc: async () => ({
        status: "ready",
        revision: "rd-1",
        values: {
          ...structuredClone(DEFAULT_TEAM_SETTINGS),
          defaultPresetId: candidatePreset.id,
        },
      }),
    } as unknown as PluginClientContext;

    const unbindDefault = bindSettingsStore(clientDefaultDangling);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const res = await appendNewTeamPresetIdempotently(candidatePreset);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "PRESET_ID_CONFLICT");
      }
    } finally {
      unbindDefault();
    }
  });

  it("blocks out-of-order r2 -> r1 host delivery without regressing store or queue, and adopts r1 only after authoritative RPC revert (R3-P2-2)", async () => {
    const importedPreset: TeamPreset = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS.presets[0]!),
      id: "r3-p2-2-out-of-order-team",
      name: "Out Of Order Team",
    };

    let serverRev = "r0";
    let serverValues: TeamSettingsValues = structuredClone(DEFAULT_TEAM_SETTINGS);
    let r1Values: TeamSettingsValues | null = null;
    let r2Values: TeamSettingsValues | null = null;
    let writeCount = 0;

    const client = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          if (input.revision !== serverRev) return { status: "conflict" };
          writeCount += 1;
          serverRev = `r${writeCount}`;
          serverValues = structuredClone(input.values);
          if (serverRev === "r1") r1Values = structuredClone(serverValues);
          if (serverRev === "r2") r2Values = structuredClone(serverValues);
          return {
            status: "saved",
            revision: serverRev,
            values: structuredClone(serverValues),
          };
        }
        return {
          status: "ready",
          revision: serverRev,
          values: structuredClone(serverValues),
        };
      },
    } as unknown as PluginClientContext;

    const unbind = bindSettingsStore(client);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      let hookRev = "r0";
      let hookVals = structuredClone(DEFAULT_TEAM_SETTINGS);
      let localVals = structuredClone(DEFAULT_TEAM_SETTINGS);

      const driver = createSettingsSaveQueueDriver({
        initialRevision: hookRev,
        runInWriteQueue: (task) => enqueueTeamSettingsWrite(task),
        getHostState: () => ({ values: hookVals, revision: hookRev }),
        getStoreState: () => {
          const s = getSettingsStoreSnapshot();
          return {
            ready: s.status === "ready",
            values: s.status === "ready" ? s.values : null,
            revision: s.status === "ready" ? s.revision : null,
            source: s.source,
            rpcConfirmedSeq: s.rpcConfirmedSeq,
          };
        },
        getLatestBaseline: () => ({
          values: structuredClone(hookVals),
          revision: hookRev,
        }),
        prepare: (candidate) => candidate,
        save: async () => true,
        reload: async () => readFreshTeamSettings(),
        onSyncHostSnapshot: (values, revision) => {
          if (revision !== null) syncSettingsSnapshot(values, revision);
        },
        onReconcileConfirmed: (confirmedValues) => {
          localVals = structuredClone(confirmedValues);
        },
      });

      try {
        // Append -> r1, then set default -> r2
        const appended = await appendNewTeamPresetIdempotently(importedPreset);
        assert.equal(appended.ok, true);
        driver.adoptExternalConfirmedSnapshot(
          getSettingsStoreSnapshot().values,
          "r1",
          ["r0"],
        );

        const applied = await applySavedPresetScope({
          presetId: importedPreset.id,
          setAsDefault: true,
        });
        assert.equal(applied, true);
        driver.adoptExternalConfirmedSnapshot(
          getSettingsStoreSnapshot().values,
          "r2",
          ["r1", "r0"],
        );
        assert.ok(r1Values && r2Values);

        // Host catches up to r2 FIRST
        hookRev = "r2";
        hookVals = structuredClone(r2Values!);
        driver.onHostRevision("r2", hookVals);
        assert.equal(getSettingsStoreSnapshot().revision, "r2");
        assert.equal(localVals.defaultPresetId, importedPreset.id);

        // Then delayed stale r1 arrives OUT OF ORDER -> MUST NOT regress store or local UI!
        hookRev = "r1";
        hookVals = structuredClone(r1Values!);
        driver.onHostRevision("r1", hookVals);
        syncSettingsSnapshot(hookVals, "r1");

        assert.equal(getSettingsStoreSnapshot().revision, "r2");
        assert.equal(
          getSettingsStoreSnapshot().values.defaultPresetId,
          importedPreset.id,
        );
        assert.equal(localVals.defaultPresetId, importedPreset.id);
        assert.equal(driver.getLastSyncedRevision(), "r2");

        // Now simulate a legitimate external revert back to r1 confirmed by authoritative RPC read
        serverRev = "r1";
        serverValues = structuredClone(r1Values!);
        const fresh = await readFreshTeamSettings();
        assert.equal(fresh.ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r1");
        driver.onHostRevision("r1", structuredClone(r1Values!));
        assert.equal(
          localVals.defaultPresetId,
          DEFAULT_TEAM_SETTINGS.defaultPresetId,
        );

        // P2-3: Delayed host delivery of superseded r2 after RPC revert to r1 MUST NOT roll back store or queue!
        hookRev = "r2";
        hookVals = structuredClone(r2Values!);
        driver.onHostRevision("r2", hookVals);
        syncSettingsSnapshot(hookVals, "r2");

        assert.equal(getSettingsStoreSnapshot().revision, "r1");
        assert.equal(
          getSettingsStoreSnapshot().values.defaultPresetId,
          DEFAULT_TEAM_SETTINGS.defaultPresetId,
        );
        assert.equal(
          localVals.defaultPresetId,
          DEFAULT_TEAM_SETTINGS.defaultPresetId,
        );
        assert.equal(driver.getLastSyncedRevision(), "r1");

        // Reversibility: if a subsequent authoritative RPC read confirms r2 again, both store and queue adopt r2 cleanly!
        serverRev = "r2";
        serverValues = structuredClone(r2Values!);
        const reconfirmedR2 = await readFreshTeamSettings();
        assert.equal(reconfirmedR2.ok, true);
        assert.equal(getSettingsStoreSnapshot().revision, "r2");
        assert.equal(
          getSettingsStoreSnapshot().values.defaultPresetId,
          importedPreset.id,
        );
        driver.onHostRevision("r2", structuredClone(r2Values!));
        syncSettingsSnapshot(structuredClone(r2Values!), "r2");
        assert.equal(getSettingsStoreSnapshot().revision, "r2");
        assert.equal(localVals.defaultPresetId, importedPreset.id);
        assert.equal(driver.getLastSyncedRevision(), "r2");
      } finally {
        driver.dispose();
      }
    } finally {
      unbind();
    }
  });

  it("never marks live host r2 stale when an in-flight stale RPC read returns r1; re-reads to confirm r2 or real revert r1 without polluting store on failure (R4-3-P2-3)", async () => {
    const r1Values: TeamSettingsValues = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS),
      enabled: true,
    };
    const r2Values: TeamSettingsValues = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS),
      enabled: false,
    };

    // Case 1: Suspended RPC #1 returns r1 after host delivers real r2 -> auto re-read RPC #2 returns r2 -> r2 stays live & not stale
    let readCall = 0;
    const rpc1Started = createDeferred<void>();
    const releaseRpc1 = createDeferred<void>();
    const clientConfirmR2 = {
      rpc: async () => {
        readCall += 1;
        if (readCall === 1) {
          // Initial bindSettingsStore refresh settles at r1
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (readCall === 2) {
          rpc1Started.resolve();
          await releaseRpc1.promise;
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        // Automatic re-read returns the real current server state r2
        return {
          status: "ready",
          revision: "r2",
          values: structuredClone(r2Values),
        };
      },
    } as unknown as PluginClientContext;

    const unbind1 = bindSettingsStore(clientConfirmR2);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "r1");

      const freshPromise = readFreshTeamSettings();
      await rpc1Started.promise;

      // Host delivers real r2 while RPC read for r1 is still in flight
      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().source, "hook");

      // Release stale r1 RPC read -> must trigger re-read instead of regressing to r1 or marking r2 stale
      releaseRpc1.resolve();
      const freshResult = await freshPromise;

      assert.equal(freshResult.ok, true);
      if (freshResult.ok) {
        assert.equal(freshResult.revision, "r2");
        assert.equal(freshResult.values.enabled, false);
      }
      assert.equal(readCall, 3);
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().values.enabled, false);
      assert.equal(isStaleConfirmedSettingsRevision("r2"), false);

      // Subsequent host delivery of r2 continues to be accepted cleanly
      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().values.enabled, false);
    } finally {
      unbind1();
    }

    // Case 2: Suspended RPC returns r1 after host delivers r2, and re-read STILL returns r1 (genuine revert) -> confirms r1 and rejects delayed r2
    let revertReadCall = 0;
    const revertRpc1Started = createDeferred<void>();
    const releaseRevertRpc1 = createDeferred<void>();
    const clientConfirmRevert = {
      rpc: async () => {
        revertReadCall += 1;
        if (revertReadCall === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (revertReadCall === 2) {
          revertRpc1Started.resolve();
          await releaseRevertRpc1.promise;
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        // Authoritative re-read confirms genuine revert to r1
        return {
          status: "ready",
          revision: "r1",
          values: structuredClone(r1Values),
        };
      },
    } as unknown as PluginClientContext;

    const unbind2 = bindSettingsStore(clientConfirmRevert);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const freshRevertPromise = readFreshTeamSettings();
      await revertRpc1Started.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      releaseRevertRpc1.resolve();
      const revertResult = await freshRevertPromise;

      assert.equal(revertResult.ok, true);
      if (revertResult.ok) {
        assert.equal(revertResult.revision, "r1");
      }
      assert.equal(revertReadCall, 3);
      assert.equal(getSettingsStoreSnapshot().revision, "r1");
      assert.equal(isStaleConfirmedSettingsRevision("r2"), true);

      // Delayed host delivery of reverted r2 is now rejected
      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r1");
      assert.equal(getSettingsStoreSnapshot().values.enabled, true);
    } finally {
      unbind2();
    }

    // Case 3: Re-read fails (throws) -> returns { ok: false }, keeps live r2 in store, does NOT mark r2 stale
    let failReadCall = 0;
    const failRpc1Started = createDeferred<void>();
    const releaseFailRpc1 = createDeferred<void>();
    const clientFailReread = {
      rpc: async () => {
        failReadCall += 1;
        if (failReadCall === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (failReadCall === 2) {
          failRpc1Started.resolve();
          await releaseFailRpc1.promise;
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        throw new Error("TEMPORARY_RPC_FAILURE");
      },
    } as unknown as PluginClientContext;

    const unbind3 = bindSettingsStore(clientFailReread);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const freshFailPromise = readFreshTeamSettings();
      await failRpc1Started.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      releaseFailRpc1.resolve();
      const failResult = await freshFailPromise;

      assert.equal(failResult.ok, false);
      assert.equal(failReadCall, 3);
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().values.enabled, false);
      assert.equal(isStaleConfirmedSettingsRevision("r2"), false);

      // Subsequent host r2 delivery is still accepted
      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
    } finally {
      unbind3();
    }
  });

  it("guards delayed invalid or schema-invalid RPC responses behind host-race re-read without wiping live r2 (R5-3-P2)", async () => {
    const r1Values: TeamSettingsValues = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS),
      enabled: true,
    };
    const r2Values: TeamSettingsValues = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS),
      enabled: false,
    };
    const newPreset: TeamPreset = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS.presets[0]!),
      id: "r5-3-p2-saved-preset",
      name: "Saved After Reread",
    };

    // Case 1: Delayed `invalid` response after host delivers valid r2 -> auto re-read returns ready/r2 -> store stays ready/r2 and subsequent save succeeds
    let readCalls1 = 0;
    let writeCalls1 = 0;
    let currentServerRev1 = "r2";
    let currentServerValues1: TeamSettingsValues = structuredClone(r2Values);
    const rpc1Started = createDeferred<void>();
    const releaseRpc1 = createDeferred<void>();
    const client1 = {
      rpc: async (
        _contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          writeCalls1 += 1;
          if (input.revision !== currentServerRev1) {
            return { status: "conflict" };
          }
          currentServerRev1 = "r3";
          currentServerValues1 = structuredClone(input.values);
          return {
            status: "saved",
            revision: currentServerRev1,
            values: structuredClone(currentServerValues1),
          };
        }
        readCalls1 += 1;
        if (readCalls1 === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (readCalls1 === 2) {
          rpc1Started.resolve();
          await releaseRpc1.promise;
          return { status: "invalid" };
        }
        return {
          status: "ready",
          revision: currentServerRev1,
          values: structuredClone(currentServerValues1),
        };
      },
    } as unknown as PluginClientContext;

    const unbind1 = bindSettingsStore(client1);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const readPromise = readFreshTeamSettings();
      await rpc1Started.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      releaseRpc1.resolve();
      const freshResult = await readPromise;
      assert.equal(freshResult.ok, true);
      if (freshResult.ok) {
        assert.equal(freshResult.revision, "r2");
      }
      assert.equal(readCalls1, 3);
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      const saved = await appendNewTeamPresetIdempotently(newPreset);
      assert.equal(saved.ok, true);
      assert.equal(writeCalls1, 1);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
      assert.equal(
        getSettingsStoreSnapshot().values.presets.some(
          (item) => item.id === newPreset.id,
        ),
        true,
      );
    } finally {
      unbind1();
    }

    // Case 2: Delayed `invalid` after host delivers r2 -> auto re-read STILL returns `invalid` (no newer hook) -> confirms invalid
    let readCalls2 = 0;
    const rpc2Started = createDeferred<void>();
    const releaseRpc2 = createDeferred<void>();
    const client2 = {
      rpc: async () => {
        readCalls2 += 1;
        if (readCalls2 === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (readCalls2 === 2) {
          rpc2Started.resolve();
          await releaseRpc2.promise;
          return { status: "invalid" };
        }
        return { status: "invalid" };
      },
    } as unknown as PluginClientContext;

    const unbind2 = bindSettingsStore(client2);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const readPromise = readFreshTeamSettings();
      await rpc2Started.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      releaseRpc2.resolve();
      const freshResult = await readPromise;
      assert.equal(freshResult.ok, false);
      assert.equal(readCalls2, 3);
      assert.equal(getSettingsStoreSnapshot().status, "invalid");
      assert.equal(getSettingsStoreSnapshot().revision, null);
    } finally {
      unbind2();
    }

    // Case 3: Delayed `ready(r1)` with schema-invalid payload after host delivers r2 -> auto re-read returns ready/r2 -> preserves r2
    let readCalls3 = 0;
    const rpc3Started = createDeferred<void>();
    const releaseRpc3 = createDeferred<void>();
    const client3 = {
      rpc: async () => {
        readCalls3 += 1;
        if (readCalls3 === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        if (readCalls3 === 2) {
          rpc3Started.resolve();
          await releaseRpc3.promise;
          return {
            status: "ready",
            revision: "r1",
            values: { enabled: "not-a-boolean", presets: "broken" },
          };
        }
        return {
          status: "ready",
          revision: "r2",
          values: structuredClone(r2Values),
        };
      },
    } as unknown as PluginClientContext;

    const unbind3 = bindSettingsStore(client3);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const readPromise = readFreshTeamSettings();
      await rpc3Started.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");

      releaseRpc3.resolve();
      const freshResult = await readPromise;
      assert.equal(freshResult.ok, true);
      if (freshResult.ok) {
        assert.equal(freshResult.revision, "r2");
      }
      assert.equal(readCalls3, 3);
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().values.enabled, false);
      assert.equal(isStaleConfirmedSettingsRevision("r2"), false);
    } finally {
      unbind3();
    }

    // Case 4: Exhausting MAX_FRESH_READ_HOST_RACE_RETRIES (3 retries) with continuous host deliveries returns { ok: false } without wiping live snapshot
    let readCalls4 = 0;
    const client4 = {
      rpc: async () => {
        readCalls4 += 1;
        if (readCalls4 === 1) {
          return {
            status: "ready",
            revision: "r1",
            values: structuredClone(r1Values),
          };
        }
        // Deliver a fresh host revision during every single read attempt (attempts 0..3 -> 4 RPC reads)
        syncSettingsSnapshot(
          structuredClone(r2Values),
          `r-live-${readCalls4}`,
        );
        return { status: "invalid" };
      },
    } as unknown as PluginClientContext;

    const unbind4 = bindSettingsStore(client4);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const freshResult = await readFreshTeamSettings();
      assert.equal(freshResult.ok, false);
      // 1 initial bind read + 1 first read + 3 retries = 5 total RPC reads
      assert.equal(readCalls4, 5);
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r-live-5");
      assert.equal(isStaleConfirmedSettingsRevision("r-live-5"), false);
    } finally {
      unbind4();
    }
  });

  it("retries thrown SDK contract errors on late loading, confirms same-revision ready/parse-fail paths, and proves zero state pollution on retry exhaustion (R6-3-P2-1, R6-3-P2-2)", async () => {
    const readContract = settingsRpc(teamSettings.id).read;
    const r0Values: TeamSettingsValues = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS),
      enabled: true,
    };
    const r2Values: TeamSettingsValues = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS),
      enabled: false,
    };
    const savedPresetCandidate: TeamPreset = {
      ...structuredClone(DEFAULT_TEAM_SETTINGS.presets[0]!),
      id: "r6-3-p2-loading-saved-preset",
      name: "Saved After Loading Retry",
    };

    // Path 1 (R6-3-P2-1): Real SDK settingsRpc.read output validator rejects late `{ status: "loading" }`
    // by throwing while host delivers valid r2 -> bounded re-read runs (2 RPC reads total) and confirms r2 -> save succeeds
    let path1Reads = 0;
    let path1Writes = 0;
    let path1ServerRev = "r2";
    let path1ServerValues: TeamSettingsValues = structuredClone(r2Values);
    const path1RpcStarted = createDeferred<void>();
    const releasePath1Rpc = createDeferred<void>();
    const client1 = {
      rpc: async (
        contract: unknown,
        input?: { readonly revision?: string; readonly values?: TeamSettingsValues },
      ) => {
        if (input && "values" in input && input.values) {
          path1Writes += 1;
          if (input.revision !== path1ServerRev) return { status: "conflict" };
          path1ServerRev = "r3";
          path1ServerValues = structuredClone(input.values);
          return {
            status: "saved",
            revision: path1ServerRev,
            values: structuredClone(path1ServerValues),
          };
        }
        path1Reads += 1;
        let rawResponse: unknown;
        if (path1Reads === 1) {
          rawResponse = {
            status: "ready",
            revision: "r0",
            values: structuredClone(r0Values),
          };
        } else if (path1Reads === 2) {
          path1RpcStarted.resolve();
          await releasePath1Rpc.promise;
          // Real Paseo SDK contract only allows "ready" | "invalid"; "loading" throws ZodError!
          rawResponse = { status: "loading" };
        } else {
          rawResponse = {
            status: "ready",
            revision: path1ServerRev,
            values: structuredClone(path1ServerValues),
          };
        }
        const typedContract = contract as typeof readContract;
        assert.equal(typedContract.name, readContract.name);
        return typedContract.output.parse(rawResponse);
      },
    } as unknown as PluginClientContext;

    const unbind1 = bindSettingsStore(client1);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(path1Reads, 1);

      const readPromise = readFreshTeamSettings();
      await path1RpcStarted.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().source, "hook");

      releasePath1Rpc.resolve();
      const readResult = await readPromise;
      assert.equal(readResult.ok, true);
      if (readResult.ok) {
        assert.equal(readResult.revision, "r2");
        assert.equal(readResult.values.enabled, false);
      }
      // 1 initial bind read + 2 calls during readFreshTeamSettings (1 thrown loading + 1 re-read)
      assert.equal(path1Reads, 3);
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");

      const appendRes = await appendNewTeamPresetIdempotently(savedPresetCandidate);
      assert.equal(appendRes.ok, true);
      assert.equal(path1Writes, 1);
      assert.equal(getSettingsStoreSnapshot().revision, "r3");
    } finally {
      unbind1();
    }

    // Path 2: Same-revision valid response (`ready(r2)`) confirms directly with 0 retries (1 RPC read)
    let path2Reads = 0;
    const path2RpcStarted = createDeferred<void>();
    const releasePath2Rpc = createDeferred<void>();
    const client2 = {
      rpc: async () => {
        path2Reads += 1;
        if (path2Reads === 1) {
          return {
            status: "ready",
            revision: "r0",
            values: structuredClone(r0Values),
          };
        }
        path2RpcStarted.resolve();
        await releasePath2Rpc.promise;
        return {
          status: "ready",
          revision: "r2",
          values: structuredClone(r2Values),
        };
      },
    } as unknown as PluginClientContext;

    const unbind2 = bindSettingsStore(client2);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(path2Reads, 1);

      const readPromise = readFreshTeamSettings();
      await path2RpcStarted.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      releasePath2Rpc.resolve();
      const readResult = await readPromise;

      assert.equal(readResult.ok, true);
      if (readResult.ok) {
        assert.equal(readResult.revision, "r2");
      }
      // 1 initial bind read + 1 read for readFreshTeamSettings (0 retries!)
      assert.equal(path2Reads, 2);
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");
    } finally {
      unbind2();
    }

    // Path 3: Same-revision (`r2`) schema-parse failure triggers re-read and recovers when re-read returns valid `ready(r2)`
    let path3Reads = 0;
    const path3RpcStarted = createDeferred<void>();
    const releasePath3Rpc = createDeferred<void>();
    const client3 = {
      rpc: async () => {
        path3Reads += 1;
        if (path3Reads === 1) {
          return {
            status: "ready",
            revision: "r0",
            values: structuredClone(r0Values),
          };
        }
        if (path3Reads === 2) {
          path3RpcStarted.resolve();
          await releasePath3Rpc.promise;
          return {
            status: "ready",
            revision: "r2",
            values: { enabled: "invalid-type", presets: 42 },
          };
        }
        return {
          status: "ready",
          revision: "r2",
          values: structuredClone(r2Values),
        };
      },
    } as unknown as PluginClientContext;

    const unbind3 = bindSettingsStore(client3);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const readPromise = readFreshTeamSettings();
      await path3RpcStarted.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      releasePath3Rpc.resolve();
      const readResult = await readPromise;

      assert.equal(readResult.ok, true);
      if (readResult.ok) {
        assert.equal(readResult.revision, "r2");
        assert.equal(readResult.values.enabled, false);
      }
      assert.equal(path3Reads, 3);
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "r2");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");
    } finally {
      unbind3();
    }

    // Path 4: Re-read still fails schema parse (no newer host delivery during retry) -> transitions store to `invalid`
    let path4Reads = 0;
    const path4RpcStarted = createDeferred<void>();
    const releasePath4Rpc = createDeferred<void>();
    const client4 = {
      rpc: async () => {
        path4Reads += 1;
        if (path4Reads === 1) {
          return {
            status: "ready",
            revision: "r0",
            values: structuredClone(r0Values),
          };
        }
        if (path4Reads === 2) {
          path4RpcStarted.resolve();
          await releasePath4Rpc.promise;
          return {
            status: "ready",
            revision: "r1",
            values: { enabled: "broken", presets: null },
          };
        }
        return {
          status: "ready",
          revision: "r2",
          values: { enabled: "still-broken", presets: "not-an-array" },
        };
      },
    } as unknown as PluginClientContext;

    const unbind4 = bindSettingsStore(client4);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const readPromise = readFreshTeamSettings();
      await path4RpcStarted.promise;

      syncSettingsSnapshot(structuredClone(r2Values), "r2");
      assert.equal(getSettingsStoreSnapshot().status, "ready");

      releasePath4Rpc.resolve();
      const readResult = await readPromise;

      assert.equal(readResult.ok, false);
      assert.equal(path4Reads, 3);
      assert.equal(getSettingsStoreSnapshot().status, "invalid");
      assert.equal(getSettingsStoreSnapshot().revision, null);
    } finally {
      unbind4();
    }

    // Path 5 (R6-3-P2-2 + R7-3-P2): Exhausting 1+3 retries proves real zero pollution of:
    // (a) `lastRpcConfirmedSnapshot` (verified BEFORE any subsequent RPC via superseded read canary -> still `rev-r0`),
    // (b) pre-existing `staleConfirmedRevisions` entry (`rev-old` still retained), and
    // (c) `staleConfirmedRevisions` non-pollution for ALL of `rev-r2..rev-r5` (verified against `rev-probe`
    //     so `rev-r5` itself is neither deleted by confirming `rev-r5` nor masked by `snapshot.revision === rev`).
    let path5Reads = 0;
    const raceRevisions = ["rev-r2", "rev-r3", "rev-r4", "rev-r5"];
    const supersededStarted = createDeferred<void>();
    const releaseSuperseded = createDeferred<void>();
    const client5 = {
      rpc: async () => {
        path5Reads += 1;
        if (path5Reads === 1) {
          // Establish earlier authoritative RPC baseline `rev-old`
          return {
            status: "ready",
            revision: "rev-old",
            values: structuredClone(r0Values),
          };
        }
        if (path5Reads === 2) {
          // Suspended canary read (seq=2) that will be superseded by seq=3 (`rev-r0`)
          supersededStarted.resolve();
          await releaseSuperseded.promise;
          return {
            status: "ready",
            revision: "rev-ancient",
            values: structuredClone(r0Values),
          };
        }
        if (path5Reads === 3) {
          // Authoritative RPC baseline `rev-r0` -> staleConfirmedRevisions = {"rev-old"}, lastRpcConfirmedSnapshot = "rev-r0"
          return {
            status: "ready",
            revision: "rev-r0",
            values: structuredClone(r0Values),
          };
        }
        if (path5Reads >= 4 && path5Reads <= 7) {
          // Attempts 0..3: host advances rev-r2 -> rev-r3 -> rev-r4 -> rev-r5 while RPC fails SDK validation on late `loading`
          const nextHookRev = raceRevisions[path5Reads - 4]!;
          syncSettingsSnapshot(structuredClone(r2Values), nextHookRev);
          return readContract.output.parse({ status: "loading" });
        }
        // Clean authoritative read confirming a neutral probe revision `rev-probe` (distinct from rev-r2..rev-r5)
        return {
          status: "ready",
          revision: "rev-probe",
          values: structuredClone(r2Values),
        };
      },
    } as unknown as PluginClientContext;

    const unbind5 = bindSettingsStore(client5);
    try {
      // Wait for initial bind read (seq=1 -> rev-old)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.equal(getSettingsStoreSnapshot().revision, "rev-old");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");

      // Launch suspended canary read (seq=2) before confirming rev-r0 (seq=3)
      const supersededReadPromise = readFreshTeamSettings();
      await supersededStarted.promise;

      const confirmedR0 = await readFreshTeamSettings();
      assert.equal(confirmedR0.ok, true);
      let confirmedR0Seq: number | undefined;
      if (confirmedR0.ok) {
        assert.equal(confirmedR0.revision, "rev-r0");
        confirmedR0Seq = confirmedR0.rpcConfirmedSeq;
      }
      assert.equal(typeof confirmedR0Seq, "number");
      assert.equal(getSettingsStoreSnapshot().revision, "rev-r0");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");
      assert.equal(isStaleConfirmedSettingsRevision("rev-old"), true);
      assert.equal(isStaleConfirmedSettingsRevision("rev-r0"), false);

      // Trigger exhausted race (1 initial + 3 retries = 4 reads, total 7 reads)
      const exhausted = await readFreshTeamSettings();
      assert.equal(exhausted.ok, false);
      assert.equal(path5Reads, 7);
      assert.equal(getSettingsStoreSnapshot().status, "ready");
      assert.equal(getSettingsStoreSnapshot().revision, "rev-r5");
      assert.equal(getSettingsStoreSnapshot().source, "hook");

      // BEFORE any subsequent RPC read: release canary to directly prove
      // `lastRpcConfirmedSnapshot` is STILL intact as `rev-r0` (neither nulled nor overwritten)
      // and `lastRpcConfirmedSeq` stayed at `confirmedR0Seq`.
      releaseSuperseded.resolve();
      const supersededResult = await supersededReadPromise;
      assert.equal(supersededResult.ok, true);
      if (supersededResult.ok) {
        assert.equal(supersededResult.revision, "rev-r0");
        assert.equal(supersededResult.values.enabled, true);
        assert.equal(supersededResult.rpcConfirmedSeq, confirmedR0Seq);
      }

      // Move hook snapshot off `rev-r5` to neutral `rev-probe` (does not delete rev-old or rev-r2..rev-r5)
      // and confirm `rev-probe` via RPC so `isStaleConfirmedSettingsRevision` queries the real Set
      // while `snapshot.revision === "rev-probe"` (distinct from rev-old, rev-r0, and rev-r2..rev-r5).
      syncSettingsSnapshot(structuredClone(r2Values), "rev-probe");
      assert.equal(getSettingsStoreSnapshot().revision, "rev-probe");
      assert.equal(getSettingsStoreSnapshot().source, "hook");

      const confirmedProbe = await readFreshTeamSettings();
      assert.equal(confirmedProbe.ok, true);
      if (confirmedProbe.ok) {
        assert.equal(confirmedProbe.revision, "rev-probe");
      }
      assert.equal(path5Reads, 8);
      assert.equal(getSettingsStoreSnapshot().revision, "rev-probe");
      assert.equal(getSettingsStoreSnapshot().source, "rpc");

      // Proof #1: Pre-existing stale `rev-old` was NOT cleared during exhaustion
      assert.equal(isStaleConfirmedSettingsRevision("rev-old"), true);
      syncSettingsSnapshot(structuredClone(r0Values), "rev-old");
      assert.equal(getSettingsStoreSnapshot().revision, "rev-probe");

      // Proof #2: `rev-r0` became stale upon confirming `rev-probe` (consistent with lastRpcConfirmedSnapshot === rev-r0)
      assert.equal(isStaleConfirmedSettingsRevision("rev-r0"), true);
      syncSettingsSnapshot(structuredClone(r0Values), "rev-r0");
      assert.equal(getSettingsStoreSnapshot().revision, "rev-probe");

      // Proof #3: NONE of `rev-r2..rev-r5` (including `rev-r5` itself!) were polluted into `staleConfirmedRevisions`
      for (const rev of raceRevisions) {
        assert.equal(isStaleConfirmedSettingsRevision(rev), false);
      }
      // Delivering `rev-r5` via host hook is accepted rather than falsely rejected as stale
      syncSettingsSnapshot(structuredClone(r2Values), "rev-r5");
      assert.equal(getSettingsStoreSnapshot().revision, "rev-r5");
      assert.equal(getSettingsStoreSnapshot().source, "hook");
    } finally {
      unbind5();
    }
  });

  it("v0.19.0 Wave 2C: persists swarmMode autoDispatch & peerWake through serial patchTeamSettings without resetting active timer and stays v9 downgrade-compatible", async () => {
    const {
      applySwarmModePatch,
      buildSwarmModeTogglePatch,
      downgradeTeamSettingsV019ToV018,
    } = await import("../../shared/swarm-mode.ts");

    const nowMs = 1_770_000_000_000;
    const readContract = settingsRpc(teamSettings.id).read;
    const writeContract = settingsRpc(teamSettings.id).write;

    let currentRev = "rev-v019-0";
    let currentValues = structuredClone(DEFAULT_TEAM_SETTINGS);
    let writeCount = 0;

    const client = {
      async rpc(contract: { name?: string }, input: unknown) {
        if (contract?.name === readContract.name) {
          return {
            status: "ready",
            revision: currentRev,
            values: structuredClone(currentValues),
          };
        }
        if (contract?.name === writeContract.name) {
          const payload = input as { revision: string; values: TeamSettingsValues };
          if (payload.revision !== currentRev) {
            return { status: "conflict", revision: currentRev };
          }
          writeCount += 1;
          currentRev = `rev-v019-${writeCount}`;
          currentValues = structuredClone(payload.values);
          return {
            status: "saved",
            revision: currentRev,
            values: structuredClone(currentValues),
          };
        }
        throw new Error("Unexpected RPC");
      },
    } as unknown as PluginClientContext;

    const unbind = bindSettingsStore(client);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      // 1. Enable Swarm -> autoDispatch=true & peerWake=true persisted with fresh timer
      const enabledOk = await patchTeamSettings((cur) => ({
        swarmMode: buildSwarmModeTogglePatch(cur.swarmMode, true, {
          durationHours: 6,
          nowMs,
        }),
      }));
      assert.equal(enabledOk, true);
      const afterEnable = getSettingsStoreSnapshot().values.swarmMode;
      assert.ok(afterEnable);
      assert.equal(afterEnable.enabled, true);
      assert.equal(afterEnable.autoDispatch, true);
      assert.equal(afterEnable.peerWake, true);
      assert.equal(afterEnable.activatedAt, nowMs);
      assert.equal(afterEnable.expiresAt, nowMs + 6 * 3_600_000);

      // 2. Toggle autoDispatch=false & peerWake=false -> timer MUST NOT reset
      const patchOk = await patchTeamSettings((cur) => ({
        swarmMode: applySwarmModePatch(
          cur.swarmMode,
          { autoDispatch: false, peerWake: false },
          nowMs + 120_000,
        ),
      }));
      assert.equal(patchOk, true);
      const afterPatch = getSettingsStoreSnapshot().values.swarmMode;
      assert.ok(afterPatch);
      assert.equal(afterPatch.autoDispatch, false);
      assert.equal(afterPatch.peerWake, false);
      assert.equal(afterPatch.activatedAt, nowMs);
      assert.equal(afterPatch.expiresAt, nowMs + 6 * 3_600_000);

      // 3. Offline downgrade strips autoDispatch & peerWake cleanly while preserving v9 envelope
      const downgraded = downgradeTeamSettingsV019ToV018({
        version: 9,
        values: getSettingsStoreSnapshot().values,
      }) as { version: number; values: { swarmMode: Record<string, unknown> } };
      assert.equal(downgraded.version, 9);
      assert.equal(Object.hasOwn(downgraded.values.swarmMode, "autoDispatch"), false);
      assert.equal(Object.hasOwn(downgraded.values.swarmMode, "peerWake"), false);
      assert.equal(downgraded.values.swarmMode.enabled, true);
    } finally {
      unbind();
    }
  });

  it("v0.21.0 Wave 2B: persists dispatchStyle across conflict replay, preserves active timer, rolls back on failure, and supports v021->v020 downgrade", async () => {
    const {
      applySwarmModePatch,
      buildSwarmModeTogglePatch,
      downgradeTeamSettingsV021ToV020,
    } = await import("../../shared/swarm-mode.ts");

    const nowMs = 1_770_500_000_000;
    const readContract = settingsRpc(teamSettings.id).read;
    const writeContract = settingsRpc(teamSettings.id).write;

    let currentRev = "rev-v021-0";
    let currentValues = structuredClone(DEFAULT_TEAM_SETTINGS);
    let writeCount = 0;
    let injectNextConflict = false;
    let failNextWrite = false;

    const client = {
      async rpc(contract: { name?: string }, input: unknown) {
        if (contract?.name === readContract.name) {
          return {
            status: "ready",
            revision: currentRev,
            values: structuredClone(currentValues),
          };
        }
        if (contract?.name === writeContract.name) {
          const payload = input as { revision: string; values: TeamSettingsValues };
          if (failNextWrite) {
            failNextWrite = false;
            return { status: "error", error: "simulated write failure" };
          }
          if (injectNextConflict) {
            injectNextConflict = false;
            // Concurrent server edit bumped revision and updated maxDepth to 1 before our write landed
            currentRev = "rev-v021-concurrent";
            currentValues = {
              ...currentValues,
              swarmMode: applySwarmModePatch(
                currentValues.swarmMode,
                { maxDepth: 1 },
                nowMs + 30_000,
              ),
            };
            return { status: "conflict", revision: currentRev };
          }
          if (payload.revision !== currentRev) {
            return { status: "conflict", revision: currentRev };
          }
          writeCount += 1;
          currentRev = `rev-v021-${writeCount}`;
          currentValues = structuredClone(payload.values);
          return {
            status: "saved",
            revision: currentRev,
            values: structuredClone(currentValues),
          };
        }
        throw new Error("Unexpected RPC");
      },
    } as unknown as PluginClientContext;

    const unbind = bindSettingsStore(client);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      // 1. Enable Swarm -> default dispatchStyle omitted/balanced with fresh 6h window
      const enabledOk = await patchTeamSettings((cur) => ({
        swarmMode: buildSwarmModeTogglePatch(cur.swarmMode, true, {
          durationHours: 6,
          concurrencyMode: "target",
          targetConcurrency: 128,
          nowMs,
        }),
      }));
      assert.equal(enabledOk, true);
      const afterEnable = getSettingsStoreSnapshot().values.swarmMode;
      assert.ok(afterEnable);
      assert.equal(afterEnable.activatedAt, nowMs);
      assert.equal(afterEnable.expiresAt, nowMs + 6 * 3_600_000);

      // 2. Switch dispatchStyle -> aggressive while hitting a revision conflict -> replays cleanly on latest server state
      injectNextConflict = true;
      const conflictReplayOk = await patchTeamSettings((cur) => ({
        swarmMode: applySwarmModePatch(
          cur.swarmMode,
          { dispatchStyle: "aggressive" },
          nowMs + 120_000,
        ),
      }));
      assert.equal(conflictReplayOk, true);
      const afterReplay = getSettingsStoreSnapshot().values.swarmMode;
      assert.ok(afterReplay);
      assert.equal(afterReplay.dispatchStyle, "aggressive");
      assert.equal(afterReplay.maxDepth, 1, "concurrent server change must be preserved on conflict replay");
      assert.equal(afterReplay.activatedAt, nowMs, "dispatchStyle switch must not reset activatedAt");
      assert.equal(afterReplay.expiresAt, nowMs + 6 * 3_600_000, "dispatchStyle switch must not reset expiresAt");

      // 3. Failed write leaves confirmed store snapshot unchanged (rollback)
      failNextWrite = true;
      const failedOk = await patchTeamSettings((cur) => ({
        swarmMode: applySwarmModePatch(
          cur.swarmMode,
          { dispatchStyle: "balanced" },
          nowMs + 180_000,
        ),
      }));
      assert.equal(failedOk, false);
      assert.equal(getSettingsStoreSnapshot().values.swarmMode?.dispatchStyle, "aggressive");

      // 4. Offline downgrade strips dispatchStyle while preserving v9 envelope and other fields
      const downgraded = downgradeTeamSettingsV021ToV020({
        version: 9,
        values: getSettingsStoreSnapshot().values,
      }) as { version: number; values: { swarmMode: Record<string, unknown> } };
      assert.equal(downgraded.version, 9);
      assert.equal(Object.hasOwn(downgraded.values.swarmMode, "dispatchStyle"), false);
      assert.equal(downgraded.values.swarmMode.targetConcurrency, 128);
      assert.equal(downgraded.values.swarmMode.maxDepth, 1);
    } finally {
      unbind();
    }
  });
});
