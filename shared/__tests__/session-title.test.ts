import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionTitleManagementSummarySchema, setSessionTitleManagementRpc } from "../contracts.ts";
import {
  MAX_SESSION_TITLE_CHARS, normalizeStoredSessionTitle, parseManagedSessionTitle, resolveSessionTitleManagementState,
  sanitizeCommanderSessionTitle,
} from "../session-title.ts";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, DEFAULT_TEAM_SETTINGS, METADATA_KEYS, parseTeamSettings,
  SETTINGS_VERSION, teamSettingsSchema,
} from "../settings.ts";

const key = METADATA_KEYS.managedTitle;
const agentId = "commander";
const record = { version: 1, agentId, managedTitle: "会话标题", updatedAt: "2026-12-19T00:00:00Z" };

test("Commander renaming defaults off in v10 and never changes team or member sync fingerprints", () => {
  assert.equal(SETTINGS_VERSION, 10);
  assert.equal(DEFAULT_TEAM_SETTINGS.allowCommanderSessionRename, false);
  assert.equal(teamSettingsSchema.safeParse({ allowCommanderSessionRename: "true" }).success, false);
  const enabled = parseTeamSettings({ ...DEFAULT_TEAM_SETTINGS, allowCommanderSessionRename: true });
  assert.equal(enabled.allowCommanderSessionRename, true);
  assert.equal(computeTeamSyncFingerprint(enabled), computeTeamSyncFingerprint(DEFAULT_TEAM_SETTINGS));
  assert.deepEqual(enabled.presets[0].members.map(computeMemberConfigFingerprint),
    DEFAULT_TEAM_SETTINGS.presets[0].members.map(computeMemberConfigFingerprint));
});

test("managed title metadata is versioned, bounded and bound to a single session", () => {
  assert.equal(key, "paseo-team-manager.managedTitle");
  const metadata = { [key]: { ...record, agentId: " commander ", updatedAt: " " + record.updatedAt, other: 1 } };
  assert.deepEqual(parseManagedSessionTitle(metadata, agentId), record);
  assert.equal(parseManagedSessionTitle(metadata, "other"), null);
  for (const invalid of [
    null, [], "title", { ...record, version: 2 }, { ...record, agentId: "" }, { ...record, agentId: "a".repeat(129) },
    { ...record, managedTitle: "x".repeat(201) }, { ...record, managedTitle: undefined },
    { ...record, updatedAt: " " }, { ...record, updatedAt: "x".repeat(65) },
    { ...record, disabled: "false" }, { ...record, origin: "workspace" },
  ]) {
    assert.equal(parseManagedSessionTitle({ [key]: invalid }, agentId), null);
    assert.equal(resolveSessionTitleManagementState("会话标题", { [key]: invalid }, agentId).status, "disabled");
  }
});

test("global authorization covers sessions without a baseline and yields to explicit opt-outs", () => {
  const inherited = { allowByDefault: true };
  for (const metadata of [undefined, { [key]: null }, { [key]: { ...record, agentId: "other", disabled: true } }]) {
    assert.deepEqual(resolveSessionTitleManagementState(" A ", metadata, agentId, inherited),
      { status: "active", currentTitle: "A", managedTitle: null });
  }
  const disabled = { [key]: { ...record, disabled: true, origin: "session" } };
  for (const allowByDefault of [true, false]) {
    assert.deepEqual(resolveSessionTitleManagementState(" A ", disabled, agentId, { allowByDefault }),
      { status: "disabled", currentTitle: "A", managedTitle: null });
  }
});

test("only inherited baselines are suspended by turning off the global setting", () => {
  for (const origin of [undefined, "session", "global"]) {
    const metadata = { [key]: origin ? { ...record, origin, disabled: false } : record };
    for (const allowByDefault of [true, false]) {
      const disabled = origin === "global" && !allowByDefault;
      const state = (title: string) => resolveSessionTitleManagementState(title, metadata, agentId, { allowByDefault });
      assert.equal(state(record.managedTitle).status, disabled ? "disabled" : "active");
      assert.deepEqual(state("手动标题"), {
        status: disabled ? "disabled" : "paused_external", currentTitle: "手动标题", managedTitle: record.managedTitle,
      });
    }
  }
});

