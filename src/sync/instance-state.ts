import type { PairBaseline } from "./pair-sync-service";
import type { DeviceFileEntry } from "../device/device-client";
import type {
  WifiMirrorAcknowledgement,
  WifiMirrorConflict,
} from "./wifi-mirror-conflict";
import type {
  CloudMirrorAcknowledgement,
  CloudMirrorConflict,
} from "./cloud-mirror-conflict";
import type { ReaderTheme } from "../viewer/reader-toolbar";
import {
  normalizePerformanceDiagnostics,
  type PerformanceDiagnosticsSnapshot,
} from "../onboarding/performance-diagnostics";

interface DeviceLocalStorage {
  loadLocalStorage(key: string): unknown | null;
  saveLocalStorage(key: string, value: unknown | null): void;
}

export interface SendDestination {
  directoryId: string;
  remotePath: string;
}

export interface MirrorDirectoryState {
  remotePath: string;
  vaultPath: string;
}

export interface InstanceState {
  version: 1;
  sessionToken: string | null;
  autoSyncMinutes: number;
  runAutomationsOnThisDevice: boolean;
  lastFullSyncAt: string | null;
  pairBaselines: Record<string, PairBaseline>;
  wifiConflicts: Record<string, WifiMirrorConflict>;
  wifiAcknowledgements: Record<string, WifiMirrorAcknowledgement>;
  cloudConflicts: Record<string, CloudMirrorConflict>;
  cloudAcknowledgements: Record<string, CloudMirrorAcknowledgement>;
  mirrorDirectories: Record<string, MirrorDirectoryState>;
  lastSendDestination: SendDestination | null;
  deviceAddress: string;
  reuseCloudCopiesOnWifi: boolean;
  readerTheme: ReaderTheme | null;
  performanceDiagnostics: PerformanceDiagnosticsSnapshot;
}

export interface LegacyInstanceState {
  sessionToken?: unknown;
  autoSyncMinutes?: unknown;
}

const STORAGE_KEY = "supernote-cloud-sync:instance-state";

export const emptyInstanceState = (): InstanceState => ({
  version: 1,
  sessionToken: null,
  autoSyncMinutes: 0,
  runAutomationsOnThisDevice: false,
  lastFullSyncAt: null,
  pairBaselines: {},
  wifiConflicts: {},
  wifiAcknowledgements: {},
  cloudConflicts: {},
  cloudAcknowledgements: {},
  mirrorDirectories: {},
  lastSendDestination: null,
  deviceAddress: "",
  reuseCloudCopiesOnWifi: false,
  readerTheme: null,
  performanceDiagnostics: { active: [], recent: [] },
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasStringFields = (
  value: Record<string, unknown>,
  fields: readonly string[],
): boolean => fields.every((field) => typeof value[field] === "string");

const validPairBaseline = (value: unknown): value is PairBaseline =>
  isRecord(value) &&
  value.version === 1 &&
  typeof value.initialized === "boolean" &&
  isRecord(value.entries) &&
  Object.values(value.entries).every(
    (entry) =>
      isRecord(entry) &&
      hasStringFields(entry, [
        "localRelativePath",
        "remoteRelativePath",
        "remoteId",
        "directoryId",
        "fileName",
        "checksum",
      ]),
  ) &&
  (value.directories === undefined || isRecord(value.directories)) &&
  Object.values(value.directories ?? {}).every(
    (directory) =>
      isRecord(directory) &&
      hasStringFields(directory, [
        "localRelativePath",
        "remoteRelativePath",
        "remoteId",
        "directoryId",
        "fileName",
      ]),
  ) &&
  isRecord(value.conflicts) &&
  Object.values(value.conflicts).every(
    (conflict) =>
      isRecord(conflict) &&
      hasStringFields(conflict, [
        "id",
        "kind",
        "localRelativePath",
        "remoteRelativePath",
      ]) &&
      (conflict.localChecksum === null ||
        typeof conflict.localChecksum === "string") &&
      (conflict.remoteChecksum === null ||
        typeof conflict.remoteChecksum === "string"),
  );

const validMirrorDirectory = (value: unknown): value is MirrorDirectoryState =>
  isRecord(value) &&
  typeof value.remotePath === "string" &&
  typeof value.vaultPath === "string";

const validRelativePath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  value
    .split("/")
    .every((part) => part.length > 0 && part !== "." && part !== "..");

const validDeviceFile = (value: unknown): value is DeviceFileEntry =>
  isRecord(value) &&
  validRelativePath(value.relativePath) &&
  typeof value.name === "string" &&
  value.name.length > 0 &&
  typeof value.size === "number" &&
  Number.isFinite(value.size) &&
  value.size >= 0 &&
  (value.modifiedAt === undefined || typeof value.modifiedAt === "string") &&
  typeof value.isDirectory === "boolean" &&
  !value.isDirectory;

const validWifiVersions = (value: Record<string, unknown>): boolean =>
  typeof value.localMd5 === "string" &&
  value.localMd5.length > 0 &&
  (value.deviceMd5 === undefined ||
    (typeof value.deviceMd5 === "string" && value.deviceMd5.length > 0));

const validWifiConflict = (value: unknown): value is WifiMirrorConflict =>
  isRecord(value) &&
  validWifiVersions(value) &&
  typeof value.id === "string" &&
  value.id.length > 0 &&
  typeof value.address === "string" &&
  value.address.length > 0 &&
  typeof value.source === "string" &&
  value.source.length > 0 &&
  validRelativePath(value.vaultPath) &&
  validDeviceFile(value.file);

const validWifiAcknowledgement = (
  value: unknown,
): value is WifiMirrorAcknowledgement =>
  isRecord(value) &&
  validWifiVersions(value) &&
  validRelativePath(value.vaultPath) &&
  validDeviceFile(value.file);

const validWifiMap = <T>(
  value: unknown,
  valid: (entry: unknown) => entry is T,
): Record<string, T> => {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => valid(entry)),
  ) as Record<string, T>;
};

