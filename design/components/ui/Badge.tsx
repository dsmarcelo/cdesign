/**
 * Purpose: small status labels. Badge = text pill (comment status, access mode); StatusDot = 8px live indicator.
 * Props (Badge): tone "neutral" (default) | "ok" | "warn" | "bad" | "draft"; children = label.
 * Props (StatusDot): tone as above; pulse (default false) for in-progress work.
 * Rule: tone always carries a text label nearby; colour alone never conveys state.
 */
import type { ReactNode } from "react";

export type Tone = "neutral" | "ok" | "warn" | "bad" | "draft";
export type BadgeProps = { tone?: Tone; children: ReactNode };

const PILL: Record<Tone, string> = {
  neutral: "bg-subtle text-muted",
  ok: "bg-ok/15 text-ok",
  warn: "bg-warn/15 text-warn",
  bad: "bg-bad/15 text-bad",
  draft: "bg-draft/15 text-draft",
};
const DOT: Record<Tone, string> = { neutral: "bg-faint", ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", draft: "bg-draft" };

export function Badge({ tone = "neutral", children }: BadgeProps) {
  return <span className={`inline-flex h-5 items-center gap-1 rounded-full px-2 type-caption font-medium ${PILL[tone]}`}>{children}</span>;
}

export function StatusDot({ tone = "neutral", pulse = false }: { tone?: Tone; pulse?: boolean }) {
  return (
    <span className="relative inline-flex size-2 shrink-0">
      {pulse && <span className={`absolute inset-0 animate-ping rounded-full opacity-60 ${DOT[tone]}`} />}
      <span className={`relative size-2 rounded-full ${DOT[tone]}`} />
    </span>
  );
}

export function Preview() {
  return (
    <div className="flex flex-col gap-4 p-6 bg-surface">
      <div className="flex gap-2"><Badge tone="draft">Draft</Badge><Badge tone="warn">Queued</Badge><Badge>Sent</Badge><Badge tone="ok">Done</Badge><Badge tone="bad">Missing</Badge></div>
      <div className="flex items-center gap-4 type-label text-muted">
        <span className="flex items-center gap-2"><StatusDot tone="ok" />Agent connected</span>
        <span className="flex items-center gap-2"><StatusDot tone="warn" pulse />Working</span>
        <span className="flex items-center gap-2"><StatusDot />Offline</span>
      </div>
    </div>
  );
}
