import { useEffect, useRef, useState } from "react";
import { openDialog } from "./lib";
import type { Report } from "../src/diagnose";

const LABEL = { error: "Error", warning: "Warning", info: "Note" };
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** The viewer's side of `cdesign check`: same findings, same severities. */
export function Diagnostics({ openSeq }: { openSeq: number }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(0);

  const run = async () => {
    const mine = ++latest.current;
    setReport(null);
    setError("");
    try {
      const r = await fetch("/__cd/diagnostics");
      if (!r.ok) throw new Error();
      const body = await r.json();
      if (latest.current === mine) setReport(body);
    } catch {
      if (latest.current === mine) setError("The check could not run. Try again.");
    }
  };

  useEffect(() => {
    if (!openSeq) return;
    openDialog(dialogRef.current);
    void run();
  }, [openSeq]);

  return (
    <dialog id="check-dialog" ref={dialogRef} aria-labelledby="check-title">
      <h2 id="check-title">Project check</h2>
      <p role="status">
        {error || (!report ? "Checking…" : report.ok ? "No errors or warnings." : `${count(report.errors, "error")}, ${count(report.warnings, "warning")}.`)}
      </p>
      {report && (
        <ul>
          {report.items.map((d, i) => (
            <li key={i} data-severity={d.severity}>
              <b>{LABEL[d.severity]}</b> {d.message}
              <small>{d.fix}</small>
            </li>
          ))}
        </ul>
      )}
      {report && report.omitted > 0 && <p>{report.omitted} more not shown.</p>}
      <div className="setup-actions">
        <button type="button" disabled={!report && !error} onClick={() => void run()}>Check again</button>
        <button type="button" onClick={() => dialogRef.current?.close()}>Close</button>
      </div>
    </dialog>
  );
}
