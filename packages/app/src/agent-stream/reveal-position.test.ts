import { describe, expect, it } from "vitest";
import { revealHoldDelta, revealScrollDelta } from "./reveal-position";

const viewport = { top: 100, bottom: 700 };

describe("revealScrollDelta", () => {
  it("leaves an element that is fully in view where it is", () => {
    expect(revealScrollDelta({ viewport, element: { top: 180, bottom: 620 } })).toBe(0);
  });

  it("scrolls up to an element above the viewport", () => {
    expect(revealScrollDelta({ viewport, element: { top: -900, bottom: -460 } })).toBe(-1012);
  });

  it("scrolls down to an element below the viewport", () => {
    expect(revealScrollDelta({ viewport, element: { top: 1500, bottom: 1940 } })).toBe(1388);
  });

  it("brings the top of a partly hidden element into view", () => {
    expect(revealScrollDelta({ viewport, element: { top: 60, bottom: 500 } })).toBe(-52);
    expect(revealScrollDelta({ viewport, element: { top: 400, bottom: 840 } })).toBe(288);
  });

  it("leaves an element that covers the viewport where it is", () => {
    expect(revealScrollDelta({ viewport, element: { top: 40, bottom: 900 } })).toBe(0);
  });
});

describe("revealHoldDelta", () => {
  it("keeps the element's top where it was while its end shows", () => {
    expect(revealHoldDelta({ viewport, element: { top: 330, bottom: 680 }, heldTop: 300 })).toBe(
      30,
    );
  });

  it("moves a grown element up until its end shows", () => {
    expect(revealHoldDelta({ viewport, element: { top: 300, bottom: 760 }, heldTop: 300 })).toBe(
      60,
    );
  });

  it("stops a grown element under the viewport's top, as a reveal leaves it", () => {
    expect(revealHoldDelta({ viewport, element: { top: 300, bottom: 1200 }, heldTop: 300 })).toBe(
      188,
    );
  });

  it("keeps the top of an element that already starts under the viewport's top", () => {
    expect(revealHoldDelta({ viewport, element: { top: 112, bottom: 900 }, heldTop: 112 })).toBe(0);
  });
});
