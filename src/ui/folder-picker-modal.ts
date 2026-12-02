import {
  ButtonComponent,
  Menu,
  Modal,
  Platform,
  setIcon,
  type App,
} from "obsidian";

import type { SupernoteCloudClient } from "../cloud/client";
import type { CloudFile, CloudItem } from "../cloud/types";
import { cloudBrowserFilePresentation } from "./cloud-browser-presentation";
import type { CloudBrowserSyncStatus } from "./cloud-browser-status";
import {
  SyncProgressView,
  type SyncActivityPort,
} from "../run/sync-progress-view";

export type OpenCloudFile = (
  file: CloudFile,
  remotePath: string,
) => Promise<void>;
export interface DeviceBrowserSession {
  listDirectory(directoryId: string): Promise<CloudItem[]>;
  openFile: OpenCloudFile;
  mirrorFolder: MirrorCloudFolder;
  syncMirrors: () => Promise<boolean>;
  folderStatus(remotePath: string): "not-synced" | "mirrored" | "included";
  hasSavedMirrors(): boolean;
}
export interface DeviceBrowserOptions {
  savedAddress: string;
  canDiscover: boolean;
  discover(
    signal: AbortSignal,
    onProgress: (progress: { checked: number; total: number }) => void,
  ): Promise<string | null>;
  connect(address: string, signal: AbortSignal): Promise<DeviceBrowserSession>;
  syncDeviceOnConnect?: boolean;
}
export type MirrorCloudFolder = (
  directoryId: string,
  remotePath: string,
) => Promise<boolean>;
export interface StopMirroringPreview {
  remoteIds: string[];
}
export type PreviewStopMirroringFolder = (
  directoryId: string | null,
  remotePath: string,
) => Promise<StopMirroringPreview>;
export type StopMirroringFolder = (
  directoryId: string | null,
  remotePath: string,
  preview: StopMirroringPreview,
) => Promise<void>;

export interface CloudBrowserItemState {
  status: CloudBrowserSyncStatus;
  includedVia?: string | null;
}

export type ResolveCloudBrowserState = (
  item: Pick<CloudItem, "id" | "isFolder" | "md5">,
  remotePath: string,
) => CloudBrowserItemState;

const STATUS_LABELS: Record<CloudBrowserSyncStatus, string> = {
  "not-synced": "Not synced",
  mirrored: "Mirrored",
  included: "Included",
  downloaded: "Downloaded",
  "update-available": "Update available",
  "device-version": "Device copy kept",
  "writable-sync": "Paired folder",
};

const SAVED_DEVICE_MIRRORS = "saved-device-mirrors";

interface Location {
  id: string;
  path: string;
  label: string;
}

interface FolderPickerModalOptions {
  syncActivity?: SyncActivityPort;
  device?: DeviceBrowserOptions;
  initialSource?: "cloud" | "device";
  cloudAvailable?: boolean;
  folderActionLabel?: string;
  foldersOnly?: boolean;
  initialLocation?: {
    id: string;
    path: string;
    label?: string;
  };
  onChanged?: () => void;
  openDownloadedFile?: OpenCloudFile;
  previewStopMirroringFolder?: PreviewStopMirroringFolder;
  stopMirroringFolder?: StopMirroringFolder;
}

type RetryKind = "download" | "mirror" | "stop";
type NavigationDirection = "forward" | "back" | "replace";

interface OperationError {
  kind: RetryKind;
  message: string;
  retryStatus?: CloudBrowserSyncStatus;
}

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

class StopMirroringConfirmationModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly remotePath: string,
    private readonly fileCount: number,
    private readonly resolve: (confirmed: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.empty();
    this.setTitle("Stop mirroring?");
    this.contentEl.createEl("p", {
      text:
        this.fileCount === 0
          ? `${this.remotePath} will no longer receive updates from Cloud or your Supernote. No downloaded files need to be removed.`
          : `${this.fileCount} downloaded file${
              this.fileCount === 1 ? "" : "s"
            } from ${this.remotePath} will move to Obsidian Trash. Files covered by another mirrored folder from Cloud or your Supernote will remain.`,
    });
    const actions = this.contentEl.createDiv({
      cls: "supernote-sync-confirm-actions",
    });
    new ButtonComponent(actions)
      .setButtonText("Cancel")
      .onClick(() => this.finish(false));
    new ButtonComponent(actions)
      .setButtonText("Stop mirroring")
      .setWarning()
      .onClick(() => this.finish(true));
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.resolve(false);
    }
    this.contentEl.empty();
  }

  private finish(confirmed: boolean): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.resolve(confirmed);
    this.close();
  }
}

const confirmStopMirroring = (
  app: App,
  remotePath: string,
  fileCount: number,
): Promise<boolean> =>
  new Promise((resolve) => {
    new StopMirroringConfirmationModal(
      app,
      remotePath,
      fileCount,
      resolve,
    ).open();
  });

