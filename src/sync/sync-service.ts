import type { CloudDownloadPort, CloudFile } from "../cloud/types";
import type { DeviceFileEntry } from "../device/device-client";
import type { NotebookSessionProvider } from "../note/notebook-service";
import { md5, sameMd5 } from "../shared/md5";
import {
  normalizeOptionalRelativePath,
  normalizeRelativePath,
  normalizeRemotePath,
  vaultSafeName,
} from "../shared/path";
import {
  loadManifest,
  saveManifest,
  type DeviceRevision,
  type SyncManifest,
  type SyncManifestFile,
} from "./manifest";
import type { VaultStore } from "./vault-store";
import type {
  CloudMirrorAcknowledgement,
  CloudMirrorConflict,
  CloudMirrorResolution,
} from "./cloud-mirror-conflict";
import {
  canReuseCloudCopyOnWifi,
  isDeviceOlderThanCloud,
} from "./wifi-cloud-baseline";
import {
  hasWifiFileRevision,
  sameWifiFileRevision,
  type WifiMirrorAcknowledgement,
  type WifiMirrorConflict,
  type WifiMirrorResolution,
  type WifiMirrorVersions,
} from "./wifi-mirror-conflict";

interface SyncServiceOptions {
  cloud: CloudDownloadPort;
  vault: VaultStore;
  notebooks: NotebookSessionProvider;
  targetFolder: string;
  now?: () => Date;
}

export interface FileMirror {
  file: CloudFile;
  remotePath: string;
}

export type MirrorProgress = (stage: "checking" | "downloading") => void;

export interface MirrorResult {
  status: "mirrored" | "skipped" | "protected" | "source-conflict";
  vaultPath: string;
  pageCount?: number;
  reusedCloudCopy?: true;
  wifiVersions?: WifiMirrorVersions;
  wifiAcknowledged?: true;
  wifiConflictReason?: string;
  cloudVersions?: { localMd5: string; cloudMd5: string };
  cloudAcknowledged?: true;
}

export interface MirroredFileRemovalResult {
  remotePath: string;
  vaultPath: string;
  status: "removed" | "protected";
}

export interface MirrorSnapshot {
  complete: boolean;
  remoteIds: ReadonlySet<string>;
  remoteFolders: readonly string[];
}

export const shouldRemoveMissingMirrorEntry = (
  entry: SyncManifestFile,
  snapshot: MirrorSnapshot,
): boolean => {
  if (
    entry.awaitingCloud ||
    !snapshot.complete ||
    snapshot.remoteIds.has(entry.remoteId)
  ) {
    return false;
  }
  const remotePath = normalizeOptionalRelativePath(entry.remotePath);
  return snapshot.remoteFolders.some((folder) => {
    const normalizedFolder = normalizeOptionalRelativePath(folder);
    return (
      !normalizedFolder ||
      remotePath === normalizedFolder ||
      remotePath.startsWith(`${normalizedFolder}/`)
    );
  });
};

export const mirrorFilePath = (
  targetFolder: string,
  remotePath: string,
  fileName: string,
): string => {
  const mirrorSegments = normalizeRemotePath(remotePath).split("/");
  if (mirrorSegments.length === 0) {
    mirrorSegments.push(fileName);
  } else {
    mirrorSegments[mirrorSegments.length - 1] = fileName;
  }
  return `${normalizeRelativePath(targetFolder)}/${mirrorSegments
    .map(vaultSafeName)
    .join("/")}`;
};

