import fs from "node:fs";
import path from "node:path";

/**
 * Miraje workspace — the on-disk folder where skills, models and other
 * user assets live.  Respects MIRAJE_DATA_DIR (used by Docker) and
 * defaults to <cwd>/data/workspace.
 */

export function dataDir(): string {
  const env = process.env.MIRAJE_DATA_DIR;
  if (env && env.trim()) return path.resolve(env.trim());
  return path.join(process.cwd(), "data", "workspace");
}

export function skillsDir(): string {
  return path.join(dataDir(), "skills");
}

export function modelsDir(): string {
  return path.join(dataDir(), "models");
}

/** Files the agent downloads from the web (download_file tool) land here. */
export function downloadsDir(): string {
  return path.join(dataDir(), "downloads");
}

/** Files the user attaches in chat / uploads to Documents land here. */
export function uploadsDir(): string {
  return path.join(dataDir(), "uploads");
}

/** Generated images (Gallery) land here. */
export function galleryDir(): string {
  return path.join(dataDir(), "gallery");
}

/** Persona profile pictures land here. */
export function avatarsDir(): string {
  return path.join(dataDir(), "avatars");
}

/** On-demand tool binaries (e.g. the stable-diffusion.cpp image engine). */
export function binDir(): string {
  return path.join(dataDir(), "bin");
}

/**
 * Resolve a stored file path. New rows store absolute paths (the data dir
 * moves between dev and Docker); old rows may store cwd-relative paths.
 */
export function resolveStoredPath(p: string): string {
  if (!p) return "";
  return path.isAbsolute(p) ? p : path.join(process.cwd(), p);
}

/**
 * Physical directories that back a skill id (a relative path).
 * Normal skills resolve against skillsDir(); a Hermes pack may also live
 * directly in the workspace root (data/workspace/Hermes_skills), in which
 * case its ids resolve against dataDir(). `root` is the tightest
 * containment directory — API guards use it so ids can never escape the
 * pack they belong to.
 */