export class FolderPickerModal extends Modal {
  private readonly locations: Location[] = [
    { id: "0", path: "", label: "Supernote Cloud" },
  ];
  private readonly operationErrors = new Map<string, OperationError>();
  private breadcrumbsEl!: HTMLElement;
  private currentActionEl!: HTMLElement;
  private navigationEl!: HTMLElement;
  private closed = false;
  private listEl!: HTMLElement;
  private progressEl!: HTMLElement;
  private syncProgressView: SyncProgressView | null = null;
  private operationInProgress = false;
  private renderGeneration = 0;
  private source: "cloud" | "device" = "cloud";
  private deviceSession: DeviceBrowserSession | undefined;
  private deviceAddress = "";
  private deviceAbort: AbortController | undefined;
  private autoSyncStarted = false;

  constructor(
    app: App,
    private readonly cloud: Pick<SupernoteCloudClient, "listDirectory">,
    private readonly openFile: OpenCloudFile,
    private readonly mirrorFolder: MirrorCloudFolder,
    private readonly resolveState?: ResolveCloudBrowserState,
    private readonly options: FolderPickerModalOptions = {},
  ) {
    super(app);
    const initial = options.initialLocation;
    if (initial?.id && initial.path) {
      this.locations.push({
        id: initial.id,
        path: initial.path,
        label:
          initial.label ??
          initial.path.slice(initial.path.lastIndexOf("/") + 1),
      });
    }
  }

  onOpen(): void {
    this.closed = false;
    this.source = this.options.device
      ? (this.options.initialSource ?? "cloud")
      : "cloud";
    this.deviceSession = undefined;
    this.deviceAddress = "";
    this.autoSyncStarted = false;
    this.modalEl.addClass("supernote-sync-browser-modal");
    this.modalEl.toggleClass("is-mobile", Platform.isMobile);
    this.contentEl.empty();
    this.contentEl.addClass("supernote-sync-browser");
    this.setTitle(this.options.device ? "Supernote" : "Supernote Cloud");
    const header = this.contentEl.createDiv({
      cls: "supernote-sync-browser-header",
    });
    if (this.options.device) this.renderSourceSwitch();
    this.navigationEl = header.createDiv({
      cls: "supernote-sync-browser-navigation",
    });
    this.breadcrumbsEl = this.navigationEl.createDiv({
      cls: "supernote-sync-browser-breadcrumbs",
    });
    this.currentActionEl = this.navigationEl.createDiv({
      cls: "supernote-sync-browser-current-action",
    });
    this.progressEl = this.contentEl.createDiv({
      cls: "supernote-sync-browser-progress",
      attr: { "aria-live": "polite" },
    });
    this.progressEl.hidden = true;
    if (this.options.syncActivity) {
      const syncHost = this.contentEl.createDiv({
        cls: "supernote-sync-browser-activity",
      });
      this.syncProgressView = new SyncProgressView(
        syncHost,
        this.options.syncActivity.runs,
        this.options.syncActivity.openActivity,
        {
          source: this.source,
          actions: this.options.syncActivity.actions,
          bulkActions: this.options.syncActivity.bulkActions,
        },
      );
    }
    this.listEl = this.contentEl.createDiv({
      cls: "supernote-sync-browser-list",
      attr: { "aria-live": "polite" },
    });
    if (this.source === "device") this.selectSource("device", true);
    else void this.renderDirectory();
  }

  onClose(): void {
    this.closed = true;
    this.deviceAbort?.abort();
    this.deviceAbort = undefined;
    this.renderGeneration += 1;
    this.syncProgressView?.dispose();
    this.syncProgressView = null;
    this.contentEl.empty();
  }

  private async renderDirectory(
    direction: NavigationDirection = "replace",
  ): Promise<void> {
    const generation = ++this.renderGeneration;
    const priorListScroll =
      direction === "replace" ? this.listEl.scrollTop : null;
    const restoreListScroll = (): void => {
      if (
        priorListScroll === null ||
        this.closed ||
        generation !== this.renderGeneration
      )
        return;
      this.listEl.scrollTop = priorListScroll;
      window.requestAnimationFrame(() => {
        if (!this.closed && generation === this.renderGeneration)
          this.listEl.scrollTop = priorListScroll;
      });
    };
    const location = this.currentLocation;
    this.renderBreadcrumbs();
    this.renderCurrentAction(location);
    if (this.source === "cloud" && this.options.cloudAvailable === false) {
      this.listEl.empty();
      this.listEl.setAttr("aria-busy", "false");
      const empty = this.listEl.createDiv({
        cls: "supernote-sync-browser-load-error",
      });
      empty.createEl("p", {
        text: "Sign in to browse Supernote Cloud.",
        cls: "supernote-sync-muted",
      });
      restoreListScroll();
      return;
    }
    this.renderLoadingState(direction);
    try {
      const items =
        this.source === "device"
          ? await this.deviceSession!.listDirectory(location.id)
          : await this.cloud.listDirectory(location.id);
      if (generation !== this.renderGeneration) {
        return;
      }
      this.listEl.empty();
      this.listEl.setAttr("aria-busy", "false");
      const results = this.listEl.createDiv({
        cls: `supernote-sync-browser-results ${this.transitionClass(direction)}`,
      });
      const visibleItems = items
        .filter((item) => !this.options.foldersOnly || item.isFolder)
        .sort(
          (left, right) =>
            Number(right.isFolder) - Number(left.isFolder) ||
            left.fileName.localeCompare(right.fileName),
        );
      if (visibleItems.length === 0) {
        results.createEl("p", {
          text: this.options.foldersOnly
            ? "No folders are in this location."
            : "No folders or files are in this location.",
          cls: "supernote-sync-muted",
        });
        restoreListScroll();
        return;
      }
      for (const item of visibleItems) {
        this.renderItem(results, item, location);
      }
      restoreListScroll();
    } catch (error) {
      if (generation !== this.renderGeneration) {
        return;
      }
      this.listEl.empty();
      this.listEl.setAttr("aria-busy", "false");
      const failure = this.listEl.createDiv({
        cls: "supernote-sync-browser-load-error",
      });
      failure.createEl("p", {
        text: errorMessage(error, "Could not load this folder."),
        cls: "supernote-sync-error",
      });
      this.createTextButton(failure, "Retry", () => {
        void this.renderDirectory();
      });
      restoreListScroll();
    }
  }

