// Track the provenance of the current draft locally. Only a count leaves the composer.
export class PasteCoverage {
  private text = "";
  private mask = "";

  reset(text = "") {
    this.text = text;
    this.mask = "p".repeat(text.length);
  }

  count(outgoing: string) {
    const trimmed = outgoing.trim();
    if (!trimmed || trimmed !== this.text.trim()) return 0;
    const start = this.text.length - this.text.trimStart().length;
    return this.mask.slice(start, start + trimmed.length).includes("t") ? 0 : trimmed.length;
  }

  // Capture the selection before the edit. Comparing lengths alone misses same-size replacements.
  capture(input: HTMLTextAreaElement) {
    const { value, selectionStart: start, selectionEnd: end } = input;
    const mask = value === this.text ? this.mask : "t".repeat(value.length);
    return (pasted: boolean) => {
      const next = input.value;
      const delta = next.length - value.length;
      // Backspace and forward delete can delete outside the pre-edit selection.
      const left = delta < start - end ? input.selectionStart : start;
      const right = delta < start - end ? left - delta : end;
      const inserted = right - left + delta;
      if (
        inserted < 0 ||
        !next.startsWith(value.slice(0, left)) ||
        !next.endsWith(value.slice(right))
      ) {
        this.reset();
        return;
      }
      this.text = next;
      this.mask = mask.slice(0, left) + (pasted ? "p" : "t").repeat(inserted) + mask.slice(right);
    };
  }

  observe(input: HTMLTextAreaElement) {
    let apply: ((pasted: boolean) => void) | undefined;
    const before = () => {
      apply = this.capture(input);
    };
    const after = (event: Event) => {
      const kind = (event as InputEvent).inputType;
      if (!apply || kind === "historyUndo" || kind === "historyRedo") this.reset();
      else apply(kind === "insertFromPaste");
      apply = undefined;
    };
    input.addEventListener("beforeinput", before);
    input.addEventListener("input", after, true);
    return () => {
      input.removeEventListener("beforeinput", before);
      input.removeEventListener("input", after, true);
    };
  }
}
