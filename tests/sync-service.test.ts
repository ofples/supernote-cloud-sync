import { describe, expect, it, vi } from "vitest";
import SparkMD5 from "spark-md5";

import type { CloudFile, DownloadDescriptor } from "../src/cloud/types";
import type { DeviceFileEntry } from "../src/device/device-client";
import type {
  NotebookDescriptor,
  NotebookSessionProvider,
} from "../src/note/notebook-service";
import { emptyManifest, type SyncManifestFile } from "../src/sync/manifest";
import type { CloudMirrorConflict } from "../src/sync/cloud-mirror-conflict";
import type { WifiMirrorConflict } from "../src/sync/wifi-mirror-conflict";
import {
  allocateMirrorPaths,
  shouldRemoveMissingMirrorEntry,
  SyncService,
} from "../src/sync/sync-service";
import type { VaultStore } from "../src/sync/vault-store";

class MemoryVault implements VaultStore {
  readonly text = new Map<string, string>();
  readonly binary = new Map<string, Uint8Array>();

  async exists(path: string): Promise<boolean> {
    return this.text.has(path) || this.binary.has(path);
  }

  async getRevision(path: string): Promise<string | null> {
    return this.text.get(path) ?? null;
  }

  async readText(path: string): Promise<string | null> {
    return this.text.get(path) ?? null;
  }

  async readBinary(path: string): Promise<Uint8Array | null> {
    return this.binary.get(path) ?? null;
  }

  async writeText(path: string, content: string): Promise<void> {
    this.text.set(path, content);
  }

  async writeBinary(path: string, content: Uint8Array): Promise<void> {
    this.binary.set(path, content);
  }

  async listFiles(path: string): Promise<string[]> {
    const prefix = `${path}/`;
    return [...this.binary.keys(), ...this.text.keys()].filter(
      (filePath) => filePath === path || filePath.startsWith(prefix),
    );
  }

  async delete(path: string): Promise<void> {
    this.text.delete(path);
    this.binary.delete(path);
  }
}

const file: CloudFile = {
  id: "42",
  directoryId: "7",
  fileName: "7 July 2026.note",
  isFolder: false,
  md5: "listing-md5",
  size: 100,
  createTime: 1,
  updateTime: 2,
};

const descriptor: DownloadDescriptor = {
  url: "https://download.example/7-July-2026.note",
  md5: SparkMD5.ArrayBuffer.hash(new Uint8Array([9]).buffer),
};

const bytesMd5 = (bytes: Uint8Array): string =>
  SparkMD5.ArrayBuffer.hash(bytes.slice().buffer as ArrayBuffer);

const deviceFile = (
  overrides: Partial<DeviceFileEntry> = {},
): DeviceFileEntry => ({
  relativePath: "Note/Journal/2026/7 July 2026.note",
  name: "7 July 2026.note",
  size: 2,
  modifiedAt: "2026-07-24 12:00:00",
  isDirectory: false,
  ...overrides,
});

const createNotebooks = (
  pageCount = 12,
): NotebookSessionProvider & {
  open: ReturnType<typeof vi.fn<NotebookSessionProvider["open"]>>;
} => {
  const open = vi.fn<NotebookSessionProvider["open"]>(
    async ({ path, revision }) => {
      const descriptor: NotebookDescriptor = {
        path,
        revision,
        pageCount,
        devicePage: null,
        pages: Array.from({ length: pageCount }, (_, index) => ({
          pageNumber: index + 1,
          fingerprint: `page-${index + 1}`,
          recognitionText: null,
          recognitionSpans: [],
        })),
        textBoxes: [],
      };
      return {
        descriptor,
        retain: vi.fn(() => {
          throw new Error("Unexpected lease retention");
        }),
        bitmap: vi.fn(),
        thumbnailBitmap: vi.fn(),
        renderPng: vi.fn(),
        updateView: vi.fn(),
        close: vi.fn(),
      };
    },
  );
  return { open };
};

const createService = (
  vault: MemoryVault,
  downloadDescriptor: DownloadDescriptor = descriptor,
  now = () => new Date("2026-07-24T12:00:00Z"),
) => {
  const cloud = {
    getDownloadDescriptor: vi.fn(async () => downloadDescriptor),
    download: vi.fn(async () => new Uint8Array([9])),
  };
  const notebooks = createNotebooks();
  return {
    cloud,
    notebooks,
    service: new SyncService({
      cloud,
      vault,
      notebooks,
      targetFolder: "supernote",
      now,
    }),
  };
};

const prepareCloudConflict = async (
  vault: MemoryVault,
  service: SyncService,
  manifest: ReturnType<typeof emptyManifest>,
  localBytes = new Uint8Array([1, 2]),
) => {
  const remotePath = "/Note/Journal/2026/7 July 2026.note";
  const conflictFile = { ...file, md5: descriptor.md5 };
  await service.mirrorFile({ file: conflictFile, remotePath }, manifest);
  const entry = manifest.files[conflictFile.id]!;
  await vault.writeBinary(entry.vaultPath, localBytes);
  const conflict: CloudMirrorConflict = {
    id: file.id,
    file: conflictFile,
    remotePath,
    vaultPath: entry.vaultPath,
    localMd5: bytesMd5(localBytes),
    cloudMd5: descriptor.md5,
  };
  return { conflict, entry, localBytes };
};

