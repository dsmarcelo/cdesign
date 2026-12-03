import type { MenuItemConstructorOptions } from "electron";

export interface TrayProject {
  id: string;
  name: string;
  url: string;
}

export interface TrayActions {
  showWindow: () => void;
  hideWindow: () => void;
  openProject: (url: string) => void;
  quit: () => void;
}

/** Tray menu: show/hide, project quick-open, Quit. Closing the window only hides it; Quit stops the app. */
export function buildTrayMenu(projects: TrayProject[], windowVisible: boolean, actions: TrayActions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [
    windowVisible
      ? { label: "Hide cdesign", click: actions.hideWindow }
      : { label: "Show cdesign", click: actions.showWindow },
    { type: "separator" },
  ];
  if (projects.length) {
    items.push({
      label: "Projects",
      submenu: projects.map((p) => ({ label: p.name, click: () => actions.openProject(p.url) })),
    });
  } else {
    items.push({ label: "No projects open", enabled: false });
  }
  items.push({ type: "separator" }, { label: "Quit cdesign", click: actions.quit });
  return items;
}
