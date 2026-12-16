import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DesktopQaObservedTasksSchema, DesktopQaPreflightSchema, DesktopQaReportSchema, DesktopQaRetrySchema,
  DesktopQaScenarioSchema, FreefallCapabilitiesSchema, resolveFreefallRoleTier, validateDesktopQaPreflight,
} from "../shared/freefall-qa.ts";
import { readLabelValue, resolveEffectiveTeamConfig, resolveSubagentRoleId } from "../shared/policy.ts";
import { METADATA_KEYS, PARENT_AGENT_ID_LABEL, type TeamSettingsValues } from "../shared/settings.ts";
import type { DesktopQaCoordinator } from "./desktop-qa-lock.ts";

const id = z.string().trim().min(1);
const leaseToken = id;
const taskId = z.int().positive();
const singleStep = z.strictObject({
  purpose: z.enum(["diagnose", "user-request"]), scenario: DesktopQaScenarioSchema, preflight: DesktopQaPreflightSchema,
}).optional();

// MCP clients can lose nested properties under a top-level oneOf. Publish one object and validate the action below.
const desktopQaInput = z.strictObject({
  action: z.enum(["acquire", "status", "renew", "prepare_submit", "bind_task", "check_stop", "release"]),
  scenarioId: id.optional(),
  turnId: id.optional(),
  leaseToken: leaseToken.optional(),
  singleStep,
  scenario: DesktopQaScenarioSchema.optional(),
  capabilities: FreefallCapabilitiesSchema.optional(),
  preflight: DesktopQaPreflightSchema.optional(),
  retry: DesktopQaRetrySchema.optional(),
  taskId: taskId.optional(),
  observedTasks: DesktopQaObservedTasksSchema.optional(),
  userTakeover: z.boolean().optional(),
  reason: id.optional(),
  externalTaskStillRunning: z.boolean().optional(),
  report: DesktopQaReportSchema.optional(),
});

const desktopQaActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("acquire"), scenarioId: id, turnId: id.optional() }),
  z.strictObject({ action: z.literal("status"), singleStep }),
  z.strictObject({ action: z.literal("renew"), leaseToken }),
  z.strictObject({
    action: z.literal("prepare_submit"), leaseToken, scenario: DesktopQaScenarioSchema,
    capabilities: FreefallCapabilitiesSchema, preflight: DesktopQaPreflightSchema, retry: DesktopQaRetrySchema.optional(),
  }),
  z.strictObject({ action: z.literal("bind_task"), leaseToken, taskId }),
  z.strictObject({
    action: z.literal("check_stop"), leaseToken, observedTasks: DesktopQaObservedTasksSchema, userTakeover: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("release"), leaseToken: leaseToken.optional(), reason: id.optional(),
    externalTaskStillRunning: z.boolean().optional(), report: DesktopQaReportSchema.optional(),
  }),
]);

function result(value: object) {
  return {
    text: JSON.stringify(value), structuredContent: value,
    ...("status" in value && value.status === "blocked" ? { isError: true } : {}),
  };
}
const reject = (reason: string) => result({ status: "blocked", reason });

function invalidInput(error: z.ZodError) {
  const issues = error.issues.slice(0, 5).map((issue) => {
    // Strict objects report arbitrary user-supplied keys in their default message. Only echo declared names.
    const location = issue.path.map((part, index) => typeof part === "number"
      ? `[${part}]` : `${index ? "." : ""}${String(part)}`).join("");
    if (issue.code === "unrecognized_keys") {
      const known = !location && issue.keys.find((key) => Object.hasOwn(desktopQaInput.shape, key));
      return { path: known || location || "$", message: "Unexpected field for this action." };
    }
    return { path: location || "$", message: issue.message.slice(0, 120) };
  });
  return result({ status: "blocked", reason: "invalid-input", issues });
}

