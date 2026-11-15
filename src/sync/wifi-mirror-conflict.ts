import type { DeviceFileEntry } from "../device/device-client";

export type WifiMirrorResolution = "keep-vault" | "use-device" | "keep-both";

export interface WifiMirrorVersions {
  localMd5: string;
  deviceMd5?: string;
}

export interface WifiMirrorConflict extends WifiMirrorVersions {
  id: string;
  address: string;
  source: string;
  vaultPath: string;
  file: DeviceFileEntry;
}

export interface WifiMirrorAcknowledgement extends WifiMirrorVersions {
  vaultPath: string;
  file: DeviceFileEntry;
}

export const wifiMirrorConflictId = (
  source: string,
  relativePath: string,
): string =>
  `${encodeURIComponent(source)}::${encodeURIComponent(relativePath)}`;

export const sameWifiFileRevision = (
  left: DeviceFileEntry,
  right: DeviceFileEntry,
): boolean =>
  left.relativePath === right.relativePath &&
  left.name === right.name &&
  left.size === right.size &&
  left.modifiedAt === right.modifiedAt;

export const hasWifiFileRevision = (file: DeviceFileEntry): boolean =>
  Number.isFinite(file.size) &&
  file.size > 0 &&
  typeof file.modifiedAt === "string" &&
  file.modifiedAt.trim().length > 0;
