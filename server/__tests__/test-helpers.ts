import type { AgentToolContext, PluginHookRequests } from "@getpaseo/plugin/server";

export const notifications: AgentToolContext["notifications"] = {
  async send() { throw new Error("Unexpected notification"); },
};
export const capabilities: PluginHookRequests["agent.open.before"]["capabilities"] = {
  tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true,
};
export const createScope = { workspaceId: null } satisfies Pick<PluginHookRequests["agent.create.before"], "workspaceId">;

export function agentMessageItem(messageId: string, senderId: string, serverId?: string, text = "Continue") {
  return {
    type: "tool_call", name: "agent_message", status: "completed", callId: "paseo-agent-message:" + messageId,
    agentMessage: { event: "message", sender: { id: senderId, ...(serverId && { serverId }) }, text },
    detail: { type: "plain_text", text, icon: "bot" }, error: null,
  } as const;
}

export function commanderSnapshot(id: string, cwd = "/tmp", workspaceId = "workspace") {
  return { id, cwd, workspaceId, provider: "codex", labels: {}, metadata: {}, status: "running" as const,
    background: false, title: null, parentAgentId: null };
}