const validMd5 = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f\d]{32}$/i.test(value);

const validCloudConflict = (value: unknown): value is CloudMirrorConflict =>
  isRecord(value) &&
  typeof value.id === "string" &&
  value.id.length > 0 &&
  isRecord(value.file) &&
  value.file.id === value.id &&
  value.file.isFolder === false &&
  typeof value.remotePath === "string" &&
  validRelativePath(value.remotePath.replace(/^\//, "")) &&
  validRelativePath(value.vaultPath) &&
  validMd5(value.localMd5) &&
  validMd5(value.cloudMd5);

const validCloudAcknowledgement = (
  value: unknown,
): value is CloudMirrorAcknowledgement =>
  isRecord(value) &&
  validRelativePath(value.vaultPath) &&
  validMd5(value.localMd5) &&
  validMd5(value.cloudMd5);

const parseInstanceState = (value: unknown): InstanceState | null => {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    (value.sessionToken !== null && typeof value.sessionToken !== "string") ||
    typeof value.autoSyncMinutes !== "number" ||
    !Number.isFinite(value.autoSyncMinutes) ||
    value.autoSyncMinutes < 0 ||
    typeof value.runAutomationsOnThisDevice !== "boolean" ||
    (value.lastFullSyncAt !== undefined &&
      value.lastFullSyncAt !== null &&
      typeof value.lastFullSyncAt !== "string") ||
    !isRecord(value.pairBaselines) ||
    !Object.values(value.pairBaselines).every(validPairBaseline) ||
    (value.mirrorDirectories !== undefined &&
      (!isRecord(value.mirrorDirectories) ||
        !Object.values(value.mirrorDirectories).every(validMirrorDirectory)))
  ) {
    return null;
  }
  const destination = value.lastSendDestination;
  if (
    destination !== null &&
    (!isRecord(destination) ||
      typeof destination.directoryId !== "string" ||
      typeof destination.remotePath !== "string")
  ) {
    return null;
  }
  const { deviceFolders: _legacyDeviceFolders, ...stored } = value;
  const state = JSON.parse(JSON.stringify(stored)) as InstanceState;
  state.lastFullSyncAt ??= null;
  state.mirrorDirectories ??= {};
  state.wifiConflicts = validWifiMap(value.wifiConflicts, validWifiConflict);
  state.wifiAcknowledgements = validWifiMap(
    value.wifiAcknowledgements,
    validWifiAcknowledgement,
  );
  state.cloudConflicts = validWifiMap(value.cloudConflicts, validCloudConflict);
  state.cloudAcknowledgements = validWifiMap(
    value.cloudAcknowledgements,
    validCloudAcknowledgement,
  );
  state.deviceAddress =
    typeof value.deviceAddress === "string" ? value.deviceAddress : "";
  state.reuseCloudCopiesOnWifi = value.reuseCloudCopiesOnWifi === true;
  state.readerTheme =
    value.readerTheme === "light" || value.readerTheme === "dark"
      ? value.readerTheme
      : null;
  state.performanceDiagnostics = normalizePerformanceDiagnostics(
    value.performanceDiagnostics,
  );
  for (const baseline of Object.values(state.pairBaselines)) {
    baseline.directories ??= {};
  }
  return state;
};

export class InstanceStateStore {
  constructor(
    private readonly storage: DeviceLocalStorage,
    private readonly key = STORAGE_KEY,
  ) {}

  load(legacy: LegacyInstanceState = {}): InstanceState {
    const stored = this.storage.loadLocalStorage(this.key);
    if (stored !== null) {
      return parseInstanceState(stored) ?? emptyInstanceState();
    }

    const state = emptyInstanceState();
    let migrated = false;
    if (typeof legacy.sessionToken === "string" && legacy.sessionToken) {
      state.sessionToken = legacy.sessionToken;
      migrated = true;
    }
    if (
      typeof legacy.autoSyncMinutes === "number" &&
      Number.isFinite(legacy.autoSyncMinutes) &&
      legacy.autoSyncMinutes >= 0
    ) {
      state.autoSyncMinutes = legacy.autoSyncMinutes;
      migrated = true;
    }
    if (migrated) {
      this.save(state);
    }
    return state;
  }

  save(state: InstanceState): void {
    const parsed = parseInstanceState(state);
    if (!parsed) {
      throw new Error("Refusing to save invalid Supernote Instance state");
    }
    this.storage.saveLocalStorage(this.key, parsed);
  }
}