  private renderSourceSwitch(): void {
    const switcher = createEl("div", { cls: "supernote-sync-browser-sources" });
    const cloud = this.createTextButton(
      switcher,
      "Cloud",
      () => this.selectSource("cloud"),
      this.source === "cloud" ? "mod-cta" : "",
    );
    cloud.setAttr("aria-pressed", String(this.source === "cloud"));
    cloud.disabled = this.operationInProgress;
    const device = this.createTextButton(
      switcher,
      "Wi-Fi",
      () => this.selectSource("device"),
      this.source === "device" ? "mod-cta" : "",
    );
    device.setAttr("aria-pressed", String(this.source === "device"));
    device.disabled = this.operationInProgress;
    const header = this.contentEl.querySelector(
      ".supernote-sync-browser-header",
    );
    if (header) header.insertBefore(switcher, header.firstChild);
    else this.contentEl.prepend(switcher);
  }

  private selectSource(source: "cloud" | "device", force = false): void {
    if (this.operationInProgress) return;
    if (!force && source === this.source) return;
    this.deviceAbort?.abort();
    this.deviceAbort = undefined;
    this.source = source;
    this.syncProgressView?.setSource(source);
    this.operationErrors.clear();
    this.locations[0] = {
      id: "0",
      path: "",
      label: source === "cloud" ? "Supernote Cloud" : "Supernote device",
    };
    this.progressEl.hidden = true;
    this.progressEl.empty();
    this.contentEl.querySelector(".supernote-sync-device-address")?.remove();
    this.locations.splice(1);
    this.contentEl.querySelector(".supernote-sync-browser-sources")?.remove();
    this.renderSourceSwitch();
    if (source === "cloud") {
      void this.renderDirectory();
      return;
    }
    if (this.deviceSession) {
      this.renderDeviceAddressControl();
      void this.renderDirectory();
    } else if (this.options.device?.canDiscover) void this.discoverDevice();
    else if (this.options.device?.savedAddress)
      void this.connectDevice(this.options.device.savedAddress);
    else this.renderManualForm();
  }

  private async discoverDevice(): Promise<void> {
    const device = this.options.device;
    if (!device) return;
    this.deviceAbort?.abort();
    const abort = new AbortController();
    this.deviceAbort = abort;
    const generation = ++this.renderGeneration;
    this.listEl.empty();
    this.listEl.setAttr("aria-busy", "true");
    this.renderDevicePrelude();
    const scan = this.progressEl.createEl("progress", {
      cls: "supernote-sync-device-scan-progress",
      attr: { max: "1", value: "0" },
    });
    this.progressEl.hidden = false;
    const scanText = this.progressEl.createSpan({
      text: "Searching for your Supernote…",
    });
    scan.setAttr("aria-label", "Searching for Supernote on Wi-Fi");
    try {
      const address = await device.discover(abort.signal, (p) => {
        if (
          !abort.signal.aborted &&
          !this.closed &&
          generation === this.renderGeneration &&
          this.source === "device"
        ) {
          scan.max = Math.max(1, p.total);
          scan.value = Math.min(p.checked, p.total);
          scanText.setText(
            `Searching for your Supernote… ${p.checked} of ${p.total}`,
          );
        }
      });
      if (
        this.closed ||
        generation !== this.renderGeneration ||
        this.source !== "device"
      )
        return;
      this.progressEl.hidden = true;
      this.progressEl.empty();
      this.listEl.setAttr("aria-busy", "false");
      if (address) await this.connectDevice(address);
      else this.renderDeviceEmpty("No Supernote was found on Wi-Fi.");
    } catch (error) {
      if (
        abort.signal.aborted ||
        this.closed ||
        generation !== this.renderGeneration
      )
        return;
      this.progressEl.hidden = true;
      this.progressEl.empty();
      this.renderDeviceEmpty(
        errorMessage(error, "Could not find your Supernote."),
      );
    }
  }

  private renderDeviceEmpty(message: string): void {
    this.clearDeviceNavigation();
    this.listEl.empty();
    this.listEl.setAttr("aria-busy", "false");
    const empty = this.listEl.createDiv({
      cls: "supernote-sync-browser-load-error",
    });
    empty.createEl("p", { text: message, cls: "supernote-sync-muted" });
    if (this.options.device?.canDiscover)
      this.createTextButton(
        empty,
        "Retry scan",
        () => void this.discoverDevice(),
      );
    this.createTextButton(empty, "Enter IP address", () =>
      this.renderManualForm(),
    );
  }

