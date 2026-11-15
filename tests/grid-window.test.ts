import { describe, expect, it } from "vitest";

import {
  gridPageNumbers,
  gridScrollTopForPage,
  planGridWindow,
} from "../src/viewer/grid-window";

describe("planGridWindow", () => {
  it("bounds a thousand-page desktop grid to visible rows plus overscan", () => {
    const plan = planGridWindow({
      pageCount: 1_000,
      scrollTop: 20_000,
      viewportHeight: 720,
      viewportWidth: 800,
    });

    expect(plan.columns).toBe(4);
    expect(plan.mountedPages).toBeLessThanOrEqual(32);
    expect(gridPageNumbers(plan)).toHaveLength(plan.mountedPages);
    expect(plan.startPage).toBeGreaterThan(1);
    expect(plan.endPage).toBeLessThan(1_000);
  });

  it("keeps the final page addressable at the bottom of the grid", () => {
    const plan = planGridWindow({
      pageCount: 1_000,
      scrollTop: Number.MAX_SAFE_INTEGER,
      viewportHeight: 700,
      viewportWidth: 390,
    });

    expect(plan.columns).toBe(2);
    expect(plan.endPage).toBe(1_000);
    expect(gridPageNumbers(plan).at(-1)).toBe(1_000);
    expect(plan.mountedPages).toBeLessThanOrEqual(14);
  });

  it("centers a requested page without mounting preceding cards", () => {
    const geometry = planGridWindow({
      pageCount: 1_000,
      scrollTop: 0,
      viewportHeight: 700,
      viewportWidth: 800,
    });
    const scrollTop = gridScrollTopForPage(500, 700, geometry);
    const centered = planGridWindow({
      pageCount: 1_000,
      scrollTop,
      viewportHeight: 700,
      viewportWidth: 800,
    });

    expect(gridPageNumbers(centered)).toContain(500);
    expect(centered.startPage).toBeGreaterThan(400);
  });

  it("preserves four columns at wide width and zooms by one column per step", () => {
    const base = planGridWindow({
      pageCount: 1_000,
      scrollTop: 0,
      viewportHeight: 700,
      viewportWidth: 800,
    });
    const zoomed = planGridWindow({
      pageCount: 1_000,
      scrollTop: 0,
      viewportHeight: 700,
      viewportWidth: 800,
      zoomStep: 1,
    });

    expect(base.columns).toBe(4);
    expect(base.zoomStep).toBe(0);
    expect(base.maxZoomStep).toBe(3);
    expect(zoomed.columns).toBe(3);
    expect(zoomed.cardWidth).toBeGreaterThan(base.cardWidth);
  });

  it("clamps zoom steps and keeps the grid window anchored to visible pages", () => {
    const zoomed = planGridWindow({
      pageCount: 1_000,
      scrollTop: 20_000,
      viewportHeight: 720,
      viewportWidth: 800,
      zoomStep: 999,
    });

    expect(zoomed.zoomStep).toBe(zoomed.maxZoomStep);
    expect(zoomed.columns).toBe(1);
    expect(zoomed.firstVisiblePage).toBeGreaterThan(1);
    expect(zoomed.startPage).toBeLessThanOrEqual(zoomed.firstVisiblePage);
    expect(zoomed.endPage).toBeGreaterThanOrEqual(zoomed.firstVisiblePage);
    expect(zoomed.mountedPages).toBeLessThan(1_000);
  });

  it("supports start alignment for page navigation", () => {
    const geometry = planGridWindow({
      pageCount: 100,
      scrollTop: 0,
      viewportHeight: 700,
      viewportWidth: 800,
    });

    expect(gridScrollTopForPage(9, 700, geometry, "start")).toBe(
      geometry.rowHeight * 2 + 68,
    );
  });
});
