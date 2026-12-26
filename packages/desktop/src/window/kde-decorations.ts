import { app } from "electron";

export function pinKdeDecorations(): void {
  if (!process.env.XDG_CURRENT_DESKTOP?.split(":").includes("KDE")) return;

  // GTK can unload KDE's module while its window_decorations.css watcher still calls into it.
  const moduleName = "window-decorations-gtk-module";
  const previous = process.env.GTK_MODULES;
  if (previous?.split(":").includes(moduleName)) return;

  process.env.GTK_MODULES = previous ? `${previous}:${moduleName}` : moduleName;
  app.once("ready", () => {
    if (previous === undefined) delete process.env.GTK_MODULES;
    else process.env.GTK_MODULES = previous;
  });
}
