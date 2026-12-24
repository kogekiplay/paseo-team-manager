import { z } from "zod";

export const FrameHealthStateSchema = z.enum([
  "privacy_masked", "screen_permission_missing", "empty_capture", "target_unbound",
  "dark_ui", "static_frame", "stream_interrupted", "unknown",
]);
export type FrameHealthState = z.infer<typeof FrameHealthStateSchema>;
export const FrameHealthSchema = z.strictObject({
  state: FrameHealthStateSchema,
  certainty: z.enum(["verified", "unknown"]),
  source: z.enum(["mask", "protected-window", "permission", "target", "capture", "structure", "sequence", "stream", "unknown"]),
  affectsAssertion: z.boolean(),
  canDisablePrivacyMask: z.literal(false),
});
export type FrameHealth = z.infer<typeof FrameHealthSchema>;

export interface FrameHealthSignal {
  trustedMask?: boolean;
  protectedWindowVisible?: boolean;
  maskMatchesWindow?: boolean;
  coversAssertion?: boolean;
  screenRecording?: "granted" | "denied" | "unknown";
  permissionFresh?: boolean;
  recentRealFrame?: boolean;
  targetBound?: boolean;
  image?: "valid" | "empty" | "corrupt" | "[image]";
  blackRegion?: boolean;
  darkContent?: boolean;
  controlsVisible?: boolean;
  structureVisible?: boolean;
  previousSeq?: number;
  frameSeq?: number;
  contentStable?: boolean;
  connected?: boolean;
  held?: boolean;
  deadlineExceeded?: boolean;
}

export function classifyFrameHealth(signal: FrameHealthSignal): FrameHealth {
  const result = (state: FrameHealthState, source: FrameHealth["source"], affectsAssertion = true): FrameHealth => ({
    state, source, affectsAssertion, canDisablePrivacyMask: false,
    certainty: state === "unknown" ? "unknown" : "verified",
  });
  if (signal.targetBound === false) return result("target_unbound", "target");
  if (signal.held || signal.connected === false || signal.deadlineExceeded) return result("stream_interrupted", "stream");
  if (signal.screenRecording === "denied" && signal.permissionFresh && !signal.recentRealFrame && signal.image !== "valid") {
    return result("screen_permission_missing", "permission");
  }
  if (signal.trustedMask) return result("privacy_masked", "mask", signal.coversAssertion !== false);
  if (signal.image === "empty" || signal.image === "corrupt") return result("empty_capture", "capture");
  if (signal.image === "valid" && signal.protectedWindowVisible && signal.maskMatchesWindow && signal.blackRegion) {
    return result("privacy_masked", "protected-window", signal.coversAssertion !== false);
  }
  if (signal.targetBound && signal.image === "valid") {
    if ((signal.darkContent || signal.blackRegion) && (signal.controlsVisible || signal.structureVisible)) {
      return result("dark_ui", "structure", false);
    }
    const { previousSeq, frameSeq } = signal;
    if (signal.connected && signal.contentStable && previousSeq !== undefined && frameSeq !== undefined &&
        Number.isSafeInteger(previousSeq) && previousSeq >= 0 && Number.isSafeInteger(frameSeq) && frameSeq > previousSeq) {
      return result("static_frame", "sequence", false);
    }
    if (!signal.blackRegion && !signal.darkContent) return result("unknown", "unknown", false);
  }
  return result("unknown", "unknown");
}
