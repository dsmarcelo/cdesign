// Bundles the Electron main process, preload script and the AppImage CLI entry into dist-electron/.
// electron-updater and the app code are bundled so the packaged app needs no node_modules.
import { join } from "node:path";

const root = join(import.meta.dir, "..");

async function bundle(entry: string, naming: string, format: "esm" | "cjs") {
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    outdir: join(root, "dist-electron"),
    naming,
    target: "node",
    format,
    external: ["electron"],
  });
  if (!result.success) throw new Error(result.logs.map((l) => l.message).join("\n"));
}

await bundle("electron/main.ts", "main.mjs", "esm");
await bundle("electron/preload.ts", "preload.cjs", "cjs");
await bundle("electron/cli-entry.ts", "cli.cjs", "cjs");
console.log("Built dist-electron/{main.mjs,preload.cjs,cli.cjs}");
