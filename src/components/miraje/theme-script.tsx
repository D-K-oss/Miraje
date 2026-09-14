"use client";

import { useEffect } from "react";

/**
 * Applies the persisted theme before paint (mounted in <head> to avoid FOUC)
 * and keeps it in sync across tabs.
 */
export function ThemeProviderScript() {
  useEffect(() => {
    const apply = () => {
      try {
        const raw = localStorage.getItem("miraje-settings");
        const prefs = raw ? JSON.parse(raw) : {};
        const mode = prefs.theme ?? "dark";
        const dark =
          mode === "dark" ||
          (mode === "system" &&
            window.matchMedia("(prefers-color-scheme: dark)").matches);
        document.documentElement.classList.toggle("dark", dark);
        if (prefs.accent) {
          document.documentElement.style.setProperty("--primary", prefs.accent);
          document.documentElement.style.setProperty("--ring", prefs.accent);
        }
      } catch {
        document.documentElement.classList.add("dark");
      }
    };
    apply();
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    window.addEventListener("miraje-theme-change", apply);
    return () => {
      mq.removeEventListener("change", apply);
      window.removeEventListener("miraje-theme-change", apply);
    };
  }, []);

  return (
    <script
      dangerouslySetInnerHTML={{
        __html: `(function(){try{var r=localStorage.getItem('miraje-settings');var p=r?JSON.parse(r):{};var m=p.theme||'dark';var d=m==='dark'||(m==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',d);if(p.accent){document.documentElement.style.setProperty('--primary',p.accent);document.documentElement.style.setProperty('--ring',p.accent);}}catch(e){document.documentElement.classList.add('dark');}})();`,
      }}
    />
  );
}
