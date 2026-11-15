import { describe, expect, it, vi } from "vitest";

import {
  InstanceStateStore,
  emptyInstanceState,
} from "../src/sync/instance-state";
import { emptyPairBaseline } from "../src/sync/pair-sync-service";

class MemoryLocalStorage {
  value: unknown = null;
  readonly loadLocalStorage = vi.fn(() => this.value);
  readonly saveLocalStorage = vi.fn((_key: string, value: unknown) => {
    this.value = value;
  });
}

describe("InstanceStateStore", () => {
  it("defaults execution and authentication to safe device-local values", () => {
    const storage = new MemoryLocalStorage();

    const state = new InstanceStateStore(storage).load();
    expect(state).toEqual(emptyInstanceState());
    expect(state.reuseCloudCopiesOnWifi).toBe(false);
  });

  it("round-trips session, controls, Pair state, and device-local diagnostics", () => {
    const storage = new MemoryLocalStorage();
    const store = new InstanceStateStore(storage);
    const state = {
      ...emptyInstanceState(),
      sessionToken: "secret",
      readerTheme: "light" as const,
      autoSyncMinutes: 30,
      runAutomationsOnThisDevice: true,
      reuseCloudCopiesOnWifi: true,
      lastSendDestination: {
        directoryId: "destination",
        remotePath: "Document/Shared",
      },
      pairBaselines: {
        pair: {
          ...emptyPairBaseline(),
          initialized: true,
        },
      },
      performanceDiagnostics: {
        active: [
          {
            id: "notebook-open-1",
            kind: "notebook-open" as const,
            scope: "opaque-scope",
            startedAtMs: 100,
          },
        ],
        recent: [],
      },
    };

    store.save(state);

    expect(store.load()).toEqual(state);
  });

  it("migrates older state and filters malformed Wi-Fi entries without losing Cloud or Pair data", () => {
    const storage = new MemoryLocalStorage();
    const oldState = {
      ...emptyInstanceState(),
      sessionToken: "cloud-token",
      pairBaselines: { pair: { ...emptyPairBaseline(), initialized: true } },
    } as Record<string, unknown>;
    delete oldState.wifiConflicts;
    delete oldState.wifiAcknowledgements;
    storage.value = oldState;
    expect(new InstanceStateStore(storage).load()).toMatchObject({
      sessionToken: "cloud-token",
      pairBaselines: { pair: { initialized: true } },
      wifiConflicts: {},
      wifiAcknowledgements: {},
    });

    storage.value = {
      ...emptyInstanceState(),
      sessionToken: "cloud-token",
      pairBaselines: { pair: { ...emptyPairBaseline(), initialized: true } },
      wifiConflicts: {
        malformed: { id: 5 },
        valid: {
          id: "source::folder%2Ffile.pdf",
          address: "http://192.0.2.1:8089",
          source: "http://192.0.2.1:8089",
          vaultPath: "Notes/file.md",
          localMd5: "abc",
          file: {
            relativePath: "Document/file.pdf",
            name: "file.pdf",
            size: 10,
            modifiedAt: "2026-11-15 10:00",
            isDirectory: false,
          },
        },
      },
      wifiAcknowledgements: { malformed: { file: { relativePath: "../bad" } } },
    };
    expect(new InstanceStateStore(storage).load()).toMatchObject({
      sessionToken: "cloud-token",
      pairBaselines: { pair: { initialized: true } },
      wifiConflicts: { valid: { id: "source::folder%2Ffile.pdf" } },
      wifiAcknowledgements: {},
    });
  });

  it("rebuilds safely when device-local state is corrupt", () => {
    const storage = new MemoryLocalStorage();
    storage.value = {
      version: 1,
      sessionToken: 42,
      autoSyncMinutes: "hourly",
    };

    expect(new InstanceStateStore(storage).load()).toEqual(
      emptyInstanceState(),
    );
  });

  it("migrates legacy synced values only when no local state exists", () => {
    const storage = new MemoryLocalStorage();
    const store = new InstanceStateStore(storage);

    const migrated = store.load({
      sessionToken: "legacy-token",
      autoSyncMinutes: 60,
    });

    expect(migrated).toMatchObject({
      sessionToken: "legacy-token",
      autoSyncMinutes: 60,
      runAutomationsOnThisDevice: false,
    });
    expect(storage.saveLocalStorage).toHaveBeenCalledOnce();

    storage.value = {
      ...emptyInstanceState(),
      sessionToken: "local-token",
      autoSyncMinutes: 5,
    };
    expect(
      store.load({ sessionToken: "ignored", autoSyncMinutes: 90 }),
    ).toMatchObject({
      sessionToken: "local-token",
      autoSyncMinutes: 5,
    });
  });
});
