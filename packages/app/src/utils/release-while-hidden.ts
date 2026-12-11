/** Long enough that switching back and forth between tabs redraws nothing. */
const RELEASE_AFTER_MS = 10_000;

/**
 * Frees what an element draws with once it has been hidden for a while, and restores it before the
 * first paint when it shows again. Kept panes hide with `display: none`, which the element's own
 * resize observer sees as no size at all. Call `update` from that observer.
 */
export function createHiddenRelease(input: { release: () => void; restore: () => void }) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let released = false;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    released: () => released,
    update(size: { width: number; height: number }) {
      if (size.width > 0 && size.height > 0) {
        cancel();
        if (!released) return;
        released = false;
        input.restore();
        return;
      }
      if (released || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        released = true;
        input.release();
      }, RELEASE_AFTER_MS);
    },
    dispose: cancel,
  };
}
