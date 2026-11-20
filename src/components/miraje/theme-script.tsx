"use client";

import { useEffect } from "react";

/**
 * Applies the persisted theme + customization before paint (mounted in <head>
 * to avoid FOUC) and keeps it in sync across tabs.
 */

const FONT_STACKS: Record<string, string> = {
  sans: "",
  serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  mono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
};

const RADIUS: Record<string, string> = {
  sharp: "0.375rem",
  soft: "", // 0.75rem default from globals.css
  round: "1rem",
};

function applyPrefs(prefs: Record<string, unknown>) {
  const mode = prefs.theme ?? "dark";
  const dark =
    mode === "dark" ||
    (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark as boolean);
  if (prefs.accent) {
    document.documentElement.style.setProperty("--primary", String(prefs.accent));
    document.documentElement.style.setProperty("--ring", String(prefs.accent));
  } else {
    document.documentElement.style.removeProperty("--primary");
    document.documentElement.style.removeProperty("--ring");
  }
  const scale =
    typeof prefs.fontScale === "number" && prefs.fontScale >= 0.8 && prefs.fontScale <= 1.4
      ? prefs.fontScale
      : 1;
  document.documentElement.style.fontSize = scale === 1 ? "" : `${Math.round(scale * 100)}%`;
  document.documentElement.classList.toggle("reduce-motion", Boolean(prefs.reduceMotion));

  // Interface typeface
  const font = FONT_STACKS[String(prefs.fontFamily ?? "sans")] ?? "";
  if (font) document.documentElement.style.setProperty("--font-app", font);
  else document.documentElement.style.removeProperty("--font-app");

  // Corner radius scale
  const radius = RADIUS[String(prefs.radius ?? "soft")] ?? "";
  if (radius) document.documentElement.style.setProperty("--radius", radius);
  else document.documentElement.style.removeProperty("--radius");
}

export function ThemeProviderScript() {
  useEffect(() => {
    const apply = () => {
      try {
        const raw = localStorage.getItem("miraje-settings");
        const prefs = raw ? JSON.parse(raw) : {};
        applyPrefs(prefs);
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
        __html: `(function(){try{var r=localStorage.getItem('miraje-settings');var p=r?JSON.parse(r):{};var m=p.theme||'dark';var d=m==='dark'||(m==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',d);if(p.accent){document.documentElement.style.setProperty('--primary',p.accent);document.documentElement.style.setProperty('--ring',p.accent);}else{document.documentElement.style.removeProperty('--primary');document.documentElement.style.removeProperty('--ring');}var s=(typeof p.fontScale==='number'&&p.fontScale>=0.8&&p.fontScale<=1.4)?p.fontScale:1;document.documentElement.style.fontSize=s===1?'':Math.round(s*100)+'%';document.documentElement.classList.toggle('reduce-motion',!!p.reduceMotion);var FS={serif:'Georgia, "Iowan Old Style", "Times New Roman", serif',mono:'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'};var ff=FS[p.fontFamily];if(ff){document.documentElement.style.setProperty('--font-app',ff);}else{document.documentElement.style.removeProperty('--font-app');}var RD={sharp:'0.375rem',round:'1rem'};var rd=RD[p.radius];if(rd){document.documentElement.style.setProperty('--radius',rd);}else{document.documentElement.style.removeProperty('--radius');}}catch(e){document.documentElement.classList.add('dark');}})();`,
      }}
    />
  );
}
