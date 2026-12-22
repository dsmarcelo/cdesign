import { FRAME_PRESETS, splitState, type FlowFrame, type StackItem } from "./lib";

/** Stack and frame-list operations shared by the canvas, the desktop stack viewer and the phone stack sheet. */

const GAP = 80;
const DEFAULT_SIZE: [number, number] = FRAME_PRESETS["iPhone 18"];

const fileName = (page: string) => splitState(page)[0].split("/").pop()!.replace(/\.(tsx|html)$/, "");

export const frameTitle = (f: FlowFrame) => {
  if (f.title) return f.title;
  const state = splitState(f.page)[1];
  return state ? `${fileName(f.page)} · ${state}` : fileName(f.page);
};
export const itemTitle = (item: StackItem, idx: number) => item.title || fileName(item.page) || `Take ${idx + 1}`;

export const isVariant = (page: string) => page.startsWith("design/prototype/variants/");
/** Takes and duplicates live in their own variant folder; removing one deletes that folder. */
export const isTake = (f: FlowFrame) => [f.page, ...(f.stack ?? []).map((s) => s.page)].some(isVariant);

const slug = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56) || "frame";
export const uniqueId = (frames: FlowFrame[], base: string) => {
  let id = slug(base), n = 2;
  while (frames.some((f) => f.id === id)) id = `${slug(base)}-${n++}`;
  return id;
};
export const nextSlot = (frames: FlowFrame[]) =>
  frames.length ? { x: Math.max(...frames.map((f) => f.x + f.w)) + GAP, y: Math.min(...frames.map((f) => f.y)) } : { x: 0, y: 0 };

/** A new frame for `page`, placed after the others and sized like the last one unless told otherwise. */
export const newFrame = (list: FlowFrame[], page: string, title?: string, size?: { w: number; h: number }): FlowFrame => {
  const last = list.at(-1);
  return {
    id: uniqueId(list, title || fileName(page)),
    page,
    ...(title ? { title } : {}),
    ...nextSlot(list),
    w: size?.w ?? last?.w ?? DEFAULT_SIZE[0],
    h: size?.h ?? last?.h ?? DEFAULT_SIZE[1],
  };
};

/** Splits a stack back into one frame per page; the first keeps the stack's id and place. Null when there is nothing to split. */
export function unstack(list: FlowFrame[], id: string): { frames: FlowFrame[]; expanded: FlowFrame[] } | null {
  const target = list.find((f) => f.id === id);
  if (!target?.stack || target.stack.length < 2) return null;
  const others = list.filter((f) => f.id !== id);
  const expanded: FlowFrame[] = [];
  for (const [i, item] of target.stack.entries()) {
    const all = [...others, ...expanded];
    const slot = i === 0 ? { x: target.x, y: target.y } : nextSlot(all);
    const title = item.page === target.originalPage ? target.title : item.title;
    expanded.push({
      id: i === 0 ? target.id : uniqueId(all, item.title || fileName(item.page)),
      page: item.page, ...(title ? { title } : {}), x: slot.x, y: slot.y, w: target.w, h: target.h,
    });
  }
  return { frames: [...others, ...expanded], expanded };
}

/** Every page a phone can switch to in a frame: its stack, led by the original when the stack does not list it. */
export function stackPages(f: FlowFrame): StackItem[] {
  const items = f.stack?.length ? f.stack : [{ page: f.page, title: f.title }];
  return f.originalPage && !items.some((item) => item.page === f.originalPage)
    ? [{ page: f.originalPage, title: "Original" }, ...items]
    : items;
}

/** The stack entry showing `route` (`file#state`); a state the stack does not list still belongs to its file. */
export function stackIndex(items: StackItem[], route: string): number {
  const exact = items.findIndex((item) => item.page === route);
  return exact >= 0 ? exact : items.findIndex((item) => splitState(item.page)[0] === splitState(route)[0]);
}

/**
 * The frame a phone's open page belongs to. Frames often share a file, or even a page, so `openedId` (the frame
 * last opened or browsed) decides between them; otherwise a variant added to the board would leave its stack.
 * A route that is exactly another frame's page still belongs to that frame.
 */
export function frameOfRoute(frames: FlowFrame[], route: string, openedId?: string | null): FlowFrame | undefined {
  const [file, state] = splitState(route);
  const opened = frames.find((f) => f.id === openedId && stackIndex(stackPages(f), route) >= 0);
  if (opened && (opened.page === route || stackPages(opened).some((item) => item.page === route))) return opened;
  const own = frames.filter((f) => splitState(f.page)[0] === file);
  return own.find((f) => f.page === route)
    ?? opened
    ?? own.find((f) => f.states && Object.hasOwn(f.states, state))
    ?? own[0]
    ?? frames.find((f) => stackIndex(stackPages(f), route) >= 0);
}

/** The design a sideways drag of `dx` px lands on: left is next, one design per 40px after the first 20, stopping at the ends. */
export const swipeTarget = (index: number, count: number, dx: number) => {
  const steps = Math.floor((Math.abs(dx) + 20) / 40);
  return Math.min(count - 1, Math.max(0, index + (dx < 0 ? steps : -steps)));
};
