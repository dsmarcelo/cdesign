/**
 * Disk-backed stale-while-revalidate cache for provider capabilities (models, efforts, defaultLabel).
 * Stored under `~/.cdesign/cache/capabilities.json` (respects `CDESIGN_HOME`) so reopening the viewer
 * shows models immediately instead of blocking on spawning every agent CLI.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeDir } from "./store";
import type { Capabilities } from "./chat-providers";

const DAY_MS = 24 * 60 * 60 * 1000;

type CacheEntry = {
  at: number;
  capabilities: Capabilities;
};

type CacheFile = Record<string, CacheEntry>;

const cachePath = () => join(homeDir(), "cache", "capabilities.json");

function readStore(): CacheFile {
  try {
    const raw = JSON.parse(readFileSync(cachePath(), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as CacheFile) : {};
  } catch {
    return {};
  }
}

function writeStore(store: CacheFile) {
  try {
    const p = cachePath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(store, null, 2));
  } catch { /* non-fatal cache write failure */ }
}

export function readCachedCapabilities(id: string, maxAgeMs = DAY_MS): { capabilities: Capabilities; fresh: boolean } | null {
  const entry = readStore()[id];
  if (!entry || typeof entry.at !== "number" || !entry.capabilities || !Array.isArray(entry.capabilities.models)) return null;
  return { capabilities: entry.capabilities, fresh: Date.now() - entry.at < maxAgeMs };
}

/** Saves non-empty capabilities to disk so error/fallback probes never wipe a known-good model list. */
export function writeCachedCapabilities(id: string, capabilities: Capabilities) {
  if (!capabilities.models.length && !capabilities.efforts.length) return;
  const store = readStore();
  store[id] = { at: Date.now(), capabilities };
  writeStore(store);
}

export function clearCachedCapabilities(id?: string) {
  if (!id) {
    writeStore({});
    return;
  }
  const store = readStore();
  if (!(id in store)) return;
  delete store[id];
  writeStore(store);
}
