/**
 * Unified Agent Skills discovery across all providers (inspired by OpenPencil's `desktop/src/agents/skills.rs`).
 * Scans cdesign's bundled skills plus project/user `.agents/skills` and `.claude/skills` directories,
 * reading each skill's `SKILL.md` frontmatter with strict size bounds.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { skillsDir } from "./store";
import type { SlashCommand } from "./chat-providers";

const MAX_SKILL_BYTES = 256 * 1024;
const VALID_NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.-]*$/;

/** Parses `name` and `description` from a SKILL.md YAML frontmatter block (`--- ... ---`). */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const lines = m[1].split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^(name|description)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === ">" || val === "|" || val === ">-" || val === "|-") {
      const parts: string[] = [];
      while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
        parts.push(lines[++i].trim());
      }
      val = parts.join(" ");
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }
  return { name, description };
}

function readSkillsFromDir(dir: string, seen: Set<string>, out: SlashCommand[]) {
  if (!existsSync(dir)) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillFile = join(dir, entry.name, "SKILL.md");
    let st;
    try { st = statSync(skillFile); } catch { continue; }
    if (!st.isFile() || st.size > MAX_SKILL_BYTES) continue;
    let raw = "";
    try { raw = readFileSync(skillFile, "utf8"); } catch { continue; }
    const fm = parseSkillFrontmatter(raw);
    const name = (fm.name && VALID_NAME.test(fm.name) ? fm.name : entry.name).trim();
    if (!name || !VALID_NAME.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      description: (fm.description ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
      hint: "",
      local: false,
    });
  }
}

/**
 * Lists skills visible to a project: project `.agents/skills` and `.claude/skills`,
 * cdesign's bundled skills, and user `~/.agents/skills` and `~/.claude/skills`.
 */
export function listWorkspaceSkills(root: string, extraRoots: string[] = []): SlashCommand[] {
  const home = homedir();
  const dirs = [
    ...extraRoots,
    join(root, ".agents", "skills"),
    join(root, ".claude", "skills"),
    skillsDir(),
    join(home, ".agents", "skills"),
    join(home, ".claude", "skills"),
  ];
  const seen = new Set<string>();
  const out: SlashCommand[] = [];
  for (const d of dirs) readSkillsFromDir(d, seen, out);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Merges provider-reported commands with workspace skills without duplicating names. */
export function mergeSlashCommands(primary: SlashCommand[], secondary: SlashCommand[]): SlashCommand[] {
  const seen = new Set(primary.map((c) => c.name));
  const out = [...primary];
  for (const c of secondary) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    out.push(c);
  }
  return out.sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
}