export function createDesktopQaLockTool(getSettings: () => TeamSettingsValues, homeDir: string, coordinator: DesktopQaCoordinator) {
  return defineAgentTool({
    name: "team_desktop_qa_lock",
    title: "同机桌面验收锁",
    description: "仅 QA 使用。FIFO 申请桌面，准备一次完整场景、绑定 task_id、核验取消资格、续租和释放。只传脱敏状态与证据，禁止传截图。时间为 Unix 毫秒。",
    input: desktopQaInput,
    async execute(raw, { agent, paseo, signal }) {
      const settings = getSettings();
      if (!settings.enabled || !settings.enableFreefallMcp) return reject("desktop-qa-disabled");
      const parsed = desktopQaActionSchema.safeParse(raw);
      if (!parsed.success) return invalidInput(parsed.error);
      const input = parsed.data;
      const ownerAgentId = agent.id;
      const turn = coordinator.currentTurn(ownerAgentId);
      const refresh = async () => (await paseo.agents.ref(ownerAgentId).refresh())?.agent ?? null;
      const current = await refresh().catch(() => null);
      const latest = getSettings();
      if (!latest.enabled || !latest.enableFreefallMcp) return reject("desktop-qa-disabled");
      if (signal?.aborted || turn !== coordinator.currentTurn(ownerAgentId)) return reject("turn-ended");
      if (!current || current.id !== ownerAgentId || current.background || agent.background || current.archivedAt ||
          current.status === "closed" || current.metadata?.[METADATA_KEYS.teamEnabled] === false) return reject("inactive-agent");
      const { labels } = current;
      const metadata = current.metadata ?? agent.metadata;
      const parentAgentId = readLabelValue(labels, PARENT_AGENT_ID_LABEL) ?? agent.parentAgentId;
      const roleId = resolveSubagentRoleId({ labels, metadata });
      if (!parentAgentId || !roleId || resolveFreefallRoleTier(roleId) !== "operator") return reject("operator-required");
      if (!resolveEffectiveTeamConfig({ ...current, metadata, settings: latest, homeDir }).enabled) {
        const parent = await paseo.agents.ref(parentAgentId).refresh().catch(() => null);
        const settings = getSettings();
        if (!settings.enableFreefallMcp || !parent?.agent ||
            !resolveEffectiveTeamConfig({ ...parent.agent, settings, homeDir }).enabled) return reject("desktop-qa-disabled");
        if (signal?.aborted || turn !== coordinator.currentTurn(ownerAgentId)) return reject("turn-ended");
      }
      if (input.action === "acquire") {
        if (turn !== undefined && input.turnId !== undefined && turn !== input.turnId) return reject("turn-mismatch");
        return result(coordinator.acquire({
          ownerAgentId, parentAgentId, workspaceId: agent.workspaceId, refresh,
          scenarioId: input.scenarioId, turnId: turn === undefined ? input.turnId ?? null : turn,
        }));
      }
      if (input.action === "release") return result(coordinator.release({ ...input, ownerAgentId, turnId: turn }));
      const status = coordinator.status(ownerAgentId);
      if (status.status !== "held") return input.action === "status" ? result(status) : reject("invalid-lease");
      const { leaseToken, generation, scenarioId, turnId } = status;
      const identity = { ownerAgentId, leaseToken, generation, scenarioId, turnId };
      if (turn !== undefined && turnId !== turn) return reject("turn-mismatch");
      if (input.action === "status") {
        if (!input.singleStep) return result(status);
        const { purpose, scenario, preflight } = input.singleStep;
        const actAllowed = coordinator.checkAct(identity, preflight, purpose) &&
          scenario.scenarioId === scenarioId && validateDesktopQaPreflight(scenario, preflight).ready;
        return result({ ...coordinator.status(ownerAgentId), actAllowed });
      }
      if (leaseToken !== input.leaseToken) return reject("invalid-lease");
      switch (input.action) {
        case "renew": return result(coordinator.renew(identity));
        case "prepare_submit": return result(coordinator.prepareSubmit({ ...identity, ...input }));
        case "bind_task": return result(coordinator.bindTask({ ...identity, taskId: input.taskId }));
        case "check_stop": return result(coordinator.checkStop({ ...identity, ...input }));
      }
    },
  });
}
