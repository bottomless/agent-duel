import { afterEach, expect, it } from "vitest";
import { encodeTerminalOutput, TerminalEmulatorRuntime } from "./terminal-emulator-runtime";

const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
let cleanup = () => {};
afterEach(() => cleanup());

it("gives its graphics context back while hidden and draws again at the same size", async () => {
  const root = document.createElement("div");
  root.style.cssText = "position:fixed;left:0;top:0;width:640px;height:320px";
  const host = document.createElement("div");
  host.style.cssText = "width:100%;height:100%";
  root.appendChild(host);
  document.body.appendChild(root);
  const sizes: string[] = [];
  const runtime = new TerminalEmulatorRuntime();
  runtime.setCallbacks({
    callbacks: { onResize: (size) => void sizes.push(`${size.cols}x${size.rows}`) },
  });
  runtime.mount({
    root,
    host,
    scrollback: 1_000,
    theme: { background: "#000", foreground: "#fff" },
  });
  cleanup = () => {
    runtime.unmount();
    root.remove();
  };
  const contexts = () =>
    [...host.querySelectorAll("canvas")].filter((canvas) => canvas.getContext("webgl2")).length;

  // Past the refits that follow a mount.
  await wait(2_600);
  expect(contexts()).toBe(1);
  const before = sizes.at(-1);
  sizes.length = 0;

  root.style.display = "none";
  await wait(10_500);
  expect(contexts()).toBe(0);
  runtime.write({ data: encodeTerminalOutput("while hidden") });
  await wait(100);

  root.style.display = "block";
  await wait(200);
  expect(contexts()).toBe(1);
  // The program in the terminal never hears of a size it did not have.
  expect(sizes.filter((size) => size !== before)).toEqual([]);
  expect(window.__paseoTerminal?.buffer.active.getLine(0)?.translateToString(true)).toBe(
    "while hidden",
  );
}, 30_000);
