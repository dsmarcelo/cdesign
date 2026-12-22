/**
 * Purpose: every clickable control in the viewer chrome.
 * Props: variant "primary" | "secondary" | "ghost" (default) | "danger"; size "sm" (24px) | "md" (28px, default) | "lg" (32px, toolbar) | "touch" (44px, phone sheets);
 *   icon (IconName), label (required for icon-only: becomes aria-label and title), pressed (toggle state), kbd (shortcut shown in title).
 * Slots: children = visible text; omit for an icon-only square button.
 * States: hover fill, pressed (aria-pressed) uses subtle fill + fg text, disabled 40% opacity, focus-visible ring from the root stylesheet.
 */
import type { ReactNode } from "react";
import { Icon, type IconName } from "./Icon";

export type ButtonProps = {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg" | "touch";
  icon?: IconName;
  label?: string;
  kbd?: string;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
  onClick?: () => void;
  children?: ReactNode;
};

const VARIANT = {
  primary: "bg-accent text-accent-fg hover:opacity-90",
  secondary: "bg-surface text-fg border border-line-strong hover:bg-subtle",
  ghost: "text-muted hover:bg-subtle hover:text-fg",
  danger: "bg-bad text-white hover:opacity-90",
};
const SIZE = { sm: "h-6 gap-1 px-2 type-caption", md: "h-7 gap-1.5 px-2.5 type-label", lg: "h-8 gap-1.5 px-2.5 type-label", touch: "h-11 gap-2 px-3 type-body font-medium" };
const SQUARE = { sm: "size-6", md: "size-7", lg: "size-8", touch: "size-11" };

export function Button({ variant = "ghost", size = "md", icon, label, kbd, pressed, disabled, className = "", onClick, children }: ButtonProps) {
  const iconOnly = !children;
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-pressed={pressed} aria-label={iconOnly ? label : undefined}
      title={label ? (kbd ? `${label} (${kbd})` : label) : undefined}
      className={`inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-control transition-colors disabled:pointer-events-none disabled:opacity-40 ${VARIANT[variant]} ${iconOnly ? SQUARE[size] : SIZE[size]} ${pressed ? "!bg-subtle !text-fg" : ""} ${className}`}>
      {icon && <Icon name={icon} size={size === "sm" ? 14 : 16} />}
      {children}
    </button>
  );
}

export function Preview() {
  return (
    <div className="flex flex-col gap-6 p-6 bg-surface">
      {(["primary", "secondary", "ghost", "danger"] as const).map((v) => (
        <div key={v} className="flex items-center gap-3">
          <span className="w-20 type-caption text-muted">{v}</span>
          <Button variant={v} size="sm">Small</Button>
          <Button variant={v}>Medium</Button>
          <Button variant={v} size="lg" icon="plus">With icon</Button>
          <Button variant={v} size="touch">Touch</Button>
          <Button variant={v} icon="comment" label="Comment" kbd="C" />
          <Button variant={v} disabled>Disabled</Button>
        </div>
      ))}
      <div className="flex items-center gap-3"><span className="w-20 type-caption text-muted">pressed</span>
        <Button icon="cursor" label="Select" pressed /><Button icon="hand" label="Hand" /></div>
    </div>
  );
}