describe("SyncService mirror", () => {
  it("only removes an absent remote file after a complete Mirror snapshot", () => {
    const entry: SyncManifestFile = {
      remoteId: "42",
      directoryId: "7",
      fileName: "Journal.note",
      remotePath: "/Note/Journal.note",
      md5: "md5",
      updateTime: 2,
      vaultPath: "supernote/Note/Journal.note",
      syncedAt: "2026-07-24T12:00:00.000Z",
    };
    const snapshot = {
      complete: true,
      remoteIds: new Set<string>(),
      remoteFolders: ["/Note"],
    };

    expect(shouldRemoveMissingMirrorEntry(entry, snapshot)).toBe(true);
    expect(
      shouldRemoveMissingMirrorEntry(entry, {
        ...snapshot,
        complete: false,
      }),
    ).toBe(false);
    expect(
      shouldRemoveMissingMirrorEntry(entry, {
        ...snapshot,
        remoteIds: new Set(["42"]),
      }),
    ).toBe(false);
    expect(
      shouldRemoveMissingMirrorEntry(entry, {
        ...snapshot,
        remoteFolders: ["/Document"],
      }),
    ).toBe(false);
  });

  it("allocates stable writable paths for unsafe and colliding remote names", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const cases = [
      { id: "lt", name: "draft<.pdf" },
      { id: "gt", name: "draft>.pdf" },
      { id: "colon", name: "draft:.pdf" },
      { id: "quote", name: 'draft".pdf' },
      { id: "pipe", name: "draft|.pdf" },
      { id: "question", name: "draft?.pdf" },
      { id: "star", name: "draft*.pdf" },
      { id: "control", name: "draft\u0001.pdf" },
      { id: "dot", name: "draft.pdf." },
      { id: "space", name: "draft.pdf " },
      { id: "reserved", name: "CON.note" },
      { id: "backslash", name: "folder\\child.pdf" },
      { id: "case-upper", name: "Report.pdf" },
      { id: "case-lower", name: "report.pdf" },
    ];
    const inputs = cases.map((input) => ({
      file: {
        ...file,
        id: input.id,
        fileName: input.name,
      },
      remotePath: `/Document/${input.name}`,
    }));
    service.planMirrorPaths(inputs);

    const paths: string[] = [];
    for (const input of inputs) {
      const result = await service.mirrorFile(input, manifest);
      paths.push(result.vaultPath);
    }

    expect(new Set(paths.map((path) => path.toLocaleLowerCase())).size).toBe(
      cases.length,
    );
    for (const path of paths) {
      expect(
        [...path].some(
          (character) =>
            character.charCodeAt(0) <= 31 || '\\<>:"|?*'.includes(character),
        ),
      ).toBe(false);
      expect(path.split("/").at(-1)).not.toMatch(/[. ]$/);
    }
    expect(paths).toContain("supernote/Document/_CON.note");
    expect(paths).toContain("supernote/Document/folder_child.pdf");
    expect(paths).toEqual([
      "supernote/Document/draft_~6c74.pdf",
      "supernote/Document/draft_~6774.pdf",
      "supernote/Document/draft_~636f6c6f6e.pdf",
      "supernote/Document/draft_~71756f7465.pdf",
      "supernote/Document/draft_~70697065.pdf",
      "supernote/Document/draft_~7175657374696f6e.pdf",
      "supernote/Document/draft_~73746172.pdf",
      "supernote/Document/draft_~636f6e74726f6c.pdf",
      "supernote/Document/draft~646f74.pdf_",
      "supernote/Document/draft~7370616365.pdf_",
      "supernote/Document/_CON.note",
      "supernote/Document/folder_child.pdf",
      "supernote/Document/Report~636173652d7570706572.pdf",
      "supernote/Document/report~636173652d6c6f776572.pdf",
    ]);
    expect(paths.filter((path) => /report/i.test(path))).toEqual([
      "supernote/Document/Report~636173652d7570706572.pdf",
      "supernote/Document/report~636173652d6c6f776572.pdf",
    ]);
    expect(manifest.files.backslash?.remotePath).toBe(
      "/Document/folder\\child.pdf",
    );

    const repeated = await service.mirrorFile(
      {
        file: {
          ...file,
          id: "case-lower",
          fileName: "report.pdf",
        },
        remotePath: "/Document/report.pdf",
      },
      manifest,
    );
    expect(repeated).toMatchObject({
      status: "skipped",
      vaultPath: "supernote/Document/report~636173652d6c6f776572.pdf",
    });
  });

  it("allocates the same collision targets regardless of listing order", () => {
    const inputs = [
      {
        file: { ...file, id: "upper", fileName: "Report.pdf" },
        remotePath: "/Document/Report.pdf",
      },
      {
        file: { ...file, id: "lower", fileName: "report.pdf" },
        remotePath: "/Document/report.pdf",
      },
      {
        file: { ...file, id: "natural", fileName: "Report~7570706572.pdf" },
        remotePath: "/Document/Report~7570706572.pdf",
      },
    ];

    expect([...allocateMirrorPaths("supernote", inputs)].sort()).toEqual(
      [...allocateMirrorPaths("supernote", [...inputs].reverse())].sort(),
    );
    expect(
      new Set(
        [...allocateMirrorPaths("supernote", inputs).values()].map((path) =>
          path.toLocaleLowerCase(),
        ),
      ).size,
    ).toBe(inputs.length);
  });

  it("mutates a caller-owned manifest without loading or saving it", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const readManifest = vi.spyOn(vault, "readText");
    const writeManifest = vi.spyOn(vault, "writeText");
    const manifest = emptyManifest();

    await service.mirrorFile(
      {
        file,
        remotePath: "/Note/Journal/2026/7 July 2026.note",
      },
      manifest,
    );

    expect(manifest.files["42"]).toMatchObject({
      remoteId: "42",
      md5: descriptor.md5,
    });
    expect(readManifest).not.toHaveBeenCalled();
    expect(writeManifest).not.toHaveBeenCalled();
  });

  it("mirrors the device folder tree without generated artifacts", async () => {
    const vault = new MemoryVault();
    const { notebooks, service } = createService(vault);

    await expect(
      service.mirrorFile({
        file,
        remotePath: "/Note/Journal/2026/7 July 2026.note",
      }),
    ).resolves.toEqual({
      status: "mirrored",
      vaultPath: "supernote/Note/Journal/2026/7 July 2026.note",
      pageCount: 12,
    });

    expect([...vault.binary.keys()]).toEqual([
      "supernote/Note/Journal/2026/7 July 2026.note",
    ]);
    expect(notebooks.open).toHaveBeenCalledWith(
      expect.objectContaining({ transfer: "copy" }),
    );
    expect(
      JSON.parse(vault.text.get("supernote/.sync-manifest.json") ?? "{}"),
    ).toEqual({
      version: 1,
      files: {
        "42": {
          remoteId: "42",
          directoryId: "7",
          fileName: "7 July 2026.note",
          remotePath: "/Note/Journal/2026/7 July 2026.note",
          md5: descriptor.md5,
          updateTime: 2,
          pageCount: 12,
          vaultPath: "supernote/Note/Journal/2026/7 July 2026.note",
          syncedAt: "2026-07-24T12:00:00.000Z",
        },
      },
    });
  });

  it("reports checking without a downloading stage for an unchanged Cloud copy", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const manifest = emptyManifest();
    const input = { file, remotePath: "/Note/Journal/2026/7 July 2026.note" };
    await service.mirrorFile(input, manifest);
    const progress: string[] = [];

    await expect(
      service.mirrorFile(input, manifest, false, (stage) =>
        progress.push(stage),
      ),
    ).resolves.toMatchObject({ status: "skipped" });

    expect(progress).toEqual(["checking"]);
    expect(cloud.download).toHaveBeenCalledTimes(1);
  });

  it("reports checking then downloading immediately before the Cloud transfer", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const events: string[] = [];
    cloud.download.mockImplementationOnce(async () => {
      events.push("download");
      return new Uint8Array([9]);
    });

    await service.mirrorFile(
      { file, remotePath: "/Note/Journal/2026/7 July 2026.note" },
      emptyManifest(),
      false,
      (stage) => events.push(stage),
    );

    expect(events).toEqual(["checking", "downloading", "download"]);
  });

  it("arbitrates Cloud and Wi-Fi revisions until they converge", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const input = { file, remotePath: "/Note/Journal/2026/7 July 2026.note" };
    const manifest = emptyManifest();
    const wifiBytes = new Uint8Array([3, 4]);

    await service.mirrorFile(input, manifest);
    const cloudEntry = manifest.files[file.id]!;
    const wifi = deviceFile({ size: wifiBytes.length });
    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        "192.168.1.20:8089",
        async () => wifiBytes,
        manifest,
      ),
    ).resolves.toMatchObject({
      status: "mirrored",
      vaultPath: cloudEntry.vaultPath,
    });
    expect(manifest.files[file.id]).toMatchObject({
      md5: bytesMd5(wifiBytes),
      awaitingCloud: true,
      deviceRevision: { md5: bytesMd5(wifiBytes) },
    });

    await expect(
      service.removeMirroredFile(file.id, manifest),
    ).resolves.toMatchObject({
      status: "protected",
      vaultPath: cloudEntry.vaultPath,
    });
    const progress: string[] = [];
    await expect(
      service.mirrorFile(input, manifest, false, (stage) =>
        progress.push(stage),
      ),
    ).resolves.toMatchObject({
      status: "source-conflict",
      vaultPath: cloudEntry.vaultPath,
    });
    expect(progress).toEqual(["checking"]);
    expect(cloud.download).toHaveBeenCalledTimes(1);

    cloud.getDownloadDescriptor.mockResolvedValueOnce({
      url: "https://download.example/matching.note",
      md5: bytesMd5(wifiBytes),
    });
    await expect(service.mirrorFile(input, manifest)).resolves.toMatchObject({
      status: "skipped",
      vaultPath: cloudEntry.vaultPath,
    });
    expect(manifest.files[file.id]).not.toHaveProperty("awaitingCloud");
    expect(manifest.files[file.id]?.md5).toBe(bytesMd5(wifiBytes));

    const updatedCloudBytes = new Uint8Array([5, 6]);
    cloud.getDownloadDescriptor.mockResolvedValueOnce({
      url: "https://download.example/newer.note",
      md5: bytesMd5(updatedCloudBytes),
    });
    cloud.download.mockResolvedValueOnce(updatedCloudBytes);
    await expect(service.mirrorFile(input, manifest)).resolves.toMatchObject({
      status: "mirrored",
      vaultPath: cloudEntry.vaultPath,
    });
    expect(vault.binary.get(cloudEntry.vaultPath)).toEqual(updatedCloudBytes);

    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({
          size: wifiBytes.length,
          modifiedAt: "2026-07-25 08:00:00",
        }),
        "192.168.1.20:8089",
        async () => wifiBytes,
        manifest,
      ),
    ).resolves.toMatchObject({ status: "source-conflict" });
    expect(vault.binary.get(cloudEntry.vaultPath)).toEqual(updatedCloudBytes);
  });

  it("keeps the existing Cloud copy when a replacement transfer fails", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const manifest = emptyManifest();
    const input = { file, remotePath: "/Note/Journal/2026/7 July 2026.note" };
    await service.mirrorFile(input, manifest);
    const original = vault.binary.get(manifest.files[file.id]!.vaultPath);
    const replacement = new Uint8Array([5, 6]);
    cloud.getDownloadDescriptor.mockResolvedValueOnce({
      url: "https://download.example/replacement.note",
      md5: bytesMd5(replacement),
    });
    cloud.download.mockRejectedValueOnce(new Error("network interrupted"));
    const progress: string[] = [];

    await expect(
      service.mirrorFile(input, manifest, false, (stage) =>
        progress.push(stage),
      ),
    ).rejects.toThrow("network interrupted");

    expect(progress).toEqual(["checking", "downloading"]);
    expect(vault.binary.get(manifest.files[file.id]!.vaultPath)).toEqual(
      original,
    );
  });

  it("adopts a device-first note at the same path and retains export and watch metadata", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const manifest = emptyManifest();
    const wifiBytes = new Uint8Array([3, 4]);
    const wifiMd5 = bytesMd5(wifiBytes);
    const wifi = deviceFile({ size: wifiBytes.length });

    await service.mirrorDeviceNotebook(
      wifi,
      "192.168.1.20:8089",
      async () => wifiBytes,
      manifest,
    );
    const deviceId = `device:/${wifi.relativePath}`;
    const devicePath = manifest.files[deviceId]!.vaultPath;
    manifest.files[deviceId]!.lastExport = {
      destination: "Journal",
      format: "markdown-images",
    };
    manifest.files[deviceId]!.watchHooks = {
      journal: { noteMd5: wifiMd5, pageMd5s: { "1": "page-hash" } },
    };
    cloud.getDownloadDescriptor.mockResolvedValueOnce({
      url: "https://download.example/matching.note",
      md5: wifiMd5,
    });
    cloud.download.mockResolvedValueOnce(wifiBytes);

    await expect(
      service.mirrorFile(
        {
          file: { ...file, fileName: wifi.name },
          remotePath: `/${wifi.relativePath}`,
        },
        manifest,
      ),
    ).resolves.toMatchObject({ status: "skipped", vaultPath: devicePath });
    expect(manifest.files).not.toHaveProperty(deviceId);
    expect(manifest.files[file.id]).toMatchObject({
      remoteId: file.id,
      remotePath: `/${wifi.relativePath}`,
      vaultPath: devicePath,
      md5: wifiMd5,
      lastExport: { destination: "Journal", format: "markdown-images" },
      watchHooks: {
        journal: { noteMd5: wifiMd5, pageMd5s: { "1": "page-hash" } },
      },
    });
  });

  it("protects locally edited and untracked paths from device downloads", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const wifi = deviceFile({ size: 2 });
    const bytes = new Uint8Array([3, 4]);
    const result = await service.mirrorDeviceNotebook(
      wifi,
      "192.168.1.20:8089",
      async () => bytes,
      manifest,
    );
    await vault.writeBinary(result.vaultPath, new Uint8Array([8, 8]));
    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        "192.168.1.20:8089",
        async () => bytes,
        manifest,
      ),
    ).resolves.toMatchObject({ status: "protected" });

    const untrackedVault = new MemoryVault();
    const { service: untrackedService } = createService(untrackedVault);
    const untrackedManifest = emptyManifest();
    const untrackedPath = "supernote/Note/Journal/2026/7 July 2026.note";
    await untrackedVault.writeBinary(untrackedPath, new Uint8Array([8, 8]));
    await expect(
      untrackedService.mirrorDeviceNotebook(
        wifi,
        "192.168.1.20:8089",
        async () => bytes,
        untrackedManifest,
      ),
    ).resolves.toMatchObject({ status: "protected", vaultPath: untrackedPath });
    expect(untrackedManifest.files).toEqual({});
  });

  it("queues a local edit before fetching Wi-Fi bytes and acknowledges keep-vault until either revision changes", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const wifi = deviceFile({ size: 2 });
    const source = "192.168.1.20:8089";
    const original = new Uint8Array([3, 4]);
    await service.mirrorDeviceNotebook(
      wifi,
      source,
      async () => original,
      manifest,
    );
    const entry = manifest.files[`device:/${wifi.relativePath}`]!;
    const edited = new Uint8Array([8, 8]);
    await vault.writeBinary(entry.vaultPath, edited);

    const download = vi.fn(async () => original);
    const queued = await service.mirrorDeviceNotebook(
      wifi,
      source,
      download,
      manifest,
    );
    expect(queued).toMatchObject({
      status: "protected",
      wifiVersions: { localMd5: bytesMd5(edited) },
    });
    expect(download).not.toHaveBeenCalled();

    const conflict: WifiMirrorConflict = {
      id: "wifi-conflict",
      address: `http://${source}`,
      source,
      vaultPath: entry.vaultPath,
      file: wifi,
      localMd5: bytesMd5(edited),
      deviceMd5: bytesMd5(original),
    };
    const resolution = await service.resolveWifiMirrorConflict(
      conflict,
      "keep-vault",
      manifest,
      download,
      async () => {
        throw new Error("Keep vault must not create a file");
      },
    );
    expect(download).not.toHaveBeenCalled();
    expect(resolution.acknowledgement).toMatchObject({
      vaultPath: entry.vaultPath,
      localMd5: bytesMd5(edited),
      deviceMd5: bytesMd5(original),
      file: wifi,
    });

    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        source,
        download,
        manifest,
        false,
        resolution.acknowledgement,
      ),
    ).resolves.toMatchObject({ status: "skipped", wifiAcknowledged: true });
    expect(download).not.toHaveBeenCalled();

    const changedDevice = deviceFile({
      size: 2,
      modifiedAt: "2026-07-25 12:00:00",
    });
    await expect(
      service.mirrorDeviceNotebook(
        changedDevice,
        source,
        download,
        manifest,
        false,
        resolution.acknowledgement,
      ),
    ).resolves.toMatchObject({
      status: "protected",
      wifiVersions: { localMd5: bytesMd5(edited) },
    });
    expect(download).not.toHaveBeenCalled();

    await vault.writeBinary(entry.vaultPath, new Uint8Array([7, 7]));
    await expect(
      service.mirrorDeviceNotebook(
        changedDevice,
        source,
        download,
        manifest,
        false,
        resolution.acknowledgement,
      ),
    ).resolves.toMatchObject({
      status: "protected",
      wifiVersions: { localMd5: bytesMd5(new Uint8Array([7, 7])) },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("uses the checked Supernote revision and preserves manifest metadata when replacing a local edit", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const wifi = deviceFile({ size: 2 });
    const source = "192.168.1.20:8089";
    const original = new Uint8Array([3, 4]);
    await service.mirrorDeviceNotebook(
      wifi,
      source,
      async () => original,
      manifest,
    );
    const entry = manifest.files[`device:/${wifi.relativePath}`]!;
    entry.lastExport = { destination: "Journal", format: "markdown-images" };
    entry.watchHooks = {
      journal: { noteMd5: "watch-hash", pageMd5s: { "1": "page-hash" } },
    };
    const edited = new Uint8Array([8, 8]);
    await vault.writeBinary(entry.vaultPath, edited);
    const changedDevice = new Uint8Array([5, 6]);
    const conflict: WifiMirrorConflict = {
      id: "wifi-conflict",
      address: `http://${source}`,
      source,
      vaultPath: entry.vaultPath,
      file: wifi,
      localMd5: bytesMd5(edited),
      deviceMd5: bytesMd5(changedDevice),
    };
    const download = vi.fn(async () => changedDevice);
    await service.resolveWifiMirrorConflict(
      conflict,
      "use-device",
      manifest,
      download,
      async () => {
        throw new Error("Use Supernote must not create a sibling");
      },
    );
    expect(download).toHaveBeenCalledOnce();
    expect(vault.binary.get(entry.vaultPath)).toEqual(changedDevice);
    expect(manifest.files[entry.remoteId]).toMatchObject({
      md5: bytesMd5(changedDevice),
      lastExport: { destination: "Journal", format: "markdown-images" },
      watchHooks: {
        journal: { noteMd5: "watch-hash", pageMd5s: { "1": "page-hash" } },
      },
      deviceRevision: { md5: bytesMd5(changedDevice), source },
    });
  });

  it("keeps both revisions at a collision-safe sibling and acknowledges the checked device version", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const wifi = deviceFile({ size: 2 });
    const source = "192.168.1.20:8089";
    const original = new Uint8Array([3, 4]);
    await service.mirrorDeviceNotebook(
      wifi,
      source,
      async () => original,
      manifest,
    );
    const entry = manifest.files[`device:/${wifi.relativePath}`]!;
    const edited = new Uint8Array([8, 8]);
    await vault.writeBinary(entry.vaultPath, edited);
    const existingSibling = `${entry.vaultPath.slice(0, -5)} (Supernote).note`;
    await vault.writeBinary(existingSibling, new Uint8Array([1, 1]));
    const conflict: WifiMirrorConflict = {
      id: "wifi-conflict",
      address: `http://${source}`,
      source,
      vaultPath: entry.vaultPath,
      file: wifi,
      localMd5: bytesMd5(edited),
      deviceMd5: bytesMd5(original),
    };
    const download = vi.fn(async () => original);
    const createCopy = vi.fn(async (path: string, bytes: Uint8Array) => {
      await vault.writeBinary(path, bytes);
    });
    const resolved = await service.resolveWifiMirrorConflict(
      conflict,
      "keep-both",
      manifest,
      download,
      createCopy,
    );
    const expectedCopy = `${entry.vaultPath.slice(0, -5)} (Supernote 2).note`;
    expect(resolved.copyPath).toBe(expectedCopy);
    expect(createCopy).toHaveBeenCalledWith(expectedCopy, original);
    expect(vault.binary.get(entry.vaultPath)).toEqual(edited);
    expect(vault.binary.get(expectedCopy)).toEqual(original);
    expect(resolved.acknowledgement).toMatchObject({
      vaultPath: entry.vaultPath,
      localMd5: bytesMd5(edited),
      deviceMd5: bytesMd5(original),
      file: wifi,
    });
    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        source,
        download,
        manifest,
        false,
        resolved.acknowledgement,
      ),
    ).resolves.toMatchObject({ status: "skipped", wifiAcknowledged: true });
    expect(download).toHaveBeenCalledOnce();
  });

  it("rejects stale local or device revisions without writing either copy", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const wifi = deviceFile({ size: 2 });
    const source = "192.168.1.20:8089";
    const original = new Uint8Array([3, 4]);
    await service.mirrorDeviceNotebook(
      wifi,
      source,
      async () => original,
      manifest,
    );
    const entry = manifest.files[`device:/${wifi.relativePath}`]!;
    const edited = new Uint8Array([8, 8]);
    await vault.writeBinary(entry.vaultPath, edited);
    const conflict: WifiMirrorConflict = {
      id: "wifi-conflict",
      address: `http://${source}`,
      source,
      vaultPath: entry.vaultPath,
      file: wifi,
      localMd5: bytesMd5(edited),
      deviceMd5: bytesMd5(original),
    };
    const download = vi.fn(async () => original);
    const createCopy = vi.fn(async (path: string, bytes: Uint8Array) => {
      await vault.writeBinary(path, bytes);
    });

    await vault.writeBinary(entry.vaultPath, new Uint8Array([7, 7]));
    await expect(
      service.resolveWifiMirrorConflict(
        conflict,
        "use-device",
        manifest,
        download,
        createCopy,
      ),
    ).rejects.toThrow("vault copy or its path changed");
    expect(vault.binary.get(entry.vaultPath)).toEqual(new Uint8Array([7, 7]));
    expect(download).not.toHaveBeenCalled();
    expect(createCopy).not.toHaveBeenCalled();

    await vault.writeBinary(entry.vaultPath, edited);
    const changedDevice = new Uint8Array([5, 6]);
    download.mockResolvedValueOnce(changedDevice);
    await expect(
      service.resolveWifiMirrorConflict(
        conflict,
        "keep-both",
        manifest,
        download,
        createCopy,
      ),
    ).rejects.toThrow("Supernote copy changed");
    expect(vault.binary.get(entry.vaultPath)).toEqual(edited);
    expect(createCopy).not.toHaveBeenCalled();
  });

  it("reuses and then verifies a matching Cloud copy during Wi-Fi sync", async () => {
    const vault = new MemoryVault();
    const cloudBytes = new Uint8Array([3, 4]);
    const cloudUpdateTime = new Date(2026, 6, 24, 11, 30).getTime();
    const { cloud, service } = createService(
      vault,
      {
        url: "https://download.example/matching.note",
        md5: bytesMd5(cloudBytes),
      },
      () => new Date(2026, 6, 26, 12, 0),
    );
    cloud.download.mockResolvedValue(cloudBytes);
    const manifest = emptyManifest();
    const cloudFile = {
      ...file,
      size: cloudBytes.length,
      updateTime: cloudUpdateTime,
    };
    await service.mirrorFile(
      { file: cloudFile, remotePath: `/${deviceFile().relativePath}` },
      manifest,
    );
    const cloudEntry = manifest.files[cloudFile.id]!;
    expect(cloudEntry).not.toHaveProperty("deviceRevision");
    cloud.download.mockClear();

    const download = vi.fn(async () => cloudBytes);
    const wifi = deviceFile({ modifiedAt: "2026-07-24 11:00:00" });
    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        "192.168.1.20:8089",
        download,
        manifest,
        true,
      ),
    ).resolves.toMatchObject({ status: "skipped", reusedCloudCopy: true });
    expect(download).not.toHaveBeenCalled();
    expect(manifest.files[cloudFile.id]?.deviceRevision).toMatchObject({
      md5: bytesMd5(cloudBytes),
      reusedCloudCopy: true,
    });

    await service.mirrorDeviceNotebook(
      wifi,
      "192.168.1.20:8089",
      download,
      manifest,
      true,
    );
    expect(download).not.toHaveBeenCalled();

    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        "192.168.1.20:8089",
        download,
        manifest,
        false,
      ),
    ).resolves.toMatchObject({ status: "skipped" });
    expect(download).toHaveBeenCalledOnce();
    expect(manifest.files[cloudFile.id]?.deviceRevision).not.toHaveProperty(
      "reusedCloudCopy",
    );
  });

  it("carries a verified Cloud reuse baseline across Wi-Fi addresses", async () => {
    const vault = new MemoryVault();
    const cloudBytes = new Uint8Array([3, 4]);
    const { cloud, service } = createService(
      vault,
      {
        url: "https://download.example/matching.note",
        md5: bytesMd5(cloudBytes),
      },
      () => new Date(2026, 6, 26, 12, 0),
    );
    cloud.download.mockResolvedValue(cloudBytes);
    const manifest = emptyManifest();
    const cloudFile = {
      ...file,
      size: cloudBytes.length,
      updateTime: new Date(2026, 6, 24, 11, 30).getTime(),
    };
    await service.mirrorFile(
      { file: cloudFile, remotePath: `/${deviceFile().relativePath}` },
      manifest,
    );

    const wifi = deviceFile({ modifiedAt: "2026-07-24 11:00:00" });
    await service.mirrorDeviceNotebook(
      wifi,
      "192.168.1.20:8089",
      async () => cloudBytes,
      manifest,
      true,
    );
    const download = vi.fn(async () => cloudBytes);

    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        "192.168.1.21:8089",
        download,
        manifest,
        true,
      ),
    ).resolves.toMatchObject({ status: "skipped", reusedCloudCopy: true });
    expect(download).not.toHaveBeenCalled();
    expect(manifest.files[cloudFile.id]?.deviceRevision).toMatchObject({
      md5: bytesMd5(cloudBytes),
      source: "192.168.1.21:8089",
      reusedCloudCopy: true,
    });
  });

  it("keeps a newer same-size Cloud copy when an older tablet reconnects", async () => {
    const vault = new MemoryVault();
    const originalCloudBytes = new Uint8Array([3, 4]);
    const newerCloudBytes = new Uint8Array([8, 9]);
    const { cloud, service } = createService(
      vault,
      {
        url: "https://download.example/old.note",
        md5: bytesMd5(originalCloudBytes),
      },
      () => new Date(2026, 6, 26, 12, 0),
    );
    cloud.download.mockResolvedValue(originalCloudBytes);
    const manifest = emptyManifest();
    const cloudFile = {
      ...file,
      size: originalCloudBytes.length,
      updateTime: new Date(2026, 6, 24, 11, 30).getTime(),
    };
    const mirrorInput = {
      file: cloudFile,
      remotePath: `/${deviceFile().relativePath}`,
    };
    await service.mirrorFile(mirrorInput, manifest);
    await service.mirrorDeviceNotebook(
      deviceFile({ modifiedAt: "2026-07-24 11:00:00" }),
      "192.168.1.20:8089",
      async () => originalCloudBytes,
      manifest,
      true,
    );

    cloud.getDownloadDescriptor.mockResolvedValueOnce({
      url: "https://download.example/new.note",
      md5: bytesMd5(newerCloudBytes),
    });
    cloud.download.mockResolvedValueOnce(newerCloudBytes);
    await service.mirrorFile(
      {
        ...mirrorInput,
        file: {
          ...cloudFile,
          updateTime: new Date(2026, 6, 25, 11, 30).getTime(),
        },
      },
      manifest,
    );
    const path = manifest.files[cloudFile.id]!.vaultPath;
    const download = vi.fn(async () => originalCloudBytes);

    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({ modifiedAt: "2026-07-24 11:00:00" }),
        "192.168.1.20:8089",
        download,
        manifest,
        true,
      ),
    ).resolves.toMatchObject({ status: "skipped", reusedCloudCopy: true });
    expect(download).not.toHaveBeenCalled();

    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({ modifiedAt: "2026-07-24 11:00:00" }),
        "192.168.1.21:8089",
        download,
        manifest,
        true,
      ),
    ).resolves.toMatchObject({ status: "skipped", reusedCloudCopy: true });
    expect(download).not.toHaveBeenCalled();
    expect(vault.binary.get(path)).toEqual(newerCloudBytes);
    expect(manifest.files[cloudFile.id]?.md5).toBe(bytesMd5(newerCloudBytes));
  });

  it("protects Cloud from a larger Cloud revision when an older tablet reconnects", async () => {
    const vault = new MemoryVault();
    const initialCloudBytes = new Uint8Array([3, 4]);
    const largerCloudBytes = new Uint8Array([3, 4, 5]);
    const olderDeviceBytes = new Uint8Array([7, 8]);
    const { cloud, service } = createService(
      vault,
      {
        url: "https://download.example/old.note",
        md5: bytesMd5(initialCloudBytes),
      },
      () => new Date(2026, 6, 26, 12, 0),
    );
    cloud.download.mockResolvedValue(initialCloudBytes);
    const manifest = emptyManifest();
    const cloudFile = {
      ...file,
      size: initialCloudBytes.length,
      updateTime: new Date(2026, 6, 24, 11, 30).getTime(),
    };
    const mirrorInput = {
      file: cloudFile,
      remotePath: `/${deviceFile().relativePath}`,
    };
    await service.mirrorFile(mirrorInput, manifest);
    await service.mirrorDeviceNotebook(
      deviceFile({ modifiedAt: "2026-07-24 11:00:00" }),
      "192.168.1.20:8089",
      async () => initialCloudBytes,
      manifest,
      true,
    );

    cloud.getDownloadDescriptor.mockResolvedValueOnce({
      url: "https://download.example/larger.note",
      md5: bytesMd5(largerCloudBytes),
    });
    cloud.download.mockResolvedValueOnce(largerCloudBytes);
    await service.mirrorFile(
      {
        ...mirrorInput,
        file: {
          ...cloudFile,
          size: largerCloudBytes.length,
          updateTime: new Date(2026, 6, 25, 11, 30).getTime(),
        },
      },
      manifest,
    );
    const path = manifest.files[cloudFile.id]!.vaultPath;
    const wifi = deviceFile({ modifiedAt: "2026-07-24 11:00:00" });
    const download = vi.fn(async () => olderDeviceBytes);
    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        "192.168.1.21:8089",
        download,
        manifest,
        true,
      ),
    ).resolves.toMatchObject({
      status: "source-conflict",
      wifiVersions: { localMd5: bytesMd5(largerCloudBytes) },
    });
    expect(download).not.toHaveBeenCalled();
    expect(vault.binary.get(path)).toEqual(largerCloudBytes);
    expect(manifest.files[cloudFile.id]?.md5).toBe(bytesMd5(largerCloudBytes));

    const conflict: WifiMirrorConflict = {
      id: "wifi-conflict",
      address: "http://192.168.1.21:8089",
      source: "192.168.1.21:8089",
      vaultPath: path,
      file: wifi,
      localMd5: bytesMd5(largerCloudBytes),
    };
    await service.resolveWifiMirrorConflict(
      conflict,
      "use-device",
      manifest,
      download,
      async () => {
        throw new Error("Use Supernote must not create a sibling");
      },
    );
    expect(download).toHaveBeenCalledOnce();
    expect(vault.binary.get(path)).toEqual(olderDeviceBytes);
  });

  it("downloads after an address change when reuse is disabled and surfaces older differing bytes", async () => {
    const vault = new MemoryVault();
    const cloudBytes = new Uint8Array([3, 4]);
    const oldDeviceBytes = new Uint8Array([7, 8]);
    const { cloud, service } = createService(
      vault,
      {
        url: "https://download.example/matching.note",
        md5: bytesMd5(cloudBytes),
      },
      () => new Date(2026, 6, 26, 12, 0),
    );
    cloud.download.mockResolvedValue(cloudBytes);
    const manifest = emptyManifest();
    const cloudFile = {
      ...file,
      size: cloudBytes.length,
      updateTime: new Date(2026, 6, 24, 11, 30).getTime(),
    };
    await service.mirrorFile(
      { file: cloudFile, remotePath: `/${deviceFile().relativePath}` },
      manifest,
    );
    await service.mirrorDeviceNotebook(
      deviceFile({ modifiedAt: "2026-07-24 11:00:00" }),
      "192.168.1.20:8089",
      async () => cloudBytes,
      manifest,
      true,
    );

    const sameBytesDownload = vi.fn(async () => cloudBytes);
    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({ modifiedAt: "2026-07-24 11:00:00" }),
        "192.168.1.21:8089",
        sameBytesDownload,
        manifest,
        false,
      ),
    ).resolves.toMatchObject({ status: "skipped" });
    expect(sameBytesDownload).toHaveBeenCalledOnce();

    const changedFile = deviceFile({ modifiedAt: "2026-07-24 10:59:00" });
    const olderBytesDownload = vi.fn(async () => oldDeviceBytes);
    await expect(
      service.mirrorDeviceNotebook(
        changedFile,
        "192.168.1.21:8089",
        olderBytesDownload,
        manifest,
        false,
      ),
    ).resolves.toMatchObject({
      status: "source-conflict",
      wifiVersions: {
        localMd5: bytesMd5(cloudBytes),
        deviceMd5: bytesMd5(oldDeviceBytes),
      },
    });
    expect(olderBytesDownload).toHaveBeenCalledOnce();
    expect(vault.binary.get(manifest.files[cloudFile.id]!.vaultPath)).toEqual(
      cloudBytes,
    );
  });

  it("downloads when a timestamp or reusable Cloud baseline is unavailable", async () => {
    const vault = new MemoryVault();
    const cloudBytes = new Uint8Array([3, 4]);
    const { cloud, service } = createService(
      vault,
      {
        url: "https://download.example/matching.note",
        md5: bytesMd5(cloudBytes),
      },
      () => new Date(2026, 6, 26, 12, 0),
    );
    cloud.download.mockResolvedValue(cloudBytes);
    const manifest = emptyManifest();
    const cloudFile = {
      ...file,
      size: cloudBytes.length,
      updateTime: new Date(2026, 6, 24, 11, 30).getTime(),
    };
    await service.mirrorFile(
      { file: cloudFile, remotePath: `/${deviceFile().relativePath}` },
      manifest,
    );
    const invalidTimestampDownload = vi.fn(async () => cloudBytes);
    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({ modifiedAt: "2026-02-30 12:00" }),
        "192.168.1.21:8089",
        invalidTimestampDownload,
        manifest,
        true,
      ),
    ).resolves.toMatchObject({ status: "skipped" });
    expect(invalidTimestampDownload).toHaveBeenCalledOnce();

    const missingBaselineManifest = emptyManifest();
    const noBaselineDownload = vi.fn(async () => cloudBytes);
    await service.mirrorDeviceNotebook(
      deviceFile({ modifiedAt: "2026-07-24 11:00:00" }),
      "192.168.1.22:8089",
      noBaselineDownload,
      missingBaselineManifest,
      true,
    );
    expect(noBaselineDownload).toHaveBeenCalledOnce();
  });

  it("falls back for different-size files and protects locally edited copies", async () => {
    const vault = new MemoryVault();
    const cloudBytes = new Uint8Array([3, 4]);
    const { cloud, service } = createService(
      vault,
      {
        url: "https://download.example/matching.note",
        md5: bytesMd5(cloudBytes),
      },
      () => new Date(2026, 6, 26, 12, 0),
    );
    cloud.download.mockResolvedValue(cloudBytes);
    const manifest = emptyManifest();
    const cloudFile = {
      ...file,
      size: cloudBytes.length,
      updateTime: new Date(2026, 6, 24, 11, 30).getTime(),
    };
    await service.mirrorFile(
      { file: cloudFile, remotePath: `/${deviceFile().relativePath}` },
      manifest,
    );
    const largerWifiNotebook = deviceFile({ size: 3 });
    const changedBytes = new Uint8Array([3, 4, 5]);
    const wifiDownload = vi.fn(async () => changedBytes);
    await service.mirrorDeviceNotebook(
      largerWifiNotebook,
      "192.168.1.20:8089",
      wifiDownload,
      manifest,
      true,
    );
    expect(wifiDownload).toHaveBeenCalledOnce();
    expect(manifest.files[cloudFile.id]?.deviceRevision).toMatchObject({
      md5: bytesMd5(changedBytes),
    });
    expect(manifest.files[cloudFile.id]?.deviceRevision).not.toHaveProperty(
      "reusedCloudCopy",
    );

    const path = manifest.files[cloudFile.id]!.vaultPath;
    await vault.writeBinary(path, new Uint8Array([8, 8]));
    const editedDownload = vi.fn(async () => cloudBytes);
    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({ modifiedAt: "2026-07-24 12:01:00" }),
        "192.168.1.20:8089",
        editedDownload,
        manifest,
        true,
      ),
    ).resolves.toMatchObject({ status: "protected" });
    expect(editedDownload).not.toHaveBeenCalled();
  });

  it("uses the device metadata cache, refreshes changed LAN revisions, and rejects interrupted sizes", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const wifi = deviceFile({ size: 2 });
    const firstBytes = new Uint8Array([3, 4]);
    await service.mirrorDeviceNotebook(
      wifi,
      "192.168.1.20:8089",
      async () => firstBytes,
      manifest,
    );
    const path = manifest.files[`device:/${wifi.relativePath}`]!.vaultPath;
    const changedBytes = new Uint8Array([5, 6]);
    const unchangedMetadataDownload = vi.fn(async () => new Uint8Array([5, 6]));
    await expect(
      service.mirrorDeviceNotebook(
        wifi,
        "192.168.1.20:8089",
        unchangedMetadataDownload,
        manifest,
      ),
    ).resolves.toMatchObject({ status: "skipped", vaultPath: path });
    expect(unchangedMetadataDownload).not.toHaveBeenCalled();

    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({ size: 2, modifiedAt: "2026-07-24 12:01:00" }),
        "192.168.1.20:8089",
        async () => changedBytes,
        manifest,
      ),
    ).resolves.toMatchObject({ status: "mirrored", vaultPath: path });
    expect(vault.binary.get(path)).toEqual(changedBytes);

    await expect(
      service.mirrorDeviceNotebook(
        deviceFile({ size: 3 }),
        "192.168.1.20:8089",
        async () => new Uint8Array([1, 2]),
        manifest,
      ),
    ).rejects.toThrow("Notebook size changed during download");
    expect(vault.binary.get(path)).toEqual(changedBytes);
  });

  it("skips an unchanged mirrored notebook", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const input = {
      file,
      remotePath: "/Note/Journal/2026/7 July 2026.note",
    };
    await service.mirrorFile(input);
    cloud.download.mockClear();

    await expect(service.mirrorFile(input)).resolves.toMatchObject({
      status: "skipped",
    });
    expect(cloud.download).not.toHaveBeenCalled();
  });

  it("removes a cloud-deleted file from the Mirror and its manifest", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const input = {
      file,
      remotePath: "/Note/Journal/2026/7 July 2026.note",
    };
    await service.mirrorFile(input, manifest);

    await expect(
      service.removeMirroredFile(file.id, manifest),
    ).resolves.toEqual({
      remotePath: "/Note/Journal/2026/7 July 2026.note",
      vaultPath: "supernote/Note/Journal/2026/7 July 2026.note",
      status: "removed",
    });

    expect(
      vault.binary.has("supernote/Note/Journal/2026/7 July 2026.note"),
    ).toBe(false);
    expect(manifest.files).toEqual({});
  });

  it("preserves a divergent local edit when the Cloud file disappears", async () => {
    const vault = new MemoryVault();
    const { service } = createService(vault);
    const manifest = emptyManifest();
    const input = {
      file,
      remotePath: "/Note/Journal/2026/7 July 2026.note",
    };
    const mirrored = await service.mirrorFile(input, manifest);
    await vault.writeBinary(mirrored.vaultPath, new Uint8Array([9, 9, 9]));

    await expect(
      service.removeMirroredFile(file.id, manifest),
    ).resolves.toMatchObject({
      status: "protected",
      vaultPath: mirrored.vaultPath,
    });

    expect(vault.binary.has(mirrored.vaultPath)).toBe(true);
    expect(manifest.files[file.id]).toBeDefined();
  });

  it("updates mirror bytes without touching previous exports", async () => {
    const vault = new MemoryVault();
    const first = createService(vault);
    const input = {
      file,
      remotePath: "/Note/Journal/2026/7 July 2026.note",
    };
    await first.service.mirrorFile(input);
    const manifest = JSON.parse(
      vault.text.get("supernote/.sync-manifest.json") ?? "{}",
    ) as {
      files: Record<string, Record<string, unknown>>;
    };
    manifest.files["42"]!.lastExport = {
      destination: "Journal",
      format: "markdown-images",
    };
    manifest.files["42"]!.transcriptionCache = {
      pages: {
        "3": {
          md5: descriptor.md5,
          fingerprint: "backend",
          text: "cached",
        },
      },
      documents: {},
    };
    manifest.files["42"]!.watchHooks = {
      scratch: {
        noteMd5: descriptor.md5,
        pageMd5s: { "1": "page-md5" },
      },
    };
    vault.text.set("supernote/.sync-manifest.json", JSON.stringify(manifest));
    vault.text.set("Journal/entry.md", "User-owned snapshot");

    const changed = createService(vault, {
      ...descriptor,
      md5: "changed-md5",
    });
    await changed.service.mirrorFile(input);

    expect(vault.text.get("Journal/entry.md")).toBe("User-owned snapshot");
    const updated = JSON.parse(
      vault.text.get("supernote/.sync-manifest.json") ?? "{}",
    ) as {
      files: Record<string, Record<string, unknown>>;
    };
    expect(updated.files["42"]).toMatchObject({
      md5: "changed-md5",
      lastExport: {
        destination: "Journal",
        format: "markdown-images",
      },
      watchHooks: {
        scratch: {
          noteMd5: descriptor.md5,
          pageMd5s: { "1": "page-md5" },
        },
      },
    });
    expect(updated.files["42"]).not.toHaveProperty("transcriptionCache");
  });

  it("mirrors a non-note cloud file without parsing it", async () => {
    const vault = new MemoryVault();
    const cloud = {
      getDownloadDescriptor: vi.fn(async () => ({
        url: "https://download.example/report.pdf",
        md5: "pdf-md5",
      })),
      download: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
    };
    const notebooks = createNotebooks();
    const service = new SyncService({
      cloud,
      vault,
      notebooks,
      targetFolder: "supernote",
      now: () => new Date("2026-07-24T12:00:00Z"),
    });
    const pdf: CloudFile = {
      ...file,
      id: "pdf-1",
      fileName: "Reference.pdf",
    };

    await expect(
      service.mirrorFile({
        file: pdf,
        remotePath: "/Document/Research/Reference.pdf",
      }),
    ).resolves.toEqual({
      status: "mirrored",
      vaultPath: "supernote/Document/Research/Reference.pdf",
    });

    expect(notebooks.open).not.toHaveBeenCalled();
    expect(
      vault.binary.get("supernote/Document/Research/Reference.pdf"),
    ).toEqual(new Uint8Array([37, 80, 68, 70]));
  });

  it("protects a locally edited mirrored file from cloud overwrite", async () => {
    const vault = new MemoryVault();
    const original = new Uint8Array([1, 2, 3]);
    const edited = new Uint8Array([4, 5, 6]);
    const originalMd5 = SparkMD5.ArrayBuffer.hash(
      Uint8Array.from(original).buffer,
    );
    const cloud = {
      getDownloadDescriptor: vi.fn(async () => ({
        url: "https://download.example/file.txt",
        md5: "new-cloud-md5",
      })),
      download: vi.fn(async () => new Uint8Array([7, 8, 9])),
    };
    const service = new SyncService({
      cloud,
      vault,
      notebooks: createNotebooks(),
      targetFolder: "supernote",
    });
    vault.binary.set("supernote/Document/file.txt", edited);
    vault.text.set(
      "supernote/.sync-manifest.json",
      JSON.stringify({
        version: 1,
        files: {
          "txt-1": {
            remoteId: "txt-1",
            directoryId: "doc",
            fileName: "file.txt",
            remotePath: "/Document/file.txt",
            md5: originalMd5,
            updateTime: 1,
            vaultPath: "supernote/Document/file.txt",
            syncedAt: "2026-07-24T12:00:00.000Z",
          },
        },
      }),
    );

    await expect(
      service.mirrorFile({
        file: {
          ...file,
          id: "txt-1",
          directoryId: "doc",
          fileName: "file.txt",
        },
        remotePath: "/Document/file.txt",
      }),
    ).resolves.toEqual({
      status: "protected",
      vaultPath: "supernote/Document/file.txt",
      cloudVersions: {
        localMd5: bytesMd5(edited),
        cloudMd5: "listing-md5",
      },
    });

    expect(cloud.getDownloadDescriptor).not.toHaveBeenCalled();
    expect(cloud.download).not.toHaveBeenCalled();
    expect(vault.binary.get("supernote/Document/file.txt")).toEqual(edited);
  });

  it("names the file and buffered size when a download fails", async () => {
    const vault = new MemoryVault();
    const cloud = {
      getDownloadDescriptor: vi.fn(async () => ({
        url: "https://download.example/large.pdf",
        md5: "cloud-md5",
      })),
      download: vi.fn(async () => {
        throw new Error("HTTP 413");
      }),
    };
    const service = new SyncService({
      cloud,
      vault,
      notebooks: createNotebooks(),
      targetFolder: "supernote",
    });

    await expect(
      service.mirrorFile({
        file: {
          ...file,
          id: "large",
          fileName: "large.pdf",
          size: 125 * 1024 * 1024,
        },
        remotePath: "/Document/large.pdf",
      }),
    ).rejects.toThrow("Download failed for large.pdf (125.0 MB): HTTP 413");
  });

  it("acknowledges keep-vault and skips only while both reviewed revisions match", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const manifest = emptyManifest();
    const { conflict, localBytes } = await prepareCloudConflict(
      vault,
      service,
      manifest,
    );
    cloud.download.mockClear();
    const resolved = await service.resolveCloudMirrorConflict(
      conflict,
      "keep-vault",
      manifest,
      vi.fn(),
    );
    expect(resolved.acknowledgement).toEqual({
      vaultPath: conflict.vaultPath,
      localMd5: conflict.localMd5,
      cloudMd5: conflict.cloudMd5,
    });
    expect(cloud.download).not.toHaveBeenCalled();
    await expect(
      service.mirrorFile(
        { file: conflict.file, remotePath: conflict.remotePath },
        manifest,
        false,
        undefined,
        resolved.acknowledgement,
      ),
    ).resolves.toMatchObject({ status: "skipped", cloudAcknowledged: true });

    cloud.getDownloadDescriptor.mockClear();
    await expect(
      service.mirrorFile(
        {
          file: { ...conflict.file, md5: "" },
          remotePath: conflict.remotePath,
        },
        manifest,
        false,
        undefined,
        resolved.acknowledgement,
      ),
    ).resolves.toMatchObject({ status: "skipped", cloudAcknowledged: true });
    expect(cloud.getDownloadDescriptor).toHaveBeenCalledOnce();
    expect(cloud.download).not.toHaveBeenCalled();

    const changedRemote = {
      ...conflict.file,
      md5: bytesMd5(new Uint8Array([5, 6])),
    };
    await expect(
      service.mirrorFile(
        { file: changedRemote, remotePath: conflict.remotePath },
        manifest,
        false,
        undefined,
        resolved.acknowledgement,
      ),
    ).resolves.toMatchObject({ status: "protected" });
    expect(vault.binary.get(conflict.vaultPath)).toEqual(localBytes);

    await vault.writeBinary(conflict.vaultPath, new Uint8Array([7, 8]));
    await expect(
      service.mirrorFile(
        { file, remotePath: conflict.remotePath },
        manifest,
        false,
        undefined,
        resolved.acknowledgement,
      ),
    ).resolves.toMatchObject({ status: "protected" });
    expect(vault.binary.get(conflict.vaultPath)).toEqual(
      new Uint8Array([7, 8]),
    );
  });

  it("uses the reviewed Cloud copy, clears awaitingCloud, and preserves local workflow metadata", async () => {
    const vault = new MemoryVault();
    const cloudBytes = new Uint8Array([9]);
    const { cloud, service } = createService(vault);
    cloud.download.mockResolvedValue(cloudBytes);
    const manifest = emptyManifest();
    const { conflict, entry } = await prepareCloudConflict(
      vault,
      service,
      manifest,
    );
    cloud.download.mockClear();
    entry.awaitingCloud = true;
    entry.lastExport = { destination: "Journal", format: "markdown-images" };
    entry.watchHooks = {
      journal: { noteMd5: "watch-hash", pageMd5s: { "1": "page-hash" } },
    };
    entry.deviceRevision = {
      md5: "device-md5",
      source: "192.168.1.20:8089",
      size: 2,
    };
    const resolved = await service.resolveCloudMirrorConflict(
      conflict,
      "use-cloud",
      manifest,
      vi.fn(),
    );

    expect(resolved.acknowledgement).toBeUndefined();
    expect(vault.binary.get(conflict.vaultPath)).toEqual(cloudBytes);
    expect(cloud.download).toHaveBeenCalledOnce();
    expect(manifest.files[file.id]).toMatchObject({
      md5: descriptor.md5,
      lastExport: { destination: "Journal", format: "markdown-images" },
      watchHooks: {
        journal: { noteMd5: "watch-hash", pageMd5s: { "1": "page-hash" } },
      },
      deviceRevision: {
        md5: "device-md5",
        source: "192.168.1.20:8089",
        size: 2,
      },
    });
    expect(manifest.files[file.id]).not.toHaveProperty("awaitingCloud");
  });

  it("keeps both Cloud and vault copies with collision-safe, idempotent retry", async () => {
    const vault = new MemoryVault();
    const cloudBytes = new Uint8Array([9]);
    const { cloud, service } = createService(vault);
    cloud.download.mockResolvedValue(cloudBytes);
    const manifest = emptyManifest();
    const { conflict, localBytes } = await prepareCloudConflict(
      vault,
      service,
      manifest,
    );
    const sibling = conflict.vaultPath.replace(/\.note$/, " (Cloud).note");
    await vault.writeBinary(sibling, new Uint8Array([4, 4]));
    const createCopy = vi.fn(async (path: string, bytes: Uint8Array) => {
      await vault.writeBinary(path, bytes);
    });
    const first = await service.resolveCloudMirrorConflict(
      conflict,
      "keep-both",
      manifest,
      createCopy,
    );
    const retry = await service.resolveCloudMirrorConflict(
      conflict,
      "keep-both",
      manifest,
      createCopy,
    );

    expect(first.copyPath).toBe(
      conflict.vaultPath.replace(/\.note$/, " (Cloud 2).note"),
    );
    expect(retry.copyPath).toBe(first.copyPath);
    expect(createCopy).toHaveBeenCalledOnce();
    expect(vault.binary.get(conflict.vaultPath)).toEqual(localBytes);
    expect(vault.binary.get(first.copyPath!)).toEqual(cloudBytes);
    expect(first.acknowledgement).toEqual(retry.acknowledgement);
  });

  it("rejects stale local or Cloud revisions and corrupt download checksums before writing", async () => {
    const vault = new MemoryVault();
    const { cloud, service } = createService(vault);
    const manifest = emptyManifest();
    const { conflict } = await prepareCloudConflict(vault, service, manifest);
    cloud.download.mockClear();
    const createCopy = vi.fn(async (path: string, bytes: Uint8Array) => {
      await vault.writeBinary(path, bytes);
    });
    const currentLocal = vault.binary.get(conflict.vaultPath)!;

    await vault.writeBinary(conflict.vaultPath, new Uint8Array([7, 8]));
    await expect(
      service.resolveCloudMirrorConflict(
        conflict,
        "use-cloud",
        manifest,
        createCopy,
      ),
    ).rejects.toThrow("vault copy changed");
    expect(cloud.download).not.toHaveBeenCalled();
    expect(vault.binary.get(conflict.vaultPath)).toEqual(
      new Uint8Array([7, 8]),
    );
    await vault.writeBinary(conflict.vaultPath, currentLocal);

    cloud.getDownloadDescriptor.mockResolvedValueOnce({
      url: "https://download.example/changed.note",
      md5: bytesMd5(new Uint8Array([5, 6])),
    });
    await expect(
      service.resolveCloudMirrorConflict(
        conflict,
        "keep-both",
        manifest,
        createCopy,
      ),
    ).rejects.toThrow("Cloud copy changed");
    expect(createCopy).not.toHaveBeenCalled();

    cloud.getDownloadDescriptor.mockResolvedValueOnce(descriptor);
    cloud.download.mockResolvedValueOnce(new Uint8Array([5, 6]));
    await expect(
      service.resolveCloudMirrorConflict(
        conflict,
        "use-cloud",
        manifest,
        createCopy,
      ),
    ).rejects.toThrow("checksum");
    expect(vault.binary.get(conflict.vaultPath)).toEqual(currentLocal);
    expect(createCopy).not.toHaveBeenCalled();
  });
});
