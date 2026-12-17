/**
 * Every Lucide icon, for a plugin that names one. Evaluating them all takes about 30 MB, so the
 * require waits for the first name; the app's own icons are imported one by one
 * (babel/lucide-imports.cjs).
 */
export function allLucideIcons(): typeof import("lucide-react-native") {
  return require("lucide-react-native");
}
