import type { CloudFile } from "../cloud/types";

export type CloudMirrorResolution = "keep-vault" | "use-cloud" | "keep-both";

export interface CloudMirrorConflict {
  id: string;
  file: CloudFile;
  remotePath: string;
  vaultPath: string;
  localMd5: string;
  cloudMd5: string;
}

export interface CloudMirrorAcknowledgement {
  vaultPath: string;
  localMd5: string;
  cloudMd5: string;
}
