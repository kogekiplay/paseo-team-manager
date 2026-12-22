import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type HostPaseoApi = PluginHandlerContext["paseo"];
export type HostAgent = Awaited<ReturnType<HostPaseoApi["agents"]["list"]>>["entries"][number]["agent"] & { parentAgentId?: string | null };
export type HostAgentListOptions = NonNullable<Parameters<HostPaseoApi["agents"]["list"]>[0]>;
export type HostProviderSnapshotResult = Awaited<ReturnType<HostPaseoApi["providers"]["snapshot"]>>;
export type HostProviderControlsInput = Parameters<HostPaseoApi["providers"]["listControls"]>[0];
export type HostAgentQueue = ReturnType<HostPaseoApi["agents"]["ref"]>["queue"];
export type HostAgentQueueState = Awaited<ReturnType<HostAgentQueue["list"]>>;
