import type { PluginTheme } from "@getpaseo/plugin";
import type { TextStyle } from "react-native";
import { parseCssColor, type RgbaColor } from "./team-state.ts";

type Colors = PluginTheme["colors"];
/** The colors that lie under a text, from the bottom up. All but the first may be tints. */
type Background = readonly string[];
/** Every place where the text is shown. */
type Backgrounds = readonly [Background, ...Background[]];

/** What WCAG asks of small text. */
const MIN_TEXT_CONTRAST = 4.5;

const MARKS = {
  bold: { fontWeight: "700" },
  underline: { textDecorationLine: "underline" },
} as const satisfies Record<string, TextStyle>;

function paintOver(
  under: RgbaColor,
  [red, green, blue, alpha]: RgbaColor,
): RgbaColor {
  const mix = (over: number, below: number) =>
    over * alpha + below * (1 - alpha);
  return [mix(red, under[0]), mix(green, under[1]), mix(blue, under[2]), 1];
}

function getLuminance(color: RgbaColor): number {
  const [red, green, blue] = color.map((channel) => {
    const share = channel / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** False as well if one of the colors is unknown. */
function isReadable(textColor: string, background: Background): boolean {
  const text = parseCssColor(textColor);
  const [bottom, ...tints] = background.map(parseCssColor);
  if (!text || !bottom || bottom[3] < 1) return false;
  let surface = bottom;
  for (const tint of tints) {
    if (!tint) return false;
    surface = paintOver(surface, tint);
  }
  const [darker, lighter] = [surface, paintOver(surface, text)]
    .map(getLuminance)
    .sort((a, b) => a - b);
  // As contrast is usually given, so that 4.496 passes for 4.5.
  const contrast = Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
  return contrast >= MIN_TEXT_CONTRAST;
}

/**
 * The accent color is made for buttons and icons, and many dark themes have one that is too dim
 * for text. Returns the normal text color where it can't be read.
 */
export function getAccentTextColor(
  colors: Colors,
  ...backgrounds: Backgrounds
): string {
  return backgrounds.every((background) => isReadable(colors.accent, background))
    ? colors.accent
    : colors.foreground;
}

/** For a text that only the accent color sets apart. Where that can't be read, `mark` does so. */
export function getMarkedTextStyle(
  colors: Colors,
  mark: keyof typeof MARKS,
  ...backgrounds: Backgrounds
): Pick<TextStyle, "color" | "fontWeight" | "textDecorationLine"> {
  const color = getAccentTextColor(colors, ...backgrounds);
  return color === colors.accent ? { color } : { color, ...MARKS[mark] };
}

/** For a text in the color of a state. Only the accent color is ever replaced. */
export function getToneTextColor(
  colors: Colors,
  tone: string,
  ...backgrounds: Backgrounds
): string {
  return tone === colors.accent
    ? getAccentTextColor(colors, ...backgrounds)
    : tone;
}
