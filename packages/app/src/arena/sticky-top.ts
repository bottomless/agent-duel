import { createContext, useContext } from "react";

/**
 * Where the review's next sticky row stops, in pixels below the top of the chat: the height of
 * everything already stuck above it. Side by side, the battle's pane headings stick at the top;
 * under them an open file's row in Files changed; under that, its diff's own header. Each level
 * provides its own bottom edge to the one below.
 */
const ArenaStickyTopContext = createContext(0);

export const ArenaStickyTopProvider = ArenaStickyTopContext.Provider;

export function useArenaStickyTop(): number {
  return useContext(ArenaStickyTopContext);
}
