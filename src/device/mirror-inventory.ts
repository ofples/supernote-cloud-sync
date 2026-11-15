import type { DeviceFileEntry } from "./device-client";

export const collectDeviceMirrorInventory = async (
  paths: readonly string[],
  listFiles: (path: string) => Promise<DeviceFileEntry[]>,
): Promise<{ files: DeviceFileEntry[]; warnings: string[] }> => {
  const filesByPath = new Map<string, DeviceFileEntry>();
  const warnings: string[] = [];

  for (const path of paths) {
    try {
      for (const file of await listFiles(path)) {
        if (!filesByPath.has(file.relativePath)) {
          filesByPath.set(file.relativePath, file);
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(`${path}: ${detail}`);
    }
  }

  return { files: [...filesByPath.values()], warnings };
};
