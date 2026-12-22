/**
 * Purpose: the viewer's 16px stroke icon set (lucide-style, 1.75 stroke).
 * Props: name (IconName), size (default 16), className.
 * Accessibility: decorative (aria-hidden); the control that holds it carries the label.
 */
const PATHS = {
  sidebar: "M3 4h18v16H3zM9 4v16",
  chevronDown: "m6 9 6 6 6-6",
  chevronLeft: "m15 18-6-6 6-6",
  plus: "M12 5v14M5 12h14",
  x: "M18 6 6 18M6 6l12 12",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  sun: "M12 3v2M12 19v2M5 5l1.5 1.5M17.5 17.5 19 19M3 12h2M19 12h2M5 19l1.5-1.5M17.5 6.5 19 5M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
  moon: "M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z",
  pencil: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
  play: "M7 5v14l11-7z",
  cursor: "M5 3l6 16 2.5-6.5L20 10z",
  hand: "M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11V4.5a1.5 1.5 0 0 1 3 0V11M14 11V6.5a1.5 1.5 0 0 1 3 0V14a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7L3 14.5a1.5 1.5 0 0 1 2.5-1.6L8 15",
  comment: "M4 5h16v11H9l-5 4z",
  target: "M12 3v3M12 18v3M3 12h3M18 12h3M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
  zoomIn: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M8 11h6M11 8v6",
  zoomOut: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M8 11h6",
  fit: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  expand: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
  reload: "M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  send: "M12 19V5M5 12l7-7 7 7",
  paperclip: "M20 11.5 12 19.5a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.7 17.2a1.7 1.7 0 0 1-2.4-2.4L15 7",
  file: "M14 3H6v18h12V7zM14 3v4h4",
  folder: "M3 6h6l2 2h10v11H3z",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4",
  check: "M5 12l5 5 9-10",
  share: "M12 3v12M7 8l5-5 5 5M5 14v6h14v-6",
  globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  phone: "M8 3h8v18H8zM11 18h2",
  tablet: "M5 3h14v18H5zM11 18h2",
  desktop: "M3 4h18v12H3zM8 20h8M12 16v4",
  split: "M3 4h7v16H3zM14 4h7v16h-7z",
  sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
  terminal: "M4 6l5 5-5 5M12 18h8",
  agent: "M12 4a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM5 20a7 7 0 0 1 14 0",
  menu: "M4 7h16M4 12h16M4 17h16",
  eye: "M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
  replace: "M4 8h13M13 4l4 4-4 4M20 16H7M11 12l-4 4 4 4",
  unstack: "M4 4h7v7H4zM13 13h7v7h-7zM15 5h4v4M9 19H5v-4",
  layers: "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5",
} as const;

export type IconName = keyof typeof PATHS;
export type IconProps = { name: IconName; size?: number; className?: string };

export function Icon({ name, size = 16, className = "" }: IconProps) {
  const filled = name === "play";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={`shrink-0 ${className}`}
      fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name]} />
    </svg>
  );
}

export function Preview() {
  return (
    <div className="grid grid-cols-8 gap-3 p-6 bg-surface text-muted">
      {(Object.keys(PATHS) as IconName[]).map((n) => (
        <div key={n} className="flex flex-col items-center gap-2 rounded-card border border-line p-3">
          <Icon name={n} className="text-fg" /><span className="type-caption">{n}</span>
        </div>
      ))}
    </div>
  );
}