const encodedRemoteId = (remoteId: string): string =>
  [...new TextEncoder().encode(remoteId)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const isDeviceOnlyId = (id: string): boolean => id.startsWith("device:");

export const mirrorPathKey = (path: string): string =>
  path.normalize("NFC").toLowerCase();

const withRemoteIdSuffix = (path: string, remoteId: string): string => {
  const slash = path.lastIndexOf("/");
  const folder = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  const suffix = `~${encodedRemoteId(remoteId)}`;
  return dot > 0
    ? `${folder}${name.slice(0, dot)}${suffix}${name.slice(dot)}`
    : `${folder}${name}${suffix}`;
};

export const allocateMirrorPaths = (
  targetFolder: string,
  inputs: Iterable<FileMirror>,
): Map<string, string> => {
  const allocations = new Map<string, string>();
  for (const input of inputs) {
    allocations.set(
      input.file.id,
      mirrorFilePath(targetFolder, input.remotePath, input.file.fileName),
    );
  }

  while (true) {
    const groups = new Map<string, string[]>();
    for (const [remoteId, path] of allocations) {
      const key = path.toLocaleLowerCase();
      const group = groups.get(key) ?? [];
      group.push(remoteId);
      groups.set(key, group);
    }
    const collisions = [...groups.values()].filter(
      (remoteIds) => remoteIds.length > 1,
    );
    if (collisions.length === 0) {
      return allocations;
    }
    for (const remoteIds of collisions) {
      for (const remoteId of remoteIds) {
        allocations.set(
          remoteId,
          withRemoteIdSuffix(allocations.get(remoteId)!, remoteId),
        );
      }
    }
  }
};

const allocatedVaultPath = (
  targetFolder: string,
  input: FileMirror,
  manifest: SyncManifest,
): string => {
  const allocations = allocateMirrorPaths(targetFolder, [
    ...Object.values(manifest.files).map((entry) => ({
      file: {
        id: entry.remoteId,
        directoryId: entry.directoryId,
        fileName: entry.fileName,
        isFolder: false as const,
        md5: entry.md5,
        size: 0,
        createTime: 0,
        updateTime: entry.updateTime,
      },
      remotePath: entry.remotePath,
    })),
    input,
  ]);
  return (
    allocations.get(input.file.id) ??
    mirrorFilePath(targetFolder, input.remotePath, input.file.fileName)
  );
};

export class SyncService {
  private readonly cloud: CloudDownloadPort;
  private readonly vault: VaultStore;
  private readonly notebooks: NotebookSessionProvider;
  private readonly targetFolder: string;
  private readonly now: () => Date;
  private plannedVaultPaths = new Map<string, string>();
  private ambiguousCloudPaths = new Set<string>();

  constructor(options: SyncServiceOptions) {
    this.cloud = options.cloud;
    this.vault = options.vault;
    this.notebooks = options.notebooks;
    this.targetFolder = normalizeRelativePath(options.targetFolder);
    this.now = options.now ?? (() => new Date());
  }

  get manifestPath(): string {
    return `${this.targetFolder}/.sync-manifest.json`;
  }

  planMirrorPaths(inputs: Iterable<FileMirror>, manifest?: SyncManifest): void {
    const plannedInputs = new Map<string, FileMirror>();
    const cloudPaths = new Set<string>();
    this.ambiguousCloudPaths.clear();
    for (const input of inputs) {
      plannedInputs.set(input.file.id, input);
      const path = normalizeRemotePath(input.remotePath);
      if (cloudPaths.has(path)) {
        this.ambiguousCloudPaths.add(path);
      }
      cloudPaths.add(path);
    }
    for (const entry of Object.values(manifest?.files ?? {})) {
      if (
        plannedInputs.has(entry.remoteId) ||
        (isDeviceOnlyId(entry.remoteId) &&
          cloudPaths.has(normalizeRemotePath(entry.remotePath)))
      ) {
        continue;
      }
      plannedInputs.set(entry.remoteId, {
        file: {
          id: entry.remoteId,
          directoryId: entry.directoryId,
          fileName: entry.fileName,
          isFolder: false,
          md5: entry.md5,
          size: 0,
          createTime: 0,
          updateTime: entry.updateTime,
        },
        remotePath: entry.remotePath,
      });
    }
    this.plannedVaultPaths = allocateMirrorPaths(
      this.targetFolder,
      plannedInputs.values(),
    );
  }

  async mirrorFile(
    input: FileMirror,
    callerManifest?: SyncManifest,
    useCloudVersion = false,
    onProgress?: MirrorProgress,
    acknowledgement?: CloudMirrorAcknowledgement,
  ): Promise<MirrorResult> {
    onProgress?.("checking");
    const manifest =
      callerManifest ?? (await loadManifest(this.vault, this.manifestPath));
    const remotePath = `/${normalizeRemotePath(input.remotePath)}`;
    const byId = manifest.files[input.file.id];
    const deviceEntries = Object.values(manifest.files).filter(
      (entry) =>
        entry.awaitingCloud &&
        entry.remoteId !== input.file.id &&
        entry.remotePath === remotePath,
    );
    const deviceEntry = deviceEntries[0];
    if (
      deviceEntry &&
      (byId ||
        deviceEntries.length > 1 ||
        this.ambiguousCloudPaths.has(normalizeRemotePath(remotePath)) ||
        this.plannedVaultPaths.has(deviceEntry.remoteId))
    ) {
      return { status: "source-conflict", vaultPath: deviceEntry.vaultPath };
    }
    const existing = byId ?? deviceEntry;
    const plannedVaultPath = this.plannedVaultPaths.get(input.file.id);
    // An outstanding device copy is linked to its exact remote path. Cloud
    // cannot relocate it, including when a colliding remote name is added.
    if (
      existing?.awaitingCloud &&
      (existing.remotePath !== remotePath ||
        !existing.vaultPath.startsWith(`${this.targetFolder}/`) ||
        (plannedVaultPath && plannedVaultPath !== existing.vaultPath))
    ) {
      return { status: "source-conflict", vaultPath: existing.vaultPath };
    }
    const vaultPath =
      plannedVaultPath ??
      (existing?.remotePath === remotePath &&
      existing.vaultPath.startsWith(`${this.targetFolder}/`)
        ? existing.vaultPath
        : allocatedVaultPath(this.targetFolder, input, manifest));
    let localBytes = await this.vault.readBinary(vaultPath);
    if (plannedVaultPath && existing && existing.vaultPath !== vaultPath) {
      const previousBytes = await this.vault.readBinary(existing.vaultPath);
      if (
        previousBytes !== null &&
        !sameMd5(md5(previousBytes), existing.md5)
      ) {
        return {
          status: "protected",
          vaultPath: existing.vaultPath,
          ...(existing.pageCount !== undefined
            ? { pageCount: existing.pageCount }
            : {}),
        };
      }
      if (previousBytes !== null && localBytes === null) {
        await this.vault.writeBinary(vaultPath, previousBytes);
        await this.vault.delete(existing.vaultPath);
        localBytes = previousBytes;
        existing.vaultPath = vaultPath;
      }
    }
    if (
      localBytes !== null &&
      (!existing ||
        existing.vaultPath !== vaultPath ||
        !sameMd5(md5(localBytes), existing.md5))
    ) {
      const localMd5 = md5(localBytes);
      const reviewedCloudMd5 =
        acknowledgement && !/^[a-f\d]{32}$/i.test(input.file.md5)
          ? (await this.cloud.getDownloadDescriptor(input.file.id)).md5
          : input.file.md5;
      if (
        acknowledgement?.vaultPath === vaultPath &&
        sameMd5(acknowledgement.localMd5, localMd5) &&
        sameMd5(acknowledgement.cloudMd5, reviewedCloudMd5)
      ) {
        return { status: "skipped", vaultPath, cloudAcknowledged: true };
      }
      return {
        status: "protected",
        vaultPath,
        cloudVersions: { localMd5, cloudMd5: input.file.md5 },
        ...(existing?.pageCount !== undefined
          ? { pageCount: existing.pageCount }
          : {}),
      };
    }
    let descriptor;
    try {
      descriptor = await this.cloud.getDownloadDescriptor(input.file.id);
    } catch (error) {
      throw this.downloadError(input.file, error);
    }
    if (
      localBytes &&
      acknowledgement?.vaultPath === vaultPath &&
      sameMd5(acknowledgement.localMd5, md5(localBytes)) &&
      sameMd5(acknowledgement.cloudMd5, descriptor.md5)
    ) {
      return { status: "skipped", vaultPath, cloudAcknowledged: true };
    }
    if (
      existing?.awaitingCloud &&
      !sameMd5(existing.md5, descriptor.md5) &&
      !useCloudVersion
    ) {
      return {
        status: "source-conflict",
        vaultPath,
        ...(localBytes
          ? {
              cloudVersions: {
                localMd5: md5(localBytes),
                cloudMd5: descriptor.md5,
              },
            }
          : {}),
      };
    }

    if (
      existing &&
      sameMd5(existing.md5, descriptor.md5) &&
      existing.vaultPath === vaultPath &&
      localBytes !== null
    ) {
      if (existing.awaitingCloud) {
        const adopted = {
          ...existing,
          remoteId: input.file.id,
          directoryId: input.file.directoryId,
          updateTime: input.file.updateTime,
        };
        delete adopted.awaitingCloud;
        delete manifest.files[existing.remoteId];
        manifest.files[input.file.id] = adopted;
        if (!callerManifest) {
          await saveManifest(this.vault, this.manifestPath, manifest);
        }
      }
      return {
        status: "skipped",
        vaultPath,
        ...(existing.pageCount !== undefined
          ? { pageCount: existing.pageCount }
          : {}),
      };
    }

    let bytes: Uint8Array;
    try {
      onProgress?.("downloading");
      bytes = await this.cloud.download(descriptor.url);
    } catch (error) {
      throw this.downloadError(input.file, error);
    }
    const pageCount = input.file.fileName.toLowerCase().endsWith(".note")
      ? await this.readNotebookPageCount(vaultPath, descriptor.md5, bytes)
      : undefined;
    const entry = this.cloudManifestEntry(
      input,
      vaultPath,
      descriptor.md5,
      pageCount,
      existing,
    );

    if (existing?.deviceRevision) {
      if (!sameMd5(md5(bytes), descriptor.md5)) {
        throw new Error(`Cloud checksum did not match for ${remotePath}`);
      }
      if (
        !(await this.localCopyUnchanged(
          vaultPath,
          localBytes === null ? null : md5(localBytes),
        ))
      ) {
        return { status: "protected", vaultPath };
      }
    }
    await this.vault.writeBinary(vaultPath, bytes);
    if (existing && existing.remoteId !== input.file.id) {
      delete manifest.files[existing.remoteId];
    }
    manifest.files[input.file.id] = entry;
    if (!callerManifest) {
      await saveManifest(this.vault, this.manifestPath, manifest);
    }
    return {
      status: "mirrored",
      vaultPath,
      ...(pageCount !== undefined ? { pageCount } : {}),
    };
  }

  private cloudManifestEntry(
    input: FileMirror,
    vaultPath: string,
    checksum: string,
    pageCount: number | undefined,
    existing?: SyncManifestFile,
  ): SyncManifestFile {
    const remotePath = `/${normalizeRemotePath(input.remotePath)}`;
    return {
      remoteId: input.file.id,
      directoryId: input.file.directoryId,
      fileName: input.file.fileName,
      remotePath,
      md5: checksum,
      updateTime: input.file.updateTime,
      vaultPath,
      syncedAt: this.now().toISOString(),
      ...(pageCount !== undefined ? { pageCount } : {}),
      ...(existing?.lastExport ? { lastExport: existing.lastExport } : {}),
      ...(existing?.watchHooks ? { watchHooks: existing.watchHooks } : {}),
      ...(existing?.remotePath === remotePath && existing.deviceRevision
        ? { deviceRevision: existing.deviceRevision }
        : {}),
    };
  }

  async resolveCloudMirrorConflict(
    conflict: CloudMirrorConflict,
    resolution: CloudMirrorResolution,
    manifest: SyncManifest,
    createCopy: (path: string, bytes: Uint8Array) => Promise<void>,
  ): Promise<{
    acknowledgement?: CloudMirrorAcknowledgement;
    copyPath?: string;
  }> {
    const matches = Object.values(manifest.files).filter(
      (entry) => entry.remotePath === conflict.remotePath,
    );
    const existing = matches[0];
    const input = { file: conflict.file, remotePath: conflict.remotePath };
    const expectedPath =
      existing?.vaultPath ??
      allocatedVaultPath(this.targetFolder, input, manifest);
    if (
      matches.length > 1 ||
      (existing &&
        existing.remoteId !== conflict.file.id &&
        !isDeviceOnlyId(existing.remoteId)) ||
      expectedPath !== conflict.vaultPath ||
      normalizeRelativePath(conflict.vaultPath) !== conflict.vaultPath ||
      !conflict.vaultPath.startsWith(`${this.targetFolder}/`)
    )
      throw new Error(
        "The notebook path changed. Sync again before resolving this item.",
      );
    const initialMd5 = (await this.localRevision(conflict.vaultPath))?.md5;
    const replacementAlreadyWritten =
      resolution === "use-cloud" &&
      initialMd5 &&
      sameMd5(initialMd5, conflict.cloudMd5);
    if (
      !initialMd5 ||
      (!sameMd5(initialMd5, conflict.localMd5) && !replacementAlreadyWritten)
    ) {
      throw new Error(
        "The vault copy changed. Sync again to review the latest versions.",
      );
    }
    const descriptor = await this.cloud.getDownloadDescriptor(conflict.file.id);
    if (!sameMd5(descriptor.md5, conflict.cloudMd5)) {
      throw new Error(
        "The Cloud copy changed. Sync again to review the latest versions.",
      );
    }
    const checkVault = async () => {
      if (!(await this.localCopyUnchanged(conflict.vaultPath, initialMd5))) {
        throw new Error(
          "The vault copy changed. Sync again to review the latest versions.",
        );
      }
    };
    const acknowledge = (): CloudMirrorAcknowledgement => ({
      vaultPath: conflict.vaultPath,
      localMd5: conflict.localMd5,
      cloudMd5: descriptor.md5,
    });
    if (resolution === "keep-vault") {
      await checkVault();
      return { acknowledgement: acknowledge() };
    }
    const bytes = await this.cloud.download(descriptor.url);
    const checksum = md5(bytes);
    if (!sameMd5(checksum, descriptor.md5))
      throw new Error(
        "The downloaded Cloud copy failed its checksum check. Retry this item.",
      );
    const pageCount = conflict.file.fileName.toLowerCase().endsWith(".note")
      ? await this.readNotebookPageCount(conflict.vaultPath, checksum, bytes)
      : undefined;
    if (resolution === "keep-both") {
      if (sameMd5(checksum, initialMd5)) {
        await checkVault();
        return { acknowledgement: acknowledge() };
      }
      const dot = conflict.vaultPath.lastIndexOf(".");
      const hasExtension = dot > conflict.vaultPath.lastIndexOf("/");
      const stem = hasExtension
        ? conflict.vaultPath.slice(0, dot)
        : conflict.vaultPath;
      const extension = hasExtension ? conflict.vaultPath.slice(dot) : "";
      for (let index = 1; index <= 100; index += 1) {
        const copyPath = `${stem} (Cloud${index === 1 ? "" : ` ${index}`})${extension}`;
        const prior = await this.vault.readBinary(copyPath).catch(() => null);
        if (prior && sameMd5(md5(prior), checksum)) {
          await checkVault();
          return { acknowledgement: acknowledge(), copyPath };
        }
        if (!(await this.vault.exists(copyPath))) {
          await checkVault();
          await createCopy(copyPath, bytes);
          return { acknowledgement: acknowledge(), copyPath };
        }
      }
      throw new Error("Could not find an available name for the Cloud copy.");
    }
    await checkVault();
    if (!sameMd5(initialMd5, checksum))
      await this.vault.writeBinary(conflict.vaultPath, bytes);
    if (existing && existing.remoteId !== conflict.file.id)
      delete manifest.files[existing.remoteId];
    manifest.files[conflict.file.id] = this.cloudManifestEntry(
      input,
      conflict.vaultPath,
      checksum,
      pageCount,
      existing,
    );
    return {};
  }

  async mirrorDeviceNotebook(
    file: DeviceFileEntry,
    source: string,
    download: () => Promise<Uint8Array>,
    manifest: SyncManifest,
    reuseCloudCopy = false,
    acknowledgement?: WifiMirrorAcknowledgement,
  ): Promise<MirrorResult> {
    const target = this.deviceMirrorTarget(file, manifest);
    const { remotePath, existing, vaultPath } = target;
    if (target.ambiguous) {
      return { status: "source-conflict", vaultPath };
    }

    const local = await this.localRevision(vaultPath);
    const localMd5 = local?.md5 ?? null;
    const previous = existing?.deviceRevision;
    const sameDeviceMetadata =
      Boolean(file.modifiedAt) &&
      previous?.source === source &&
      previous.modifiedAt === file.modifiedAt &&
      previous.size === file.size;
    const knownDeviceMd5 =
      sameDeviceMetadata && !previous?.reusedCloudCopy
        ? previous?.md5
        : undefined;
    const conflict = (
      status: "protected" | "source-conflict",
      deviceMd5?: string,
      reason?: string,
    ): MirrorResult => ({
      status,
      vaultPath,
      ...(reason ? { wifiConflictReason: reason } : {}),
      ...(localMd5
        ? {
            wifiVersions: { localMd5, ...(deviceMd5 ? { deviceMd5 } : {}) },
          }
        : {}),
    });
    const reviewedRevision =
      acknowledgement &&
      localMd5 &&
      acknowledgement.vaultPath === vaultPath &&
      sameMd5(acknowledgement.localMd5, localMd5) &&
      sameWifiFileRevision(file, acknowledgement.file);
    if (reviewedRevision && hasWifiFileRevision(file)) {
      return { status: "skipped", vaultPath, wifiAcknowledged: true };
    }
    const checksumToVerify = reviewedRevision
      ? acknowledgement.deviceMd5
      : undefined;
    const localEdit =
      localMd5 !== null && existing && !sameMd5(localMd5, existing.md5);
    if (localEdit && !checksumToVerify) {
      return conflict("protected", knownDeviceMd5);
    }

    const cloudCopyIsCurrent =
      existing &&
      !existing.awaitingCloud &&
      !isDeviceOnlyId(existing.remoteId) &&
      local &&
      !localEdit;
    const tabletIsOlder =
      cloudCopyIsCurrent &&
      isDeviceOlderThanCloud({
        cloudUpdateTime: existing.updateTime,
        deviceModifiedAt: file.modifiedAt,
        now: this.now().getTime(),
      });

    if (
      reuseCloudCopy &&
      cloudCopyIsCurrent &&
      (!sameDeviceMetadata || !previous || !sameMd5(previous.md5, local.md5)) &&
      canReuseCloudCopyOnWifi({
        cloudUpdateTime: existing.updateTime,
        deviceModifiedAt: file.modifiedAt,
        deviceSize: file.size,
        localSize: local.size,
        now: this.now().getTime(),
      })
    ) {
      manifest.files[existing.remoteId] = {
        ...existing,
        deviceRevision: {
          ...this.deviceRevision(file, source, local.md5),
          reusedCloudCopy: true,
        },
      };
      return {
        status: "skipped",
        vaultPath,
        reusedCloudCopy: true,
        ...(existing.pageCount !== undefined
          ? { pageCount: existing.pageCount }
          : {}),
      };
    }
    if (
      reuseCloudCopy &&
      tabletIsOlder &&
      file.size > 0 &&
      file.size !== local.size
    ) {
      return conflict(
        "source-conflict",
        knownDeviceMd5,
        "The tablet reports an older, different-sized version. Kept the verified Cloud copy for review in Activity.",
      );
    }
    if (
      localMd5 !== null &&
      !checksumToVerify &&
      sameDeviceMetadata &&
      previous &&
      (!previous.reusedCloudCopy || reuseCloudCopy)
    ) {
      return sameMd5(localMd5, previous.md5)
        ? { status: "skipped", vaultPath }
        : conflict("source-conflict", knownDeviceMd5);
    }

    const bytes = await download();
    if (file.size > 0 && bytes.byteLength !== file.size) {
      throw new Error(
        "Notebook size changed during download. Run the Wi-Fi download again.",
      );
    }
    const checksum = md5(bytes);
    if (checksumToVerify && sameMd5(checksumToVerify, checksum)) {
      return { status: "skipped", vaultPath, wifiAcknowledged: true };
    }
    if (
      localEdit ||
      (localMd5 !== null && !existing && !sameMd5(localMd5, checksum))
    ) {
      return conflict("protected", checksum);
    }
    if (
      existing &&
      !sameMd5(checksum, existing.md5) &&
      (tabletIsOlder || (previous && sameMd5(checksum, previous.md5)))
    ) {
      if (previous?.reusedCloudCopy) {
        manifest.files[existing.remoteId] = {
          ...existing,
          deviceRevision: this.deviceRevision(file, source, checksum),
        };
      }
      return conflict(
        "source-conflict",
        checksum,
        "The tablet and verified vault copies differ. Kept the vault copy for review in Activity.",
      );
    }
    const shouldWrite = localMd5 === null || !sameMd5(localMd5, checksum);
    const pageCount =
      shouldWrite || existing?.pageCount === undefined
        ? await this.readNotebookPageCount(vaultPath, checksum, bytes)
        : existing.pageCount;
    if (shouldWrite) {
      if (!(await this.localCopyUnchanged(vaultPath, localMd5))) {
        return { status: "protected", vaultPath };
      }
      await this.vault.writeBinary(vaultPath, bytes);
    }
    this.writeDeviceManifestEntry(
      manifest,
      file,
      source,
      remotePath,
      vaultPath,
      checksum,
      pageCount,
      existing,
    );
    return {
      status: shouldWrite ? "mirrored" : "skipped",
      vaultPath,
      pageCount,
    };
  }

  async resolveWifiMirrorConflict(
    conflict: WifiMirrorConflict,
    resolution: WifiMirrorResolution,
    manifest: SyncManifest,
    download: () => Promise<Uint8Array>,
    createCopy: (path: string, bytes: Uint8Array) => Promise<void>,
  ): Promise<{
    acknowledgement?: WifiMirrorAcknowledgement;
    copyPath?: string;
  }> {
    const { file, source, vaultPath, localMd5 } = conflict;
    const target = this.deviceMirrorTarget(file, manifest);
    const staleVaultCopy = () =>
      new Error(
        "The vault copy or its path changed. Run Wi-Fi sync again to review the latest copies.",
      );
    const checkVaultCopy = async () => {
      if (!(await this.localCopyUnchanged(vaultPath, localMd5))) {
        throw staleVaultCopy();
      }
    };
    if (target.ambiguous || target.vaultPath !== vaultPath) {
      throw staleVaultCopy();
    }
    const initialMd5 = (await this.localRevision(vaultPath))?.md5;
    // The previous attempt may have written the verified notebook before saving the manifest.
    const canResumeReplacement =
      resolution === "use-device" &&
      initialMd5 &&
      conflict.deviceMd5 &&
      sameMd5(initialMd5, conflict.deviceMd5);
    if (
      !initialMd5 ||
      (!sameMd5(initialMd5, localMd5) && !canResumeReplacement)
    ) {
      throw staleVaultCopy();
    }

    const acknowledge = (deviceMd5?: string): WifiMirrorAcknowledgement => ({
      vaultPath,
      localMd5,
      file,
      ...(deviceMd5 ? { deviceMd5 } : {}),
    });
    if (
      resolution === "keep-vault" &&
      (hasWifiFileRevision(file) || conflict.deviceMd5)
    ) {
      return { acknowledgement: acknowledge(conflict.deviceMd5) };
    }

    const bytes = await download();
    const checksum = md5(bytes);
    if (
      (file.size > 0 && bytes.byteLength !== file.size) ||
      (conflict.deviceMd5 && !sameMd5(checksum, conflict.deviceMd5))
    ) {
      throw new Error(
        "The Supernote copy changed. Run Wi-Fi sync again to review the latest copies.",
      );
    }

    if (
      resolution === "keep-vault" ||
      (resolution === "keep-both" && sameMd5(checksum, localMd5))
    ) {
      await checkVaultCopy();
      return { acknowledgement: acknowledge(checksum) };
    }
    const pageCount = await this.readNotebookPageCount(
      vaultPath,
      checksum,
      bytes,
    );
    if (resolution === "keep-both") {
      const nameWithoutExtension = vaultPath.slice(0, -5);
      for (let index = 1; index <= 100; index += 1) {
        const copyPath =
          nameWithoutExtension +
          (index === 1 ? " (Supernote).note" : ` (Supernote ${index}).note`);
        if (!(await this.vault.exists(copyPath))) {
          await checkVaultCopy();
          await createCopy(copyPath, bytes);
          return { acknowledgement: acknowledge(checksum), copyPath };
        }
        const prior = await this.vault.readBinary(copyPath).catch(() => null);
        if (prior && sameMd5(md5(prior), checksum)) {
          await checkVaultCopy();
          return { acknowledgement: acknowledge(checksum), copyPath };
        }
      }
      throw new Error(
        "Could not find an available name for the Supernote copy.",
      );
    }

    if (!(await this.localCopyUnchanged(vaultPath, initialMd5))) {
      throw staleVaultCopy();
    }
    if (!sameMd5(checksum, initialMd5)) {
      await this.vault.writeBinary(vaultPath, bytes);
    }
    this.writeDeviceManifestEntry(
      manifest,
      file,
      source,
      target.remotePath,
      vaultPath,
      checksum,
      pageCount,
      target.existing,
    );
    return {};
  }

  private deviceMirrorTarget(file: DeviceFileEntry, manifest: SyncManifest) {
    const remotePath = `/${normalizeRemotePath(file.relativePath)}`;
    const entries = Object.values(manifest.files);
    const exactMatches = entries.filter(
      (entry) => entry.remotePath === remotePath,
    );
    const existing = exactMatches[0];
    const vaultPath =
      existing?.vaultPath ??
      mirrorFilePath(this.targetFolder, remotePath, file.name);
    const ambiguous =
      exactMatches.length > 1 ||
      !vaultPath.startsWith(`${this.targetFolder}/`) ||
      entries.some(
        (entry) =>
          entry.remoteId !== existing?.remoteId &&
          mirrorPathKey(entry.vaultPath) === mirrorPathKey(vaultPath),
      );
    return { remotePath, existing, vaultPath, ambiguous };
  }

  private deviceRevision(
    file: DeviceFileEntry,
    source: string,
    checksum: string,
  ): DeviceRevision {
    return {
      md5: checksum,
      source,
      size: file.size,
      ...(file.modifiedAt ? { modifiedAt: file.modifiedAt } : {}),
    };
  }

  private writeDeviceManifestEntry(
    manifest: SyncManifest,
    file: DeviceFileEntry,
    source: string,
    remotePath: string,
    vaultPath: string,
    checksum: string,
    pageCount: number,
    existing: SyncManifestFile | undefined,
  ): void {
    const id = existing?.remoteId ?? `device:${remotePath}`;
    const awaitingCloud =
      !existing || existing.awaitingCloud || !sameMd5(existing.md5, checksum);
    manifest.files[id] = {
      ...existing,
      remoteId: id,
      directoryId: existing?.directoryId ?? "",
      fileName: file.name,
      remotePath,
      md5: checksum,
      updateTime: existing?.updateTime ?? 0,
      vaultPath,
      syncedAt: this.now().toISOString(),
      pageCount,
      deviceRevision: this.deviceRevision(file, source, checksum),
      ...(awaitingCloud ? { awaitingCloud: true } : {}),
    };
  }

  async removeMirroredFile(
    remoteId: string,
    callerManifest?: SyncManifest,
  ): Promise<MirroredFileRemovalResult | null> {
    const manifest =
      callerManifest ?? (await loadManifest(this.vault, this.manifestPath));
    const existing = manifest.files[remoteId];
    if (!existing) {
      return null;
    }

    if (existing.awaitingCloud) {
      return {
        remotePath: existing.remotePath,
        vaultPath: existing.vaultPath,
        status: "protected",
      };
    }
    const localBytes = await this.vault.readBinary(existing.vaultPath);
    if (localBytes !== null && !sameMd5(md5(localBytes), existing.md5)) {
      return {
        remotePath: existing.remotePath,
        vaultPath: existing.vaultPath,
        status: "protected",
      };
    }
    await this.vault.delete(existing.vaultPath);
    delete manifest.files[remoteId];
    this.plannedVaultPaths.delete(remoteId);
    if (!callerManifest) {
      await saveManifest(this.vault, this.manifestPath, manifest);
    }
    return {
      remotePath: existing.remotePath,
      vaultPath: existing.vaultPath,
      status: "removed",
    };
  }

  private async readNotebookPageCount(
    path: string,
    revision: string,
    bytes: Uint8Array,
  ): Promise<number> {
    const session = await this.notebooks.open({
      path: `candidate:${revision}:${path}`,
      revision,
      bytes,
      transfer: "copy",
    });
    try {
      return session.descriptor.pageCount;
    } finally {
      session.close();
    }
  }

  private async localCopyUnchanged(
    path: string,
    before: string | null,
  ): Promise<boolean> {
    const after = (await this.localRevision(path))?.md5 ?? null;
    return before === null || after === null
      ? before === after
      : sameMd5(before, after);
  }

  private async localRevision(
    path: string,
  ): Promise<{ md5: string; size: number } | null> {
    const bytes = await this.vault.readBinary(path);
    return bytes === null ? null : { md5: md5(bytes), size: bytes.byteLength };
  }

  private downloadError(file: CloudFile, error: unknown): Error {
    const size = (file.size / (1024 * 1024)).toFixed(1);
    return new Error(
      `Download failed for ${file.fileName} (${size} MB): ${
        error instanceof Error ? error.message : "unknown cloud error"
      }`,
      { cause: error },
    );
  }
}
