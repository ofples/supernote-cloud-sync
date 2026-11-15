import type { CloudItem } from "./types";
import { normalizeOptionalRelativePath } from "../shared/path";

/** Resolve path-only Wi-Fi selections to a Cloud directory ID. */
export const resolveCloudMirrorFolder = async (
  directoryId: string | null,
  remotePath: string,
  listDirectory: (directoryId: string) => Promise<readonly CloudItem[]>,
): Promise<string> => {
  if (directoryId !== null) return directoryId;

  const segments = normalizeOptionalRelativePath(remotePath)
    .split("/")
    .filter(Boolean);
  if (segments.length === 0) return "0";

  let parentId = "0";
  for (const segment of segments) {
    const children = await listDirectory(parentId);
    const matches = children.filter(
      (item) => item.isFolder && item.fileName === segment,
    );
    if (matches.length === 0) {
      throw new Error(`Cloud mirror folder not found at ${remotePath}.`);
    }
    if (matches.length > 1) {
      throw new Error(
        `Cloud mirror folder path is ambiguous at ${segment} in ${remotePath}.`,
      );
    }
    parentId = matches[0]!.id;
  }
  return parentId;
};