test("only a matching title baseline is active, including an explicitly authorized untitled session", () => {
  for (const input of [null, undefined, 1, {}, "", " \t\n "]) assert.equal(normalizeStoredSessionTitle(input), null);
  assert.equal(normalizeStoredSessionTitle("   保留  间隔 \t"), "保留  间隔");
  assert.deepEqual(resolveSessionTitleManagementState(" A ", undefined, agentId),
    { status: "disabled", currentTitle: "A", managedTitle: null });
  const state = (title: unknown, managedTitle: string | null) =>
    resolveSessionTitleManagementState(title, { [key]: { ...record, managedTitle } }, agentId);
  assert.deepEqual(state(" A ", " A"), { status: "active", currentTitle: "A", managedTitle: "A" });
  assert.deepEqual(state("   ", null), { status: "active", currentTitle: null, managedTitle: null });
  assert.deepEqual(state(null, " A "), { status: "paused_external", currentTitle: null, managedTitle: "A" });
  assert.equal(state("A", null).status, "paused_external");
  assert.equal(state("A B", "A  B").status, "paused_external");
});

test("sanitizer folds line breaks and whitespace, blocking control characters and historical role prefixes", () => {
  assert.deepEqual(sanitizeCommanderSessionTitle("  标题 \r\n  内容\t\u3000 项目  "), { ok: true, title: "标题 内容 项目" });
  for (const value of [undefined, 1, {}, "", "\r\n\t  ", "[backend] 任务", "\n[advisor] 任务", "[Handoff] 项目",
    "[frontend#2] 任务", "[QA/child] 任务", "[qa: 测试] 测试"]) {
    assert.equal(sanitizeCommanderSessionTitle(value).ok, false);
  }
  for (const [start, end] of [[0, 31], [127, 127], [0x200b, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069], [0xfeff, 0xfeff]]) {
    for (let code = start; code <= end; ++code) {
      if (![9, 10, 13].includes(code)) assert.equal(sanitizeCommanderSessionTitle(String.fromCharCode(code) + "内容").ok, false);
    }
  }
});

test("sanitizer enforces the UTF-16 unit boundary without truncating", () => {
  assert.equal(MAX_SESSION_TITLE_CHARS, 200);
  const title = "😀".repeat(100);
  assert.deepEqual(sanitizeCommanderSessionTitle(title), { ok: true, title });
  const over = sanitizeCommanderSessionTitle(title + "a");
  assert.ok(!over.ok && over.reason === "title-too-long" && over.message);
});

test("title authorization contract is strict and has no user-supplied title or force field", () => {
  assert.equal(setSessionTitleManagementRpc.name, "team.set_session_title_management");
  const { input, output } = setSessionTitleManagementRpc;
  assert.deepEqual(input.parse({ agentId: " commander ", enabled: false }), { agentId, enabled: false });
  for (const extra of [{ agentId: " " }, { enabled: "true" }, { force: true }, { title: "A" }, { workspaceId: "ws" }]) {
    assert.equal(input.safeParse({ agentId, enabled: true, ...extra }).success, false);
  }
  const state = { status: "paused_external", managedTitle: "A", currentTitle: "B", capabilityAvailable: true };
  assert.ok(SessionTitleManagementSummarySchema.safeParse({ ...state, capabilityReason: null }).success);
  assert.ok(!SessionTitleManagementSummarySchema.safeParse({ ...state, capabilityReason: null, status: "paused" }).success);
  assert.ok(output.safeParse({ ...state, ok: true, reloaded: false, reloadRequired: true, error: null }).success);
});
