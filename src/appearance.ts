// Appearance (Settings → Appearance): text size, weight, line and letter
// spacing, and light/dark/system theme. Applied to the document root; a copy
// is kept in localStorage so the next start shows it before the library opens.
export type Display = {
  textSize?: 'small' | 'standard' | 'large' | 'larger';
  textWeight?: 'regular' | 'medium' | 'bold';
  lineSpacing?: 'standard' | 'relaxed' | 'loose';
  letterSpacing?: 'standard' | 'relaxed' | 'loose';
  theme?: 'system' | 'light' | 'dark';
};
export const DEFAULT_DISPLAY: Required<Display> = { textSize: 'standard', textWeight: 'regular', lineSpacing: 'standard', letterSpacing: 'standard', theme: 'system' };
// "Standard" is a little larger than the original design, which read small.
export const TEXT_ZOOM: Record<Required<Display>['textSize'], number> = { small: 1, standard: 1.1, large: 1.25, larger: 1.4 };
const STORE = 'pendant.display';

export function resolveTheme(theme: Display['theme'], prefersDark: boolean) { return theme === 'dark' || (theme !== 'light' && prefersDark) ? 'dark' : 'light'; }

export function applyDisplay(value: Display | undefined | null, root: HTMLElement = document.documentElement) {
  const d = { ...DEFAULT_DISPLAY, ...(value || {}) };
  const prefersDark = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  root.style.setProperty('zoom', String(TEXT_ZOOM[d.textSize] ?? 1.1));
  root.dataset.weight = d.textWeight;
  root.dataset.lineSpacing = d.lineSpacing;
  root.dataset.letterSpacing = d.letterSpacing;
  root.dataset.theme = resolveTheme(d.theme, prefersDark);
  try { localStorage.setItem(STORE, JSON.stringify(d)); } catch { /* private mode */ }
  return d;
}

export function storedDisplay(): Display | null {
  try { const raw = localStorage.getItem(STORE); return raw ? JSON.parse(raw) as Display : null; } catch { return null; }
}
