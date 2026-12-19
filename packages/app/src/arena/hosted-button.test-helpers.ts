/** `Element.prototype`, in a browser that may not have `moveBefore`. */
export interface MovingElement {
  moveBefore?: (this: Element, node: Node, child: Node | null) => void;
}

interface Page {
  window: Window;
  told: Record<string, unknown>[];
}

const realWindow = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow");
const pages = new WeakMap<HTMLIFrameElement, Page>();

function pageOf(frame: HTMLIFrameElement): Page {
  const known = pages.get(frame);
  if (known) return known;
  const backing = document.createElement("iframe");
  backing.dataset.backing = "true";
  document.body.appendChild(backing);
  const window = realWindow?.get?.call(backing) as Window;
  const page: Page = { window, told: [] };
  window.postMessage = (message: Record<string, unknown>) => void page.told.push(message);
  pages.set(frame, page);
  return page;
}

/**
 * Makes jsdom keep a hosted page through a move, as Electron's browser does. jsdom has no
 * `moveBefore` and gives a frame a new window each time the frame moves in the document, so here
 * each frame keeps one window, taken from a frame of its own that never moves. Call it in
 * `beforeEach` and what it returns in `afterEach`.
 */
export function keepHostedPages(): () => void {
  Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
    configurable: true,
    get(this: HTMLIFrameElement) {
      return this.dataset.backing ? realWindow?.get?.call(this) : pageOf(this).window;
    },
  });
  const prototype: MovingElement = Element.prototype;
  prototype.moveBefore = function (node, child) {
    this.insertBefore(node, child);
  };
  return () => {
    delete prototype.moveBefore;
    if (realWindow) Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", realWindow);
    for (const backing of document.querySelectorAll("iframe[data-backing]")) backing.remove();
  };
}

/** What the app has told the page in `frame` since this was last called for it. */
export function toldHostedPage(frame: HTMLIFrameElement): Record<string, unknown>[] {
  return pageOf(frame).told.splice(0);
}
