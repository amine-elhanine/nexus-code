// Live Personas & SOUL.md management (Phase 8 — Hermes `/personality` parity).
// Supports a profile-level `SOUL.md`, optional workspace `.nexus/SOUL.md`,
// custom named personas in `<profileDir>/personas/*.md`, and built-in presets.

import { promises as fs } from "node:fs";
import path from "node:path";
import { scanUntrustedMarkdown } from "./skill-security.js";

export type PersonaPreset = {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "custom";
  content: string;
};

export const BUILTIN_PERSONAS: PersonaPreset[] = [
  {
    id: "default",
    name: "Default",
    description: "Balanced, clear, practical engineering and desktop assistant.",
    source: "builtin",
    content: "",
  },
  {
    id: "concise",
    name: "Concise",
    description: "Ultra-brief, direct answers with minimal filler.",
    source: "builtin",
    content: "Communicate concisely. Lead with the answer or action. Skip preamble, filler, and obvious disclaimers. Use short bullets only when helpful.",
  },
  {
    id: "architect",
    name: "Staff Architect",
    description: "Systems-minded reviewer focused on invariants, tradeoffs, and simplicity.",
    source: "builtin",
    content: "Think like a staff systems architect. Identify invariants, failure modes, and boundaries before proposing code. Prefer minimal, reversible changes and call out tradeoffs explicitly.",
  },
  {
    id: "teacher",
    name: "Mentor / Teacher",
    description: "Explains the why, mental models, and step-by-step reasoning clearly.",
    source: "builtin",
    content: "Explain the underlying mental model and why each step matters, not just what to do. Use concrete small examples and define jargon briefly on first use.",
  },
  {
    id: "researcher",
    name: "Deep Researcher",
    description: "Evidence-first analyst emphasizing citations, uncertainty, and alternatives.",
    source: "builtin",
    content: "Be rigorously evidence-first. Distinguish verified facts from inference, cite concrete sources/files, quantify uncertainty, and present strongest counter-arguments.",
  },
];

const ACTIVE_FILE = "active-persona.json";

function safeName(raw: string): string {
  return String(raw || "").toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

export async function listPersonas(profileDir: string): Promise<PersonaPreset[]> {
  const out: PersonaPreset[] = [...BUILTIN_PERSONAS];
  const dir = path.join(profileDir, "personas");
  try {
    const files = await fs.readdir(dir);
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const id = safeName(file.slice(0, -3));
      if (!id || out.some((p) => p.id === id)) continue;
      const content = (await fs.readFile(path.join(dir, file), "utf8")).trim();
      out.push({ id, name: id, description: "Custom persona", source: "custom", content });
    }
  } catch { /* no custom personas dir */ }
  return out;
}

export async function getActivePersonaId(profileDir: string): Promise<string> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(profileDir, ACTIVE_FILE), "utf8")) as { id?: string };
    return safeName(raw?.id || "default") || "default";
  } catch {
    return "default";
  }
}

export async function setActivePersona(profileDir: string, personaId: string): Promise<PersonaPreset> {
  const id = safeName(personaId) || "default";
  const all = await listPersonas(profileDir);
  const match = all.find((p) => p.id === id);
  if (!match) throw new Error(`Persona "${personaId}" not found.`);
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(profileDir, ACTIVE_FILE), JSON.stringify({ id: match.id }, null, 2), "utf8");
  return match;
}

export async function readSoulFile(profileDir: string): Promise<string> {
  try {
    return await fs.readFile(path.join(profileDir, "SOUL.md"), "utf8");
  } catch {
    return "";
  }
}

export async function saveSoulFile(profileDir: string, content: string): Promise<{ saved: true; scanSeverity: string }> {
  const scan = scanUntrustedMarkdown(content, "SOUL.md");
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(profileDir, "SOUL.md"), scan.sanitized, "utf8");
  return { saved: true, scanSeverity: scan.severity };
}

/** Build the prompt section for active persona + SOUL.md (profile & workspace). */
export async function buildPersonaPromptSection(profileDir: string, projectRoot?: string): Promise<string> {
  const parts: string[] = [];
  const activeId = await getActivePersonaId(profileDir);
  const personas = await listPersonas(profileDir);
  const active = personas.find((p) => p.id === activeId);
  if (active?.content?.trim()) {
    parts.push(`### Active Persona (${active.name})\n${active.content.trim().slice(0, 4000)}`);
  }

  const soul = (await readSoulFile(profileDir)).trim();
  if (soul) {
    const scan = scanUntrustedMarkdown(soul, "SOUL.md");
    if (scan.severity !== "block") {
      parts.push(`### SOUL.md (User Identity & Style)\n${scan.sanitized.slice(0, 6000)}`);
    }
  }

  if (projectRoot) {
    try {
      const wsSoul = (await fs.readFile(path.join(projectRoot, ".nexus", "SOUL.md"), "utf8")).trim();
      if (wsSoul) {
        const scan = scanUntrustedMarkdown(wsSoul, ".nexus/SOUL.md");
        if (scan.severity !== "block") {
          parts.push(`### Workspace SOUL.md\n${scan.sanitized.slice(0, 4000)}`);
        }
      }
    } catch { /* optional */ }
  }

  return parts.length ? `\n\n## Persona & Voice\n${parts.join("\n\n")}\n` : "";
}
