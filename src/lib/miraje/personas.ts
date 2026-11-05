import { db } from "@/lib/db";
import { PERSONAS, type PersonaDef } from "./types";

// Miraje — persona storage on top of the generic Setting table.
// Built-in personas stay hardcoded in types.ts (PERSONAS); custom ones are
// persisted as a JSON array under "personas.custom", the default persona id
// for new chats under "persona.default".

const CUSTOM_KEY = "personas.custom";
const DEFAULT_KEY = "persona.default";

const BUILTIN_IDS = new Set(PERSONAS.map((p) => p.id));
const DEFAULT_EMOJI = "✧";
const DEFAULT_PERSONA = "assistant";

/** Thrown with an HTTP status for API routes to map onto responses. */
export class PersonaError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "PersonaError";
    this.status = status;
  }
}

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "persona";
}

async function persistCustoms(customs: PersonaDef[]): Promise<void> {
  // Store only the data fields (builtin is implied for rows in this key).
  const value = JSON.stringify(
    customs.map((p) => ({ id: p.id, name: p.name, emoji: p.emoji, system: p.system }))
  );
  await db.setting.upsert({
    where: { key: CUSTOM_KEY },
    update: { value },
    create: { key: CUSTOM_KEY, value },
  });
}

/** Custom personas from the Setting table — parsed defensively, never throws. */
export async function getCustomPersonas(): Promise<PersonaDef[]> {
  try {
    const row = await db.setting.findUnique({ where: { key: CUSTOM_KEY } });
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: PersonaDef[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string" || !rec.id.trim()) continue;
      if (typeof rec.name !== "string" || !rec.name.trim()) continue;
      out.push({
        id: rec.id,
        name: rec.name,
        emoji: typeof rec.emoji === "string" && rec.emoji.trim() ? rec.emoji : DEFAULT_EMOJI,
        system: typeof rec.system === "string" ? rec.system : "",
        builtin: false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Built-ins first (builtin: true), then customs (builtin: false). */
export async function getAllPersonas(): Promise<PersonaDef[]> {
  const builtins: PersonaDef[] = PERSONAS.map((p) => ({ ...p, builtin: true }));
  const customs = await getCustomPersonas();
  return [...builtins, ...customs];
}

/** Saved default persona if it still resolves, else "assistant". */
export async function getDefaultPersonaId(): Promise<string> {
  try {
    const saved = (await db.setting.findUnique({ where: { key: DEFAULT_KEY } }))?.value;
    if (saved) {
      const all = await getAllPersonas();
      if (all.some((p) => p.id === saved)) return saved;
    }
  } catch {
    /* fall through to the default */
  }
  return DEFAULT_PERSONA;
}

/** Set the default persona for new chats — must exist. */
export async function setDefaultPersonaId(id: string): Promise<void> {
  const all = await getAllPersonas();
  if (!all.some((p) => p.id === id)) {
    throw new PersonaError(`Unknown persona: ${id}`, 400);
  }
  await db.setting.upsert({
    where: { key: DEFAULT_KEY },
    update: { value: id },
    create: { key: DEFAULT_KEY, value: id },
  });
}

/** Create a custom persona; the id is a unique slug of the name. */
export async function addCustomPersona(input: {
  name: string;
  emoji?: string;
  system?: string;
}): Promise<PersonaDef> {
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 60) : "";
  if (!name) throw new PersonaError("Persona name is required", 400);

  const all = await getAllPersonas();
  const taken = new Set(all.map((p) => p.id));
  const base = slugify(name);
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;

  const emoji =
    typeof input.emoji === "string" && input.emoji.trim()
      ? input.emoji.trim().slice(0, 16)
      : DEFAULT_EMOJI;
  const system = typeof input.system === "string" ? input.system : "";

  const created: PersonaDef = { id, name, emoji, system, builtin: false };
  const customs = all.filter((p) => !p.builtin);
  customs.push(created);
  await persistCustoms(customs);
  return created;
}

/** Edit a custom persona (built-ins are immutable; the id never changes). */
export async function updateCustomPersona(
  id: string,
  patch: { name?: string; emoji?: string; system?: string }
): Promise<PersonaDef> {
  if (BUILTIN_IDS.has(id)) throw new PersonaError("Built-in personas cannot be edited", 400);
  const customs = await getCustomPersonas();
  const idx = customs.findIndex((p) => p.id === id);
  if (idx === -1) throw new PersonaError("Persona not found", 404);

  const current = customs[idx];
  const next: PersonaDef = {
    id: current.id,
    name:
      typeof patch.name === "string" && patch.name.trim()
        ? patch.name.trim().slice(0, 60)
        : current.name,
    emoji:
      typeof patch.emoji === "string" && patch.emoji.trim()
        ? patch.emoji.trim().slice(0, 16)
        : current.emoji,
    system: typeof patch.system === "string" ? patch.system : current.system,
    builtin: false,
  };
  customs[idx] = next;
  await persistCustoms(customs);
  return next;
}

/** Delete a custom persona; if it was the default, reset to "assistant". */
export async function deleteCustomPersona(id: string): Promise<void> {
  if (BUILTIN_IDS.has(id)) throw new PersonaError("Built-in personas cannot be deleted", 400);
  const customs = await getCustomPersonas();
  const next = customs.filter((p) => p.id !== id);
  if (next.length === customs.length) throw new PersonaError("Persona not found", 404);
  await persistCustoms(next);

  try {
    const saved = (await db.setting.findUnique({ where: { key: DEFAULT_KEY } }))?.value;
    if (saved === id) {
      await db.setting.upsert({
        where: { key: DEFAULT_KEY },
        update: { value: DEFAULT_PERSONA },
        create: { key: DEFAULT_KEY, value: DEFAULT_PERSONA },
      });
    }
  } catch {
    /* default reset is best-effort */
  }
}

/** Look up a persona by id — built-in or custom. */
export async function findPersona(id: string): Promise<PersonaDef | null> {
  if (!id) return null;
  const all = await getAllPersonas();
  return all.find((p) => p.id === id) ?? null;
}
