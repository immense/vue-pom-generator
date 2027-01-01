import { describe, expect, it } from "vitest";
import { placeToolbar } from "../plugin/runtime/annotator/toolbar-position";

describe("automatic toolbar placement", () => {
  const toolbar = { width: 340, height: 50 };
  const viewport = { width: 1000, height: 700 };
  const composer = { x: 560, y: 600, width: 440, height: 100 };

  it("keeps the usual bottom right position when clear", () => {
    expect(placeToolbar(toolbar, viewport, 20, [])).toEqual({ left: 640, top: 630 });
  });

  it.each([Number.NaN, Infinity, -1])("rejects an invalid toolbar margin of %s", (margin) => {
    expect(() => placeToolbar(toolbar, viewport, margin, [])).toThrow("--vpg-annotator-edge-offset");
  });

  it("finds a gap along the right edge even if both bottom corners and the header are occupied", () => {
    const filters = { x: 0, y: 560, width: 550, height: 140 };
    const header = { x: 0, y: 0, width: 1000, height: 80 };
    const result = placeToolbar(toolbar, viewport, 20, [filters, composer, header]);
    expect(result.left).toBe(640);
    expect(result.top + toolbar.height).toBeLessThan(composer.y);
    expect(result.top).toBeGreaterThan(500);
  });

  it("uses the clearer edge when controls fill the other side", () => {
    expect(placeToolbar(toolbar, viewport, 20, [{ ...composer, y: 0, height: 700 }])).toEqual({ left: 20, top: 630 });
  });

  it("minimizes overlap on crowded screens and stays deterministic on ties", () => {
    const full = { x: 0, y: 0, ...viewport };
    expect(placeToolbar(toolbar, viewport, 20, [full, composer])).toEqual({ left: 20, top: 630 });
    expect(placeToolbar(toolbar, viewport, 20, [full])).toEqual({ left: 640, top: 630 });
  });

  it("breaks equal coverage ties using clearance, without covering a control for extra padding", () => {
    const full = { x: 0, y: 0, ...viewport };
    const nearRight = { x: 640, y: 600, width: 340, height: 29 };
    const leftButton = { x: 20, y: 630, width: 20, height: 20 };
    const header = { x: 0, y: 0, width: 1000, height: 90 };
    expect(placeToolbar(toolbar, viewport, 20, [full, nearRight])).toEqual({ left: 20, top: 630 });
    expect(placeToolbar(toolbar, viewport, 20, [full, nearRight, leftButton, header])).toEqual({ left: 640, top: 630 });
  });

  it("keeps the drag handle reachable when even the toolbar cannot fit", () => {
    expect(placeToolbar(toolbar, { width: 320, height: 40 }, 20, [])).toEqual({ left: 0, top: 0 });
  });
});
