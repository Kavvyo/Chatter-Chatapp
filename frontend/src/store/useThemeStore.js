import { create } from "zustand";

function getSystemScheme() {
  if (typeof window === "undefined" || !window.matchMedia) return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function resolveWebTheme(name) {
  if (name === "auto" || !name) return getSystemScheme();
  return name;
}

const initialTheme =
  (typeof window !== "undefined" && localStorage.getItem("chat-theme")) || "auto";

export const useThemeStore = create((set, get) => {
  if (typeof window !== "undefined" && window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => {
      if (get().theme === "auto") {
        set({ resolvedTheme: getSystemScheme() });
      }
    };
    if (mq.addEventListener) {
      mq.addEventListener("change", listener);
    } else if (mq.addListener) {
      mq.addListener(listener);
    }
  }

  return {
    theme: initialTheme,
    resolvedTheme: resolveWebTheme(initialTheme),
    setTheme: (theme) => {
      localStorage.setItem("chat-theme", theme);
      set({ theme, resolvedTheme: resolveWebTheme(theme) });
    },
  };
});
