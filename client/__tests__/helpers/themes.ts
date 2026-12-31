// The themes that Paseo 0.23 comes with, and the texts that a mounted view shows in them.
import assert from "node:assert/strict";
import type { VChild } from "./renderer.ts";

const DARK_STATUS_COLORS = {
  statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b",
};
const PASEO_COLORS = {
  light: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  dark: {
    surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A",
    foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#20744A", accentForeground: "#ffffff",
    ...DARK_STATUS_COLORS,
  },
  claude: {
    surface0: "#1f1f1e", surface1: "#262523", surface2: "#2f2d2b", border: "#2f2d2b",
    foreground: "#fafafa", foregroundMuted: "#ada9a5", accent: "#d97757", accentForeground: "#ffffff",
    ...DARK_STATUS_COLORS,
  },
};

export type PaseoThemeName = keyof typeof PASEO_COLORS;
export type PaseoTheme = ReturnType<typeof createPaseoTheme>;

export function createPaseoTheme(name: PaseoThemeName) {
  return { colors: { ...PASEO_COLORS[name] } };
}

type Style = Readonly<Record<string, unknown>>;
type Rgb = readonly number[];

function readStyle(style: unknown): Style {
  if (typeof style === "function") return readStyle(style({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(readStyle));
  return (style || {}) as Style;
}

/** The color that is seen when one is painted over another. */
function paint(color: unknown, under: Rgb): Rgb {
  const [, digits] = /^#((?:[\da-f]{2}){3,4})$/i.exec(String(color)) ?? [];
  assert.ok(digits, `Unexpected color: ${color}`);
  const [red, green, blue, alpha = 255] = digits.match(/../g)!.map(pair => parseInt(pair, 16));
  return [red, green, blue].map((channel, index) =>
    (channel * alpha + under[index] * (255 - alpha)) / 255);
}

function getLuminance(color: Rgb): number {
  const [red, green, blue] = color.map(channel => {
    const share = channel / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export interface ShownText {
  readonly text: string;
  /** Of the text itself, or else of the closest view around it. */
  readonly testID: string;
  readonly style: Style;
  /** The contrast to everything that is painted under it. */
  readonly contrast: number;
}

/** The texts of a view from top to bottom. The app and its dialogs lie on `surface0`. */
export function readShownTexts(tree: VChild, { colors }: PaseoTheme): ShownText[] {
  const texts: ShownText[] = [];
  function visit(node: VChild, under: Rgb, inherited: Style, place: string): void {
    if (!node || typeof node !== "object") return;
    const testID = String(node.props.testID ?? place);
    const own = readStyle(node.props.style);
    const { backgroundColor = "transparent" } = own;
    const background = backgroundColor === "transparent" ? under : paint(backgroundColor, under);
    const style = node.type === "Text" ? { ...inherited, ...own } : {};
    const text = node.children.filter(child => typeof child !== "object").join("");
    if (node.type === "Text" && text) {
      const [lighter, darker] = [paint(style.color, background), background]
        .map(getLuminance).sort((a, b) => b - a);
      texts.push({ text, testID, style, contrast: (lighter + 0.05) / (darker + 0.05) });
    }
    for (const child of node.children) visit(child, background, style, testID);
  }
  visit(tree, paint(colors.surface0, [0, 0, 0]), {}, "");
  return texts;
}
