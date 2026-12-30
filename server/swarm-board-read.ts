import type { WorkspaceSwarmTaskSummary } from "../shared/contracts.ts";
import { isShortenedSwarmText, type SwarmBoard, type SwarmClaim, type SwarmMessageKind, type SwarmTask } from "../shared/swarm-board.ts";
import { sanitizeSwarmReadableMessage, swarmUtf8ByteLength } from "../shared/swarm-plan.ts";

export function evidenceNotice(task: SwarmTask) {
  if (isShortenedSwarmText(task.evidence)) return { evidenceTruncated: true, evidenceHint: "交付证据原文已缩短。" };
}

export function taskIndexEntry(task: SwarmTask, summary: WorkspaceSwarmTaskSummary, claims: readonly SwarmClaim[]) {
  const { taskId, roleId, title, status, version, updatedAtMs, ownerAgentId, dependsOn, integrationStatus, waitingOn } = summary;
  const owners = task.slots ? claims.filter(claim => claim.taskId === taskId).map(claim => claim.agentId) : [];
  return {
    taskId, roleId, title, status, version, attempt: task.attempt, updatedAtMs,
    ...evidenceNotice(task),
    ...(ownerAgentId && { ownerAgentId }),
    ...(owners.length && { ownerAgentIds: owners }),
    ...(dependsOn.length && { dependsOn }),
    ...(waitingOn && { waitingOn }),
    ...(task.blocker && { blocker: task.blocker }),
    ...(task.progressNote && { progressNote: sanitizeSwarmReadableMessage(task.progressNote, 80) }),
    ...(integrationStatus !== "none" && { integrationStatus }),
  };
}

export function claimDetails(claim: SwarmClaim, task?: SwarmTask): SwarmClaim {
  return {
    ...claim,
    progressNote: claim.progressNote === task?.progressNote ? null : claim.progressNote,
    evidence: claim.evidence === task?.evidence ? null : claim.evidence,
  };
}

type DependencyMessage = {
  kind: Exclude<SwarmMessageKind, "mention">;
  revision: number;
  body?: string;
  contractKey?: string;
  contractVersion?: number;
};

const dependencyBytes = 12 * 1024;
const evidenceBytes = 24 * 1024;

function evidencePrefix(text: string, bytes: number) {
  let end = 0;
  for (const char of text) {
    bytes -= Buffer.byteLength(char);
    if (bytes < 0) break;
    end += char.length;
  }
  return text.slice(0, end);
}

// This is a separate projection for the current assignment. It grants no
// access to the dependency's task details, directed mentions or event stream.
export function taskDependencies(board: Pick<SwarmBoard, "tasks" | "messages" | "contracts">, own: SwarmTask,
  pageContracts: SwarmBoard["contracts"]) {
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const dependencies = own.dependsOn.flatMap(id => {
    const task = tasks.get(id);
    if (!task) return [];
    const { taskId, title, status, integrationStatus, branchName, evidence } = task;
    return [{
      taskId, title: sanitizeSwarmReadableMessage(title, 160), status, integrationStatus,
      branchName: branchName ?? null, evidence: evidence && sanitizeSwarmReadableMessage(evidence, evidence.length),
      ...evidenceNotice(task),
      messages: [] as DependencyMessage[], omittedOlderMessages: 0,
    }];
  });
  const byId = new Map(dependencies.map(row => [row.taskId, row]));
  const entries: { taskId: string; message: DependencyMessage }[] = [];
  for (const { taskId, kind, revision, body } of board.messages) {
    if (!taskId || !byId.has(taskId) || kind === "mention" || kind === "contract") continue;
    entries.push({ taskId, message: { kind, revision, body } });
  }
  // The message ring stores only the beginning of a contract and may have
  // already evicted it. Use the full version exactly once.
  for (const contract of board.contracts) {
    const { taskId, contractKey, version, revision, body } = contract;
    if (!taskId || !byId.has(taskId)) continue;
    entries.push({ taskId, message: { kind: "contract", revision, contractKey, contractVersion: version,
      ...(!pageContracts.includes(contract) && { body }) } });
  }
  // Reserve room for the omission counters to grow beyond a single digit.
  const metadataBytes = swarmUtf8ByteLength(JSON.stringify(dependencies)) + 3 * dependencies.length;
  let remaining = dependencyBytes - metadataBytes;
  for (const { taskId, message } of entries.sort((a, b) => b.message.revision - a.message.revision)) {
    const row = byId.get(taskId)!;
    if (remaining >= 0) {
      if (message.body) message.body = sanitizeSwarmReadableMessage(message.body, message.body.length);
      remaining -= swarmUtf8ByteLength(JSON.stringify(message)) + 1;
    }
    if (remaining < 0) row.omittedOlderMessages++;
    else row.messages.unshift(message);
  }
  // The handoff takes priority over the normal message budget. Keep short
  // evidence whole before sharing the remainder among longer submissions.
  const sizes = dependencies.map(row => Buffer.byteLength(row.evidence ?? "")).sort((a, b) => a - b);
  let available = evidenceBytes;
  for (const [index, bytes] of sizes.entries()) {
    const share = Math.floor(available / (sizes.length - index));
    if (bytes > share) {
      return dependencies.map(row => {
        if (!row.evidence || Buffer.byteLength(row.evidence) <= share) return row;
        return { ...row, evidence: evidencePrefix(row.evidence, share), evidenceTruncated: true,
          evidenceHint: row.evidenceHint ?? "使用 read 并传入该依赖的 taskId 查看完整交付证据。" };
      });
    }
    available -= bytes;
  }
  return dependencies;
}
