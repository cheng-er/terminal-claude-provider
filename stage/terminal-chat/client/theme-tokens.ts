import type {PluginSurfaceProps} from "@getpaseo/plugin/client";

export type Theme = PluginSurfaceProps["theme"];
export type Tone = "success" | "warning" | "danger" | "info" | "neutral";
export type ToneStyle = {background: string; border: string; foreground: string; dot: string};
type Rgb = [number, number, number];
type NonNeutral = Exclude<Tone, "neutral">;
type ToneSpec = readonly [Rgb, string, number];

const PALETTE: Record<"light" | "dark", Record<NonNeutral, ToneSpec>> = {
  light: {
    success: [[22, 163, 74], "#15803d", 0.12],
    warning: [[217, 119, 6], "#a16207", 0.14],
    danger: [[220, 38, 38], "#b91c1c", 0.11],
    info: [[37, 99, 235], "#1d4ed8", 0.1],
  },
  dark: {
    success: [[34, 197, 94], "#4ade80", 0.14],
    warning: [[245, 158, 11], "#fbbf24", 0.14],
    danger: [[239, 68, 68], "#f87171", 0.14],
    info: [[96, 165, 250], "#93c5fd", 0.14],
  },
};
const TONE_KEYS: readonly NonNeutral[] = ["success", "warning", "danger", "info"];
const rgba = ([r, g, b]: Rgb, alpha: number) => `rgba(${r},${g},${b},${alpha})`;

export function parseColor(value: unknown): Rgb | null {
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map(d => d + d).join("") : hex[1].slice(0, 6);
    return [0, 2, 4].map(i => parseInt(digits.slice(i, i + 2), 16)) as Rgb;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(text);
  return rgb ? [rgb[1], rgb[2], rgb[3]].map(p => Math.min(255, Number(p))) as Rgb : null;
}

export function relativeLuminance(value: unknown): number | null {
  const rgb = parseColor(value);
  if (!rgb) return null;
  const [r, g, b] = rgb.map(ch => {
    const u = ch / 255;
    return u <= 0.03928 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function isDarkTheme(theme: Theme): boolean {
  const luminance = relativeLuminance(theme?.colors?.surface0);
  return luminance !== null && luminance < 0.4;
}

export function withAlpha(color: string, alpha: number, fallback: string): string {
  const rgb = parseColor(color);
  return rgb ? rgba(rgb, alpha) : fallback;
}

export function themeTokens(theme: Theme) {
  const dark = isDarkTheme(theme);
  const colors = theme?.colors ?? ({} as Theme["colors"]);
  const palette = dark ? PALETTE.dark : PALETTE.light;
  const hostTone: Record<NonNeutral, string | undefined> = {
    success: colors.statusSuccess, warning: colors.statusWarning, danger: colors.statusDanger, info: undefined,
  };
  const tones = {
    ...Object.fromEntries(TONE_KEYS.map(name => {
      const [fallbackRgb, foreground, alpha] = palette[name];
      const rgb = parseColor(hostTone[name]) ?? fallbackRgb;
      return [name, {background: rgba(rgb, alpha), border: rgba(rgb, dark ? 0.38 : 0.3), foreground, dot: rgba(rgb, 1)}];
    })),
    neutral: {background: colors.surface2, border: colors.border, foreground: colors.foregroundMuted, dot: colors.foregroundMuted},
  } as Record<Tone, ToneStyle>;
  return {
    dark, colors, tones,
    overlay: dark ? "rgba(0,0,0,0.6)" : "rgba(15,23,42,0.35)",
    hover: withAlpha(colors.foreground, dark ? 0.06 : 0.04, "rgba(127,127,127,0.06)"),
    selected: withAlpha(colors.accent, dark ? 0.2 : 0.12, "rgba(127,127,127,0.12)"),
    radius: {card: 12, control: 8, pill: 999, check: 5},
    font: {title: 15, body: 14, small: 13, tiny: 12},
  };
}

export type Tokens = ReturnType<typeof themeTokens>;