  private renderManualForm(): void {
    this.deviceAbort?.abort();
    this.deviceAbort = undefined;
    this.renderGeneration += 1;
    this.clearDeviceNavigation();
    this.contentEl.querySelector(".supernote-sync-device-address")?.remove();
    this.listEl.empty();
    this.listEl.setAttr("aria-busy", "false");
    this.progressEl.hidden = true;
    const form = this.listEl.createDiv({
      cls: "supernote-sync-browser-manual",
    });
    form.createEl("p", {
      text: "Open Browse & Access on your Supernote, then enter the displayed address. Keep both devices on the same Wi-Fi network.",
      cls: "supernote-sync-muted",
    });
    const input = form.createEl("input", {
      attr: {
        type: "text",
        placeholder: "192.168.1.25 or http://…",
        "aria-label": "Supernote IP address",
      },
    });
    input.value = this.deviceAddress || this.options.device?.savedAddress || "";
    const actions = form.createDiv({
      cls: "supernote-sync-browser-manual-actions",
    });
    if (this.options.device?.canDiscover) {
      this.createTextButton(
        actions,
        "Scan again",
        () => void this.discoverDevice(),
      );
    }
    const connect = new ButtonComponent(actions)
      .setButtonText("Connect")
      .setCta();
    connect.onClick(() => void this.connectDevice(input.value.trim()));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void this.connectDevice(input.value.trim());
    });
    input.focus();
  }

  private async connectDevice(address: string): Promise<void> {
    if (!this.options.device || !address || this.operationInProgress) return;
    this.deviceAbort?.abort();
    this.clearDeviceNavigation();
    this.deviceSession = undefined;
    const abort = new AbortController();
    this.deviceAbort = abort;
    const generation = ++this.renderGeneration;
    this.deviceAddress = address;
    this.listEl.empty();
    this.listEl.setAttr("aria-busy", "true");
    this.progressEl.hidden = false;
    this.progressEl.setText("Connecting to Supernote…");
    try {
      const session = await this.options.device.connect(address, abort.signal);
      if (
        this.closed ||
        generation !== this.renderGeneration ||
        this.source !== "device"
      )
        return;
      this.deviceSession = session;
      this.progressEl.hidden = true;
      this.progressEl.empty();
      this.renderDeviceAddressControl();
      if (this.options.device.syncDeviceOnConnect && !this.autoSyncStarted) {
        this.autoSyncStarted = true;
        void this.syncSavedDeviceFolders();
        return;
      }
      void this.renderDirectory();
    } catch (error) {
      if (
        abort.signal.aborted ||
        this.closed ||
        generation !== this.renderGeneration
      )
        return;
      this.progressEl.hidden = true;
      this.progressEl.empty();
      this.listEl.setAttr("aria-busy", "false");
      this.deviceSession = undefined;
      this.listEl.empty();
      const box = this.listEl.createDiv({
        cls: "supernote-sync-browser-load-error",
      });
      box.createEl("p", {
        text: errorMessage(error, "Could not connect to Supernote."),
        cls: "supernote-sync-error",
      });
      this.createTextButton(box, "Change address", () =>
        this.renderManualForm(),
      );
      if (this.options.device.canDiscover)
        this.createTextButton(
          box,
          "Retry scan",
          () => void this.discoverDevice(),
        );
    }
  }

  private renderDevicePrelude(): void {
    this.clearDeviceNavigation();
    this.createTextButton(this.listEl, "Enter IP address", () =>
      this.renderManualForm(),
    );
  }

  private clearDeviceNavigation(): void {
    this.locations.splice(1);
    this.breadcrumbsEl?.empty();
    this.currentActionEl?.empty();
    if (this.navigationEl) this.navigationEl.hidden = true;
    if (this.locations[0]) this.locations[0].label = "Supernote device";
  }

  private renderDeviceAddressControl(): void {
    this.contentEl.querySelector(".supernote-sync-device-address")?.remove();
    const control = this.contentEl.createDiv({
      cls: "supernote-sync-device-address",
    });
    control.createSpan({
      text: `Connected to ${this.deviceAddress}`,
      cls: "supernote-sync-muted",
    });
    this.createTextButton(control, "Change address", () =>
      this.renderManualForm(),
    );
    if (this.deviceSession) {
      const sync = this.createTextButton(control, "Sync saved folders", () => {
        void this.syncSavedDeviceFolders();
      });
      sync.disabled =
        this.operationInProgress || !this.deviceSession.hasSavedMirrors();
      const error = this.operationErrors.get(SAVED_DEVICE_MIRRORS);
      if (error) this.addStatus(control, error.message, true);
    }
  }

  private renderBreadcrumbs(): void {
    this.breadcrumbsEl.empty();
    this.navigationEl.hidden = this.locations.length === 1;
    if (this.locations.length === 1) {
      return;
    }
    if (Platform.isMobile) {
      const parent = this.locations.at(-2)!;
      this.createIconButton(
        this.breadcrumbsEl,
        "chevron-left",
        `Back to ${parent.label}`,
        () => {
          this.locations.pop();
          void this.renderDirectory("back");
        },
      );
      this.breadcrumbsEl.createSpan({
        text: this.currentLocation.label,
        cls: "supernote-sync-browser-mobile-location",
        attr: { "aria-current": "location" },
      });
      return;
    }
    const rootButton = this.createIconButton(
      this.breadcrumbsEl,
      this.source === "device" ? "wifi" : "cloud",
      this.locations[0]!.label,
      () => {
        this.locations.splice(1);
        void this.renderDirectory("back");
      },
    );
    rootButton.addClass("supernote-sync-browser-breadcrumb-root");
    for (const [nestedIndex, location] of this.locations.slice(1).entries()) {
      const index = nestedIndex + 1;
      this.breadcrumbsEl.createSpan({
        text: "›",
        cls: "supernote-sync-browser-breadcrumb-separator",
      });
      if (index === this.locations.length - 1) {
        this.breadcrumbsEl.createSpan({
          text: location.label,
          cls: "supernote-sync-browser-breadcrumb is-current",
          attr: { "aria-current": "location" },
        });
      } else {
        this.createTextButton(
          this.breadcrumbsEl,
          location.label,
          () => {
            this.locations.splice(index + 1);
            void this.renderDirectory("back");
          },
          "supernote-sync-browser-breadcrumb",
        );
      }
    }
  }

  private renderCurrentAction(location: Location): void {
    this.currentActionEl.empty();
    if (this.locations.length === 1) {
      return;
    }
    if (this.source === "device") {
      this.renderDeviceFolderAction(this.currentActionEl, location);
      return;
    }
    if (this.options.folderActionLabel) {
      this.createTextButton(
        this.currentActionEl,
        this.options.folderActionLabel,
        () => {
          void this.runOperation(
            location.path,
            "mirror",
            `Selecting ${location.label}…`,
            async () => {
              const selected = await this.mirrorFolder(
                location.id,
                location.path,
              );
              if (selected) {
                this.close();
              }
              return selected;
            },
          );
        },
      ).disabled = this.operationInProgress;
      return;
    }
    const state = this.stateForFolder(location);
    const operationError = this.operationErrors.get(location.path);
    if (operationError) {
      this.renderErrorState(this.currentActionEl, location, operationError);
      return;
    }
    if (Platform.isMobile) {
      this.renderMobileCurrentFolderMenu(location, state);
      return;
    }
    this.renderFolderStateControls(this.currentActionEl, location, state, true);
  }

  private renderMobileCurrentFolderMenu(
    location: Location,
    state: CloudBrowserItemState,
  ): void {
    const canMirror =
      state.status !== "mirrored" &&
      state.status !== "included" &&
      state.status !== "writable-sync";
    const canStopMirroring =
      state.status === "mirrored" &&
      this.options.previewStopMirroringFolder &&
      this.options.stopMirroringFolder;
    if (!canMirror && !canStopMirroring) {
      return;
    }
    const button = this.currentActionEl.createEl("button", {
      cls: "clickable-icon supernote-sync-browser-more",
      attr: {
        type: "button",
        "aria-label": `Actions for ${location.label}`,
        title: `Actions for ${location.label}`,
      },
    });
    setIcon(button, "more-horizontal");
    button.disabled = this.operationInProgress;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = new Menu();
      if (canMirror) {
        menu.addItem((item) =>
          item
            .setTitle("Mirror this folder")
            .setIcon("cloud-download")
            .onClick(() => {
              void this.runOperation(
                location.path,
                "mirror",
                `Mirroring ${location.label}…`,
                () => this.mirrorFolder(location.id, location.path),
              );
            }),
        );
      }
      if (canStopMirroring) {
        menu.addItem((item) =>
          item
            .setTitle("Stop mirroring…")
            .setIcon("trash-2")
            .onClick(() => {
              void this.confirmAndStopMirroring(location);
            }),
        );
      }
      menu.showAtMouseEvent(event);
    });
  }

  private renderLoadingState(direction: NavigationDirection): void {
    this.listEl.empty();
    this.listEl.setAttr("aria-busy", "true");
    const skeletons = this.listEl.createDiv({
      cls: `supernote-sync-browser-skeletons ${this.transitionClass(direction)}`,
      attr: { "aria-label": "Loading folder" },
    });
    for (let index = 0; index < 5; index += 1) {
      const row = skeletons.createDiv({
        cls: "supernote-sync-browser-skeleton-row",
      });
      row.createSpan({ cls: "supernote-sync-browser-skeleton-icon" });
      const text = row.createDiv({
        cls: "supernote-sync-browser-skeleton-text",
      });
      text.createSpan({ cls: "supernote-sync-browser-skeleton-name" });
      text.createSpan({ cls: "supernote-sync-browser-skeleton-subtitle" });
    }
  }

  private transitionClass(direction: NavigationDirection): string {
    return direction === "forward"
      ? "is-entering-forward"
      : direction === "back"
        ? "is-entering-back"
        : "is-entering";
  }

  private renderItem(
    container: HTMLElement,
    item: CloudItem,
    location: Location,
  ): void {
    const remotePath = `${location.path}/${item.fileName}`;
    const isDevice = this.source === "device";
    const state = (!isDevice
      ? this.resolveState?.(item, remotePath)
      : undefined) ?? {
      status: "not-synced" as const,
    };
    const row = container.createDiv({
      cls: "supernote-sync-file-row",
    });
    const primary = row.createDiv({
      cls: "supernote-sync-file-primary",
      ...(!Platform.isMobile ? { attr: { role: "button" } } : {}),
    });
    if (!Platform.isMobile) {
      primary.tabIndex = 0;
    }
    const icon = primary.createSpan({ cls: "supernote-sync-file-icon" });
    setIcon(
      icon,
      item.isFolder
        ? "folder"
        : item.fileName.toLocaleLowerCase().endsWith(".note")
          ? "notebook-tabs"
          : "file",
    );
    const description = primary.createDiv({
      cls: "supernote-sync-file-description",
    });
    description.createSpan({
      text: item.fileName,
      cls: "supernote-sync-file-name",
    });
    const subtitle = description.createSpan({
      text: isDevice
        ? item.isFolder
          ? this.deviceSession?.folderStatus(remotePath) === "mirrored"
            ? "Mirrored"
            : this.deviceSession?.folderStatus(remotePath) === "included"
              ? "Included"
              : "Device folder"
          : "On device"
        : this.itemStatusLabel(item, state),
      cls: "supernote-sync-file-subtitle",
    });
    const controls = row.createDiv({ cls: "supernote-sync-file-controls" });
    const operationError = this.operationErrors.get(remotePath);

    if (item.isFolder) {
      const folder = { id: item.id, path: remotePath, label: item.fileName };
      const openFolder = (): void => {
        if (isDevice && this.operationInProgress) return;
        this.locations.push(folder);
        void this.renderDirectory("forward");
      };
      this.makeKeyboardClickable(Platform.isMobile ? row : primary, openFolder);
      if (Platform.isMobile) {
        this.addTrailingIcon(controls, "chevron-right");
      } else if (isDevice) {
        this.renderDeviceFolderAction(controls, folder);
      } else if (!this.options.foldersOnly) {
        if (operationError) {
          this.renderErrorState(controls, folder, operationError);
        } else {
          this.renderFolderStateControls(controls, folder, state, false);
        }
      }
      return;
    }

    const file = item as CloudFile;
    const openStatus = operationError?.retryStatus ?? state.status;
    const open = (): void => {
      if (this.operationInProgress) {
        return;
      }
      this.showRowProgress(row, openStatus);
      if (isDevice) {
        const session = this.deviceSession;
        if (!session) return;
        void this.runOperation(
          remotePath,
          "download",
          `Downloading ${file.fileName}…`,
          async () => {
            await session.openFile(file, remotePath);
            this.close();
            return true;
          },
        );
      } else {
        void this.openCloudFile(file, remotePath, openStatus);
      }
    };
    if (operationError) {
      if (Platform.isMobile) {
        subtitle.setText(operationError.message);
        subtitle.addClass("is-error");
        row.setAttr(
          "aria-label",
          `${item.fileName}. ${operationError.message}. Retry.`,
        );
        this.makeKeyboardClickable(row, open);
        this.addTrailingIcon(controls, "refresh-cw");
        return;
      }
      this.makeKeyboardClickable(primary, open);
      this.renderFileError(controls, operationError, open);
      return;
    }
    this.makeKeyboardClickable(Platform.isMobile ? row : primary, open);
    if (Platform.isMobile) {
      const presentation = isDevice
        ? {
            statusLabel: "On device",
            actionLabel: "Download and open",
            trailingIcon: "download" as const,
          }
        : cloudBrowserFilePresentation(state.status);
      row.setAttr(
        "aria-label",
        `${item.fileName}. ${presentation.statusLabel}. ${presentation.actionLabel}.`,
      );
      this.addTrailingIcon(controls, presentation.trailingIcon);
      return;
    }
    this.createTextButton(
      controls,
      isDevice
        ? "Download"
        : cloudBrowserFilePresentation(state.status).actionLabel.replace(
            "Download and open",
            "Download",
          ),
      open,
      "supernote-sync-file-action",
    ).disabled = this.operationInProgress;
  }

  private renderDeviceFolderAction(
    container: HTMLElement,
    folder: Location,
  ): void {
    const session = this.deviceSession;
    if (!session) return;
    const status = session.folderStatus(folder.path);
    const mirror = (): void => {
      void this.runOperation(
        folder.path,
        "mirror",
        `Mirroring ${folder.label}…`,
        () => session.mirrorFolder(folder.id, folder.path),
      );
    };
    const operationError = this.operationErrors.get(folder.path);
    if (operationError) {
      const retry =
        operationError.kind === "stop"
          ? () => void this.confirmAndStopMirroring(folder)
          : mirror;
      this.renderFileError(container, operationError, retry);
      return;
    }
    if (status !== "not-synced") {
      if (this.locations.at(-1)?.path === folder.path) {
        this.addStatus(
          container,
          status === "mirrored" ? "Mirrored" : "Included",
          false,
        );
      }
      if (status === "mirrored") this.addStopMirroringMenu(container, folder);
      return;
    }
    this.createTextButton(container, "Mirror", mirror).disabled =
      this.operationInProgress;
  }

  private itemStatusLabel(
    item: CloudItem,
    state: CloudBrowserItemState,
  ): string {
    if (!item.isFolder) {
      return cloudBrowserFilePresentation(state.status).statusLabel;
    }
    if (state.status === "not-synced") {
      return "Cloud folder";
    }
    return this.statusLabel(state);
  }

  private addTrailingIcon(
    container: HTMLElement,
    icon: Parameters<typeof setIcon>[1],
  ): void {
    const trailing = container.createSpan({
      cls: "supernote-sync-file-trailing-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(trailing, icon);
  }

  private showRowProgress(
    row: HTMLElement,
    status: CloudBrowserSyncStatus,
  ): void {
    row.addClass("is-working");
    row.setAttr("aria-busy", "true");
    const progressLabel =
      status === "downloaded" ||
      status === "mirrored" ||
      status === "writable-sync"
        ? "Opening…"
        : "Downloading…";
    row
      .querySelector<HTMLElement>(".supernote-sync-file-subtitle")
      ?.setText(progressLabel);
    const trailing = row.querySelector<HTMLElement>(
      ".supernote-sync-file-trailing-icon",
    );
    if (trailing) {
      trailing.empty();
      trailing.addClass("is-spinning");
      setIcon(trailing, "loader-circle");
    }
    const action = row.querySelector<HTMLButtonElement>(
      ".supernote-sync-file-action",
    );
    if (action) {
      action.disabled = true;
      action.empty();
      const spinner = action.createSpan({
        cls: "supernote-sync-file-action-spinner is-spinning",
      });
      setIcon(spinner, "loader-circle");
      action.createSpan({
        text: progressLabel,
      });
    }
  }

  private renderFolderStateControls(
    container: HTMLElement,
    location: Location,
    state: CloudBrowserItemState,
    currentFolder: boolean,
  ): void {
    if (state.status === "mirrored") {
      if (currentFolder) {
        this.addStatus(container, "Mirrored", false, state.status);
      }
      this.addStopMirroringMenu(container, location);
      return;
    }
    if (state.status === "included") {
      if (currentFolder) {
        this.addStatus(container, this.statusLabel(state), false, state.status);
      }
      return;
    }
    if (state.status === "writable-sync") {
      if (currentFolder) {
        this.addStatus(
          container,
          STATUS_LABELS[state.status],
          false,
          state.status,
        );
      }
      return;
    }
    const mirror = (): void => {
      void this.runOperation(
        location.path,
        "mirror",
        `Mirroring ${location.label}…`,
        () => this.mirrorFolder(location.id, location.path),
      );
    };
    if (currentFolder) {
      this.createIconButton(
        container,
        "cloud-download",
        "Mirror this folder",
        mirror,
      ).disabled = this.operationInProgress;
    } else {
      this.createTextButton(container, "Mirror", mirror).disabled =
        this.operationInProgress;
    }
  }

  private addStopMirroringMenu(
    container: HTMLElement,
    location: Location,
  ): void {
    if (
      !this.options.previewStopMirroringFolder ||
      !this.options.stopMirroringFolder
    ) {
      return;
    }
    const button = container.createEl("button", {
      cls: "clickable-icon supernote-sync-browser-more",
      attr: {
        type: "button",
        "aria-label": `Manage ${location.label}`,
        title: `Manage ${location.label}`,
      },
    });
    setIcon(button, "more-horizontal");
    button.disabled = this.operationInProgress;
    button.addEventListener("click", (event) => {
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("Stop mirroring…")
          .setIcon("trash-2")
          .onClick(() => {
            void this.confirmAndStopMirroring(location);
          }),
      );
      menu.showAtMouseEvent(event);
    });
  }

  private async syncSavedDeviceFolders(): Promise<void> {
    const session = this.deviceSession;
    if (!session || this.operationInProgress || !session.hasSavedMirrors())
      return;
    await this.runOperation(
      SAVED_DEVICE_MIRRORS,
      "mirror",
      "Syncing saved device folders…",
      () => session.syncMirrors(),
    );
    if (!this.closed) this.renderDeviceAddressControl();
  }

  private async confirmAndStopMirroring(location: Location): Promise<void> {
    const preview = this.options.previewStopMirroringFolder;
    const stop = this.options.stopMirroringFolder;
    if (!preview || !stop || this.operationInProgress) {
      return;
    }
    this.operationInProgress = true;
    this.progressEl.hidden = false;
    this.progressEl.setText(`Checking ${location.label}…`);
    this.setMutationButtonsDisabled(true);
    try {
      const snapshot = await preview(
        this.source === "device" ? null : location.id,
        location.path,
      );
      if (this.closed) {
        return;
      }
      this.progressEl.hidden = true;
      const confirmed = await confirmStopMirroring(
        this.app,
        location.path,
        snapshot.remoteIds.length,
      );
      if (!confirmed) {
        return;
      }
      this.progressEl.hidden = false;
      this.progressEl.setText(`Stopping mirroring for ${location.label}…`);
      await stop(
        this.source === "device" ? null : location.id,
        location.path,
        snapshot,
      );
      this.operationErrors.delete(location.path);
      this.options.onChanged?.();
    } catch (error) {
      this.operationErrors.set(location.path, {
        kind: "stop",
        message: errorMessage(error, "Could not stop mirroring."),
      });
    } finally {
      this.operationInProgress = false;
      this.progressEl.hidden = true;
      if (!this.closed) {
        this.setMutationButtonsDisabled(false);
        if (this.source === "device" && this.deviceSession) {
          this.renderDeviceAddressControl();
        }
        await this.renderDirectory();
      }
    }
  }

  private async openCloudFile(
    file: CloudFile,
    remotePath: string,
    status: CloudBrowserSyncStatus,
  ): Promise<void> {
    const useLocalCopy =
      status === "downloaded" ||
      status === "mirrored" ||
      status === "writable-sync";
    const action =
      useLocalCopy && this.options.openDownloadedFile
        ? this.options.openDownloadedFile
        : this.openFile;
    await this.runOperation(
      remotePath,
      "download",
      `${useLocalCopy ? "Opening" : "Downloading"} ${file.fileName}…`,
      async () => {
        await action(file, remotePath);
        this.close();
        return true;
      },
      status,
    );
  }

  private renderFileError(
    container: HTMLElement,
    error: OperationError,
    retry: () => void,
  ): void {
    this.addStatus(container, error.message, true);
    this.createTextButton(container, "Retry", retry).disabled =
      this.operationInProgress;
  }

  private renderErrorState(
    container: HTMLElement,
    location: Location,
    error: OperationError,
  ): void {
    this.addStatus(container, error.message, true);
    this.createTextButton(container, "Retry", () => {
      if (error.kind === "stop") {
        void this.confirmAndStopMirroring(location);
        return;
      }
      void this.runOperation(
        location.path,
        "mirror",
        `Mirroring ${location.label}…`,
        () => this.mirrorFolder(location.id, location.path),
      );
    }).disabled = this.operationInProgress;
  }

  private async runOperation(
    path: string,
    kind: RetryKind,
    progress: string,
    action: () => Promise<boolean>,
    retryStatus?: CloudBrowserSyncStatus,
  ): Promise<void> {
    if (this.operationInProgress) {
      return;
    }
    this.operationInProgress = true;
    this.progressEl.hidden = false;
    this.progressEl.setText(progress);
    this.setMutationButtonsDisabled(true);
    try {
      if (!(await action())) {
        throw new Error(
          kind === "mirror"
            ? "Couldn’t mirror · Retry"
            : "Couldn’t complete this action · Retry",
        );
      }
      this.operationErrors.delete(path);
      this.options.onChanged?.();
    } catch (error) {
      this.operationErrors.set(path, {
        kind,
        message: errorMessage(
          error,
          kind === "download"
            ? "Couldn’t download · Retry"
            : kind === "stop"
              ? "Couldn’t stop mirroring · Retry"
              : "Couldn’t mirror · Retry",
        ),
        ...(retryStatus ? { retryStatus } : {}),
      });
    } finally {
      this.operationInProgress = false;
      this.progressEl.hidden = true;
      if (!this.closed) {
        this.setMutationButtonsDisabled(false);
        await this.renderDirectory();
      }
    }
  }

  private setMutationButtonsDisabled(disabled: boolean): void {
    for (const button of this.contentEl.querySelectorAll<HTMLButtonElement>(
      ".supernote-sync-file-controls button, .supernote-sync-browser-current-action button",
    )) {
      button.disabled = disabled;
    }
    for (const button of this.contentEl.querySelectorAll<HTMLButtonElement>(
      ".supernote-sync-browser-sources button, .supernote-sync-device-address button",
    ))
      button.disabled = disabled;
  }

  private statusLabel(state: CloudBrowserItemState): string {
    return state.status === "included" && state.includedVia
      ? `Included via “${state.includedVia}”`
      : STATUS_LABELS[state.status];
  }

  private stateForFolder(location: Location): CloudBrowserItemState {
    return (
      this.resolveState?.(
        { id: location.id, isFolder: true, md5: "" },
        location.path,
      ) ?? { status: "not-synced" }
    );
  }

  private addStatus(
    container: HTMLElement,
    text: string,
    error = false,
    status?: CloudBrowserSyncStatus,
  ): void {
    container.createSpan({
      text,
      cls: `supernote-sync-status${error ? " is-error" : ""}${
        status ? ` is-${status}` : ""
      }`,
    });
  }

  private createTextButton(
    container: HTMLElement,
    text: string,
    onClick: () => void,
    cls = "",
  ): HTMLButtonElement {
    const button = container.createEl("button", {
      text,
      cls,
      attr: { type: "button" },
    });
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  private createIconButton(
    container: HTMLElement,
    icon: Parameters<typeof setIcon>[1],
    label: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const button = container.createEl("button", {
      cls: "clickable-icon",
      attr: {
        type: "button",
        "aria-label": label,
        title: label,
      },
    });
    setIcon(button, icon);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  private makeKeyboardClickable(
    element: HTMLElement,
    onActivate: () => void,
  ): void {
    element.tabIndex = 0;
    if (!element.hasAttribute("role")) {
      element.setAttr("role", "button");
    }
    element.addEventListener("click", onActivate);
    element.addEventListener("keydown", (event) => {
      if (
        event.target === element &&
        (event.key === "Enter" || event.key === " ")
      ) {
        event.preventDefault();
        onActivate();
      }
    });
  }

  private get currentLocation(): Location {
    return this.locations.at(-1)!;
  }
}
