import { describe, expect, it, vi } from "vitest";

import {
  MobileReaderNavbarVisibility,
  readerToolbarIsCompact,
  readerToolbarNativeActionIdsForPhone,
  readerToolbarPresentation,
  type ReaderToolbarState,
} from "../src/viewer/reader-toolbar";

const state = (
  overrides: Partial<ReaderToolbarState> = {},
): ReaderToolbarState => ({
  mode: "pager",
  theme: "light",
  compact: false,
  selecting: false,
  selectedPages: 0,
  canZoomOut: false,
  canZoomIn: true,
  showZoomControls: true,
  ...overrides,
});

describe("Reader toolbar presentation", () => {
  it("shows pager actions and desktop zoom in a roomy pane", () => {
    const presentation = readerToolbarPresentation(state());

    expect(presentation.visibleActions.map(({ id }) => id)).toEqual([
      "pages",
      "zoom-out",
      "zoom-in",
      "copy-page",
      "copy-notebook",
      "export-current",
      "toggle-theme",
    ]);
    expect(presentation.visibleActions.slice(1, 3)).toMatchObject([
      { id: "zoom-out", disabled: true },
      { id: "zoom-in", disabled: false },
    ]);
    expect(presentation.visibleActions.at(-1)).toMatchObject({
      icon: "moon",
      label: "Switch to dark mode",
    });
    expect(presentation.menuActions).toEqual([]);
  });

  it("leaves pager zoom to gestures on mobile", () => {
    const presentation = readerToolbarPresentation(
      state({ compact: true, showZoomControls: false, canZoomOut: true }),
    );

    expect(presentation.menuActions.map(({ id }) => id)).not.toContain(
      "zoom-out",
    );
    expect(presentation.menuActions.map(({ id }) => id)).not.toContain(
      "zoom-in",
    );
  });

  it("moves the complete pager action group into the compact menu", () => {
    const presentation = readerToolbarPresentation(
      state({ compact: true, canZoomOut: true }),
    );

    expect(presentation.visibleActions).toEqual([]);
    expect(presentation.menuActions.map(({ id }) => id)).toEqual([
      "pages",
      "zoom-out",
      "zoom-in",
      "copy-page",
      "copy-notebook",
      "export-current",
      "toggle-theme",
    ]);
  });

  it("shows contextual grid zoom, selection, export count, and theme actions", () => {
    const presentation = readerToolbarPresentation(
      state({
        mode: "grid",
        selecting: true,
        selectedPages: 3,
        canZoomOut: false,
      }),
    );

    expect(presentation.visibleActions.map(({ id }) => id)).toEqual([
      "back",
      "zoom-out",
      "zoom-in",
      "toggle-selection",
      "export-selected",
      "toggle-theme",
    ]);
    expect(presentation.visibleActions).toMatchObject([
      { id: "back", label: "Back to page" },
      { id: "zoom-out", label: "Zoom out on pages", disabled: true },
      { id: "zoom-in", label: "Zoom in on pages", disabled: false },
      { id: "toggle-selection", icon: "check", label: "Done selecting pages" },
      { id: "export-selected", label: "Export selected (3)", badge: 3 },
      { id: "toggle-theme", icon: "moon", label: "Switch to dark mode" },
    ]);
  });

  it("keeps grid zoom in the compact phone menu and switches theme labels dynamically", () => {
    const presentation = readerToolbarPresentation(
      state({
        mode: "grid",
        theme: "dark",
        compact: true,
        canZoomOut: true,
      }),
    );

    expect(presentation.menuActions.map(({ id }) => id)).toEqual([
      "back",
      "zoom-out",
      "zoom-in",
      "toggle-selection",
      "export-selected",
      "toggle-theme",
    ]);
    expect(presentation.menuActions.at(-1)).toMatchObject({
      id: "toggle-theme",
      icon: "sun",
      label: "Switch to light mode",
    });
  });

  it("keeps a zero badge on the disabled grid export action", () => {
    const presentation = readerToolbarPresentation(state({ mode: "grid" }));

    expect(
      presentation.visibleActions.find(({ id }) => id === "export-selected"),
    ).toMatchObject({
      label: "Export selected (0)",
      disabled: true,
      badge: 0,
    });
  });

  it("compacts from pane width rather than device category", () => {
    expect(readerToolbarIsCompact(480)).toBe(true);
    expect(readerToolbarIsCompact(900)).toBe(false);
  });

  it("does not register individual native actions in the phone header", () => {
    expect(readerToolbarNativeActionIdsForPhone(true)).toEqual([]);
  });

  it("restores bottom navigation only when the owning reader releases it", () => {
    const applyHidden = vi.fn();
    const visibility = new MobileReaderNavbarVisibility<object>(applyHidden);
    const firstReader = {};
    const secondReader = {};

    visibility.sync(firstReader, true);
    visibility.sync(secondReader, true);
    visibility.sync(firstReader, false);
    visibility.sync(secondReader, false);

    expect(applyHidden.mock.calls).toEqual([[true], [false]]);
  });
});
