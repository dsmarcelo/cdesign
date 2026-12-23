/** Offline evaluation. No provider calls or writes to existing projects. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomInt } from "node:crypto";

const cases = [
  { id: "order", task: "Place a repeat order without losing delivery details", w: 390, h: 844,
    body: "<h1>Market Street</h1><p>Open until 20:00 · Delivery in 30–45 minutes</p><h2>Last delivery</h2><p>2 sourdough loaves · $14</p><button>Order again</button> <button>Browse products</button>" },
  { id: "pipeline", task: "Identify overdue deals and schedule a follow-up", w: 1280, h: 800,
    body: "<h1>Sales pipeline</h1><p>3 opportunities · $23,000</p><table><tbody><tr><th>Account</th><th>Stage</th><th>Value</th><th>Next step</th><th></th></tr>" +
      ["North|Proposal|$8,000|Overdue", "West|Won|$12,000|Complete", "Central|Trial|$3,000|Tomorrow"].map(row =>
        "<tr>" + row.split("|").map(cell => `<td>${cell}</td>`).join("") + "<td><button>Schedule</button></td></tr>").join("") + "</tbody></table>" },
  { id: "booking", task: "Book an available time and verify the selected slot", w: 768, h: 1024,
    body: "<h1>Studio booking</h1><p>Photography · 60 min · $90</p><h2>Friday 19 June</h2><button disabled>09:00</button> <button>11:30</button> <button>16:00</button>" },
];

const [, , dir] = process.argv;
if (!dir) {
  const root = mkdtempSync(join(tmpdir(), "cdesign-eval-"));
  const put = (file: string, data: string) => writeFileSync(join(root, file), data);
  mkdirSync(join(root, "design/pages"), { recursive: true });
  mkdirSync(join(root, "design/flows"));
  put("design/cdesign.json", JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  put("design/design-system.md", "# Product samples\nKeep every label, price and disabled state. Use accessible controls.");
  for (const { id, w, h, task, body } of cases) {
    const page = "design/pages/" + id + ".tsx";
    put(page, `import { useState, type MouseEvent } from "react";
const css = "body{font:16px system-ui;margin:20px}td,th,button{padding:10px}button{font:inherit}";
export default function Page() {
  const [status, setStatus] = useState("");
  const pick = (e: MouseEvent) => {
    const button = (e.target as Element).closest("button");
    if (button) setStatus("Selected " + (button.closest("tr")?.cells[0]?.textContent ?? "") + " " + button.textContent);
  };
  return <main onClick={pick}><style>{css}</style>${body}<p role="status">{status}</p></main>;
}
`);
    put(`design/flows/${id}.json`, JSON.stringify({ title: task, frames: [{ id, page, w, h, x: 0, y: 0 }] }));
  }
  console.log(root);
} else {
  const root = resolve(dir);
  const rows = cases.map(({ id, task }) => {
    const names = randomInt(2) ? ["baseline", "candidate"] : ["candidate", "baseline"];
    const pair = names.map((name, i) => {
      const bytes = readFileSync(join(root, name, id + ".webp"));
      if (bytes.toString("ascii", 8, 12) !== "WEBP") throw new Error("Expected a WebP capture for " + id);
      return `<figure><figcaption>${i ? "B" : "A"}</figcaption><img alt="Option ${i ? "B" : "A"}" src="data:image/webp;base64,${bytes.toString("base64")}"></figure>`;
    });
    return { id, names, html: `<h2>${task}</h2><section>${pair.join("")}</section>` };
  });
  const out = mkdtempSync(join(root, "ratings-"));
  writeFileSync(join(out, "blind.html"), `<!doctype html><title>Design comparison</title><style>body{font:16px system-ui;margin:2rem}section{display:flex}figure{width:48%;margin:1%}img{max-width:100%}</style><h1>Which design better supports the task?</h1>${rows.map(r => r.html).join("")}`);
  writeFileSync(join(out, "ratings.csv"), "case,preference,task_A,task_B,diversity_A,diversity_B,failures_A,failures_B,seconds_A,seconds_B,cost_A,cost_B\n" + rows.map(r => r.id + ",".repeat(11)).join("\n"));
  writeFileSync(join(out, "key.json"), JSON.stringify(Object.fromEntries(rows.map(r => [r.id, r.names])), null, 2));
  console.log(out);
}
