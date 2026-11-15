import { describe, expect, it } from "vitest";

import type { CloudItem } from "../src/cloud/types";
import { resolveCloudMirrorFolder } from "../src/cloud/mirror-folder-resolver";

const folder = (id: string, fileName: string): CloudItem => ({
  id,
  directoryId: "0",
  fileName,
  isFolder: true,
  md5: "",
  size: 0,
  createTime: 0,
  updateTime: 0,
});

describe("resolveCloudMirrorFolder", () => {
  it("returns existing IDs and resolves path-only selections from Cloud root", async () => {
    const directories: Record<string, CloudItem[]> = {
      "0": [folder("notes", "Notes")],
      notes: [folder("journal", "Journal")],
    };
    const listDirectory = async (id: string) => directories[id] ?? [];

    await expect(
      resolveCloudMirrorFolder("ready", "/missing", listDirectory),
    ).resolves.toBe("ready");
    await expect(
      resolveCloudMirrorFolder(null, "/", listDirectory),
    ).resolves.toBe("0");
    await expect(
      resolveCloudMirrorFolder(null, "/Notes/Journal", listDirectory),
    ).resolves.toBe("journal");
  });

  it("reports missing or ambiguous path components and matches names exactly", async () => {
    const directories: Record<string, CloudItem[]> = {
      "0": [
        folder("lower", "notes"),
        folder("one", "Notes"),
        folder("two", "Notes"),
      ],
    };
    const listDirectory = async (id: string) => directories[id] ?? [];

    await expect(
      resolveCloudMirrorFolder(null, "/Missing", listDirectory),
    ).rejects.toThrow(/not found/i);
    await expect(
      resolveCloudMirrorFolder(null, "/Notes/Journal", listDirectory),
    ).rejects.toThrow(/ambiguous/i);
    await expect(
      resolveCloudMirrorFolder(null, "/notes", listDirectory),
    ).resolves.toBe("lower");
  });
});