export function skillBaseDir(id: string): { base: string; root: string } {
  // Normalise separators, strip leading traversal — ids are untrusted input.
  const norm = path.posix
    .normalize(id.replace(/\\/g, "/"))
    .replace(/^\/+/, "")
    .replace(/^(?:\.\.\/)+/g, "");
  if (/^hermes[_-]?skills?(\/|$)/i.test(norm)) {
    if (fs.existsSync(path.join(skillsDir(), norm))) return { base: skillsDir(), root: skillsDir() };
    const packRoot = path.join(dataDir(), norm.split("/")[0]);
    if (fs.existsSync(path.join(dataDir(), norm))) return { base: dataDir(), root: packRoot };
  }
  return { base: skillsDir(), root: skillsDir() };
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

/** Seed example skills on first boot (never overwrites user content). */
function seedSkills() {
  const dir = skillsDir();
  ensureDir(dir);
  const marker = path.join(dir, ".miraje-seeded");
  if (fs.existsSync(marker)) return;

  const files: Array<[string, string]> = [
    // 1) Folder skill with frontmatter + a python tool in a nested folder
    [
      "text-analysis/skill.md",
      `---
name: Text Analysis
description: Analyze text for statistics (words, sentences, reading time, top keywords).
version: 1.0.0
---

# Text Analysis

When the user asks you to analyze, score or summarize the statistics of a text,
run the bundled Python tool:

\`\`\`tool
{"name": "run_skill", "args": {"id": "text-analysis", "tool": "count.py", "args": {}, "input": "<the text>"}}
\`\`\`

- Pass the text to analyze through the \`input\` field (it is piped to stdin).
- Report words, unique words, sentences, reading time and the top keywords.
`,
    ],
    [
      "text-analysis/tools/count.py",
      `#!/usr/bin/env python3
"""Text statistics tool. Reads text on stdin, prints a JSON report."""
import json
import re
import sys
from collections import Counter

STOP = set("the a an and or but of to in on for with is are was were be been it its this that as at by from".split())

def main():
    text = sys.stdin.read()
    words = re.findall(r"[A-Za-z\\u00C0-\\u024F']+", text)
    sentences = [s for s in re.split(r"[.!?]+", text) if s.strip()]
    unique = Counter(w.lower() for w in words)
    keywords = [
        {"word": w, "count": c}
        for w, c in unique.most_common(8)
        if w not in STOP and c > 1 and len(w) > 2
    ][:5]
    per_min = 220
    print(json.dumps({
        "words": len(words),
        "unique_words": len(unique),
        "sentences": len(sentences),
        "chars": len(text),
        "reading_time_min": round(len(words) / per_min, 2),
        "top_keywords": keywords,
    }))

if __name__ == "__main__":
    main()
`,
    ],
    // 2) Plain instruction skill (.txt)
    [
      "email-polish.txt",
      `Skill: Email Polisher
Description: Rewrite rough emails into clear, professional messages.

Instructions:
1. Ask yourself who the recipient is and what they must do after reading.
2. Open with the key point in one sentence.
3. Keep paragraphs to 2-3 lines; use bullets for lists of items.
4. Close with a concrete call to action.
5. Match a warm but concise tone; drop filler words like "just", "really", "very".
6. Always show the final email in a quoted block, then one line of notes about what changed.`,
    ],
    // 3) Bare script skill (Node) — description comes from the header comment
    [
      "slugify.js",
      `// Skill: Slugify
// Description: Turn a phrase into a URL-safe slug.
// Usage: node slugify.js '{"text":"Hello World Example"}'
const args = JSON.parse(process.argv[2] || "{}");
const slug = String(args.text || "")
  .toLowerCase()
  .normalize("NFKD")
  .replace(/[\\u0300-\\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "");
console.log(JSON.stringify({ slug }));
`,
    ],
    [
      "unit-convert/skill.md",
      `---
name: Unit Converter
description: Convert temperatures, lengths and weights between common units.
---

# Unit Converter

Run \`tools/convert.py\` via run_skill with args {"value": 100, "from": "cm", "to": "in"}.
Supported: m, km, cm, mm, mi, yd, ft, in, kg, g, lb, oz, c, f, k.
`,
    ],
    [
      "unit-convert/tools/convert.py",
      `#!/usr/bin/env python3
"""Unit conversion tool."""
import json, sys

M = {"mm": 0.001, "cm": 0.01, "m": 1.0, "km": 1000.0, "mi": 1609.344, "yd": 0.9144, "ft": 0.3048, "in": 0.0254}
W = {"g": 1.0, "kg": 1000.0, "lb": 453.59237, "oz": 28.349523125}
args = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
v, u1, u2 = float(args.get("value", 0)), str(args.get("from", "")).lower(), str(args.get("to", "")).lower()
temp = {"c", "f", "k"}
result = None
if u1 in temp and u2 in temp:
    c = v if u1 == "c" else (v - 32) * 5 / 9 if u1 == "f" else v - 273.15
    result = c if u2 == "c" else (c * 9 / 5 + 32) if u2 == "f" else c + 273.15
elif u1 in M and u2 in M:
    result = v * M[u1] / M[u2]
elif u1 in W and u2 in W:
    result = v * W[u1] / W[u2]
print(json.dumps({"input": {"value": v, "unit": u1}, "output": {"value": round(result, 6) if result is not None else None, "unit": u2}}))
`,
    ],
  ];

  try {
    for (const [rel, content] of files) {
      const target = path.join(dir, rel);
      if (fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf-8");
    }
    fs.writeFileSync(marker, new Date().toISOString(), "utf-8");
  } catch {
    /* best effort */
  }
}

/** Idempotent workspace bootstrap — call from routes that need the disk.
 *  NOTE: a top-level "Hermes_skills" folder (imported by the skills scanner
 *  with the "hermes" tag) is user-provided only — it is intentionally NEVER
 *  created or seeded here. */
export function ensureWorkspace() {
  try {
    ensureDir(skillsDir());
    ensureDir(modelsDir());
    ensureDir(downloadsDir());
    ensureDir(uploadsDir());
    ensureDir(galleryDir());
    seedSkills();
  } catch {
    /* disk may be read-only in odd sandboxes; routes degrade gracefully */
  }
}
