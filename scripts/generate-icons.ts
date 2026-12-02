// Regenerates build/icon.png and build/icon.ico from ui/icon.svg (needs `rsvg-convert`; the outputs are committed).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const svg = join(root, "ui", "icon.svg");
const sizes = [16, 24, 32, 48, 64, 128, 256];

function png(size: number): Buffer {
  const r = Bun.spawnSync(["rsvg-convert", "-w", String(size), "-h", String(size), svg]);
  if (r.exitCode !== 0) throw new Error(`rsvg-convert failed: ${r.stderr.toString()}`);
  return Buffer.from(r.stdout);
}

mkdirSync(join(root, "build"), { recursive: true });
writeFileSync(join(root, "build", "icon.png"), png(512));

// ICO container with PNG-compressed entries.
const images = sizes.map((s) => ({ size: s, data: png(s) }));
const header = Buffer.alloc(6);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
let offset = 6 + 16 * images.length;
const entries = images.map(({ size, data }) => {
  const e = Buffer.alloc(16);
  e.writeUInt8(size === 256 ? 0 : size, 0);
  e.writeUInt8(size === 256 ? 0 : size, 1);
  e.writeUInt16LE(1, 4);
  e.writeUInt16LE(32, 6);
  e.writeUInt32LE(data.length, 8);
  e.writeUInt32LE(offset, 12);
  offset += data.length;
  return e;
});
writeFileSync(join(root, "build", "icon.ico"), Buffer.concat([header, ...entries, ...images.map((i) => i.data)]));
console.log("Wrote build/icon.png and build/icon.ico");
