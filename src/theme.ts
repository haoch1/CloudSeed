export type ThemeMode = "dark" | "light";

export function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 浏览器限制本地存储时保留当前会话内状态
  }
}

export function getInitialTheme(): ThemeMode {
  const saved = readStorage("cloudseed-theme");
  if (saved === "dark" || saved === "light") return saved;
  return typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function applyTheme(mode: ThemeMode): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.mode = mode;
  }
}
