import { describe, expect, it } from "vitest";

import type { DeviceFileEntry } from "../src/device/device-client";
import { collectDeviceMirrorInventory } from "../src/device/mirror-inventory";

const file = (relativePath: string): DeviceFileEntry => ({
  relativePath,
  name: relativePath.split("/").at(-1)!,
  size: 1,
  isDirectory: false,
});

describe("collectDeviceMirrorInventory", () => {
  it("keeps successful inventory when one selected path is unavailable", async () => {
    const result = await collectDeviceMirrorInventory(
      ["/Note", "/Missing"],
      async (path) => {
        if (path === "/Missing") throw new Error("unavailable");
        return [file("Note/a.note")];
      },
    );

    expect(result).toEqual({
      files: [file("Note/a.note")],
      warnings: ["/Missing: unavailable"],
    });
  });

  it("lists sequentially and deduplicates overlapping paths by exact relative path", async () => {
    const visited: string[] = [];
    const result = await collectDeviceMirrorInventory(
      ["/Note", "/Note/Journal"],
      async (path) => {
        visited.push(path);
        return path === "/Note"
          ? [file("Note/a.note"), file("Note/Journal/b.note")]
          : [file("Note/Journal/b.note"), file("Note/Journal/c.note")];
      },
    );

    expect(visited).toEqual(["/Note", "/Note/Journal"]);
    expect(result.files.map((entry) => entry.relativePath)).toEqual([
      "Note/a.note",
      "Note/Journal/b.note",
      "Note/Journal/c.note",
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("does not list anything when there are no paths", async () => {
    const listFiles = async (): Promise<DeviceFileEntry[]> => {
      throw new Error("should not be called");
    };
    await expect(collectDeviceMirrorInventory([], listFiles)).resolves.toEqual({
      files: [],
      warnings: [],
    });
  });
});
