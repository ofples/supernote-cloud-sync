import { describe, expect, it } from "vitest";

import {
  canReuseCloudCopyOnWifi,
  isDeviceOlderThanCloud,
} from "../src/sync/wifi-cloud-baseline";

const now = new Date(2026, 10, 15, 12, 0).getTime();
const laterCloudUpdate = new Date(2026, 10, 10, 5, 0).getTime();

function input(
  overrides: Partial<Parameters<typeof canReuseCloudCopyOnWifi>[0]> = {},
) {
  return {
    cloudUpdateTime: laterCloudUpdate,
    deviceModifiedAt: "2026-11-10 04:27",
    deviceSize: 1234,
    localSize: 1234,
    now,
    ...overrides,
  };
}

describe("canReuseCloudCopyOnWifi", () => {
  it("accepts a live-like device timestamp older than the Cloud update", () => {
    expect(canReuseCloudCopyOnWifi(input())).toBe(true);
  });

  it("uses the end of a reported minute as its timestamp", () => {
    const endOfMinute = new Date(2026, 10, 10, 4, 27, 59, 999).getTime();
    expect(
      canReuseCloudCopyOnWifi(input({ cloudUpdateTime: endOfMinute + 1 })),
    ).toBe(true);
    expect(
      canReuseCloudCopyOnWifi(input({ cloudUpdateTime: endOfMinute })),
    ).toBe(false);
  });

  it("uses the end of a reported second as its timestamp", () => {
    const endOfSecond = new Date(2026, 10, 10, 4, 27, 15, 999).getTime();
    expect(
      canReuseCloudCopyOnWifi(
        input({
          deviceModifiedAt: "2026-11-10 04:27:15",
          cloudUpdateTime: endOfSecond + 1,
        }),
      ),
    ).toBe(true);
    expect(
      canReuseCloudCopyOnWifi(
        input({
          deviceModifiedAt: "2026-11-10 04:27:15",
          cloudUpdateTime: endOfSecond,
        }),
      ),
    ).toBe(false);
  });

  it("rejects a device modified date at or after the Cloud update", () => {
    expect(
      canReuseCloudCopyOnWifi(input({ deviceModifiedAt: "2026-11-10 05:00" })),
    ).toBe(false);
    expect(
      canReuseCloudCopyOnWifi(
        input({
          deviceModifiedAt: "2026-11-11 04:27",
          cloudUpdateTime: new Date(2026, 10, 12).getTime(),
        }),
      ),
    ).toBe(true);
  });

  it.each([undefined, "", "2026-02-30 12:00", "2026-11-10T04:27:00Z"])(
    "rejects missing or malformed device time %s",
    (deviceModifiedAt) => {
      expect(canReuseCloudCopyOnWifi(input({ deviceModifiedAt }))).toBe(false);
    },
  );

  it("rejects invalid Cloud times and invalid or unequal sizes", () => {
    expect(canReuseCloudCopyOnWifi(input({ cloudUpdateTime: now + 1 }))).toBe(
      false,
    );
    expect(canReuseCloudCopyOnWifi(input({ cloudUpdateTime: 0 }))).toBe(false);
    expect(canReuseCloudCopyOnWifi(input({ deviceSize: 0 }))).toBe(false);
    expect(canReuseCloudCopyOnWifi(input({ localSize: 0 }))).toBe(false);
    expect(canReuseCloudCopyOnWifi(input({ localSize: 1235 }))).toBe(false);
    expect(
      canReuseCloudCopyOnWifi(input({ deviceSize: Number.POSITIVE_INFINITY })),
    ).toBe(false);
  });
});

describe("isDeviceOlderThanCloud", () => {
  it("uses the same strict tablet timestamp parsing as Cloud-copy reuse", () => {
    expect(
      isDeviceOlderThanCloud({
        cloudUpdateTime: laterCloudUpdate,
        deviceModifiedAt: "2026-11-10 04:27",
        now,
      }),
    ).toBe(true);
    for (const deviceModifiedAt of [
      undefined,
      "",
      "2026-02-30 12:00",
      "2026-11-10T04:27:00Z",
    ]) {
      expect(
        isDeviceOlderThanCloud({
          cloudUpdateTime: laterCloudUpdate,
          deviceModifiedAt,
          now,
        }),
      ).toBe(false);
    }
  });

  it("rejects invalid or future Cloud timestamps", () => {
    expect(
      isDeviceOlderThanCloud({
        cloudUpdateTime: 0,
        deviceModifiedAt: "2026-11-10 04:27",
        now,
      }),
    ).toBe(false);
    expect(
      isDeviceOlderThanCloud({
        cloudUpdateTime: now + 1,
        deviceModifiedAt: "2026-11-10 04:27",
        now,
      }),
    ).toBe(false);
  });
});
