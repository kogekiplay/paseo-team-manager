// Pure platform & runtime compatibility helpers shared across Electron web,
// Paseo GPUI native desktop (macOS/Linux/Windows), and iOS/Android mobile.
// Intentionally free of `react` / `react-native` imports so unit tests can
// import these helpers directly.

const DESKTOP_SPLIT_PLATFORMS: ReadonlySet<string> = new Set([
  "web",
  "macos",
  "linux",
  "windows",
]);

/**
 * Identifies desktop platforms capable of side-by-side split panes
 * (Electron web plus GPUI native macOS/Linux/Windows), excluding mobile
 * platforms (`ios` / `android`) and empty/unknown values.
 */
export function isDesktopSplitPlatform(
  platformOs: string | null | undefined,
): boolean {
  return (
    typeof platformOs === "string" && DESKTOP_SPLIT_PLATFORMS.has(platformOs)
  );
}

/**
 * Resolves a monospace font family compatible with Apple CoreText (iOS and
 * macOS GPUI, where `layout.platform` may still report `"web"` while
 * `Platform.OS === "macos"`) as well as Electron web, Windows/Linux GPUI, and
 * Android.
 */
export function resolveMonospaceFontFamily(
  layoutPlatform?: string | null,
  platformOs?: string | null,
): "Menlo" | "monospace" {
  if (
    platformOs === "ios" ||
    platformOs === "macos" ||
    layoutPlatform === "ios" ||
    layoutPlatform === "macos"
  ) {
    return "Menlo";
  }
  return "monospace";
}

/**
 * Clamps a font scale returned by `PixelRatio.getFontScale()` into `(0, 1]`,
 * falling back safely to `1` when GPUI or a test stub returns `0`, negative,
 * `NaN`, non-finite, or missing values.
 */
export function clampSafeFontScale(
  rawScale: number | null | undefined,
): number {
  if (
    typeof rawScale === "number" &&
    Number.isFinite(rawScale) &&
    rawScale > 0
  ) {
    return Math.min(1, rawScale);
  }
  return 1;
}
