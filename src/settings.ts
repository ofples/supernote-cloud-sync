import { App, Platform, PluginSettingTab, Setting } from "obsidian";

import type SupernoteSyncPlugin from "./main";
import { setupReadiness } from "./onboarding/setup";
import { sortAutomationList } from "./settings-ux/automation-draft";
import type { WatchHookDefinition } from "./sync/watch-hooks";
import { automationEditorView } from "./ui/automation-editor";
import {
  SettingsFlowModal,
  type SettingsFlowView,
} from "./ui/settings-flow-modal";
import { setupFlowView } from "./ui/setup-flow";
import { transcriptionEditorView } from "./ui/transcription-editor";
import { SyncProgressView } from "./run/sync-progress-view";

const actionLabel = (action: WatchHookDefinition["action"]): string =>
  action === "claude"
    ? "Claude Code"
    : action === "codex"
      ? "Codex CLI"
      : "Custom command";

const syncOutcomeLabel = (
  outcome: SupernoteSyncPlugin["lastSyncOutcome"],
): string =>
  outcome === "succeeded"
    ? "Succeeded"
    : outcome === "failed"
      ? "Failed"
      : "Never run";

export class SupernoteSyncSettingTab extends PluginSettingTab {
  private syncProgressView: SyncProgressView | null = null;
  private displayRefreshGeneration = 0;
  constructor(
    app: App,
    private readonly syncPlugin: SupernoteSyncPlugin,
  ) {
    super(app, syncPlugin);
  }

  private open(view: SettingsFlowView): void {
    new SettingsFlowModal(this.app, view, () => this.display()).open();
  }

  private renderSetup(container: HTMLElement): void {
    new Setting(container).setName("Setup").setHeading();
    const readiness = setupReadiness(this.syncPlugin.setupPrerequisites());
    new Setting(container)
      .setName(readiness.ready ? "Ready" : `${readiness.missingCount} missing`)
      .setDesc(
        readiness.firstBlocker?.detail ??
          "Account, Mirror, Paired folder, and Transcription can be inspected or changed.",
      )
      .addButton((button) =>
        button
          .setButtonText("Open setup")
          .setCta()
          .onClick(() => this.open(setupFlowView(this.syncPlugin))),
      );
  }

  private renderSync(container: HTMLElement): void {
    new Setting(container).setName("Sync").setHeading();
    new Setting(container)
      .setName("Last Cloud sync")
      .setDesc(
        this.syncPlugin.lastSyncAt
          ? `${syncOutcomeLabel(this.syncPlugin.lastSyncOutcome)} — ${new Date(
              this.syncPlugin.lastSyncAt,
            ).toLocaleString()}`
          : syncOutcomeLabel(this.syncPlugin.lastSyncOutcome),
      );
    new Setting(container)
      .setName("Automatic Cloud sync")
      .setDesc("Minutes between syncs. Use 0 to turn it off.")
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "0";
        text
          .setValue(String(this.syncPlugin.autoSyncMinutes))
          .onChange(async (value) => {
            const interval = Number(value);
            if (Number.isFinite(interval) && interval >= 0) {
              await this.syncPlugin.updateInstanceExecutionSettings({
                autoSyncMinutes: interval,
              });
            }
          });
      });
    new Setting(container)
      .setName("Run Automations on this device")
      .setDesc("Not synced — applies after automatic and manual sync here.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.syncPlugin.runAutomationsOnThisDevice)
          .onChange((value) =>
            this.syncPlugin.updateInstanceExecutionSettings({
              runAutomationsOnThisDevice: value,
            }),
          ),
      );

    new Setting(container)
      .setName("Mirrored folders")
      .setDesc(this.syncPlugin.mirroredFoldersDescription)
      .addButton((button) => {
        button
          .setButtonText("Browse files")
          .onClick(() =>
            this.syncPlugin.openCloudBrowser(() => this.display()),
          );
      });
    const syncReason = this.syncPlugin.syncBlockingReason;
    const wifiReason = this.syncPlugin.wifiMirrorBlockingReason;
    new Setting(container)
      .setName("Mirror")
      .setDesc(
        "Cloud sync downloads Mirror changes and synchronizes the optional Paired folder. Wi-Fi sync downloads .note files from the shared Mirror list.",
      )
      .addButton((button) => {
        button
          .setCta()
          .setButtonText("Sync from Cloud")
          .setDisabled(Boolean(syncReason))
          .onClick(async () => {
            button.setDisabled(true).setButtonText("Syncing…");
            await this.syncPlugin.syncMirroredNotebooks();
            this.displayPreservingScroll();
          });
        if (syncReason) button.setTooltip(syncReason);
      })
      .addButton((button) => {
        button
          .setButtonText("Sync from Wi-Fi")
          .setDisabled(Boolean(wifiReason))
          .onClick(() => this.syncPlugin.openWifiMirror(() => this.display()));
        if (wifiReason) button.setTooltip(wifiReason);
      });
    const progressHost = container.createDiv({
      cls: "supernote-settings-sync-progress-host",
    });
    this.syncProgressView = new SyncProgressView(
      progressHost,
      this.syncPlugin.syncActivity.runs,
      this.syncPlugin.syncActivity.openActivity,
      {
        actions: this.syncPlugin.syncActivity.actions,
        bulkActions: this.syncPlugin.syncActivity.bulkActions,
      },
    );
    new Setting(container)
      .setName("Reuse existing Cloud copies on Wi-Fi")
      .setDesc(
        "Reuse a locally checksum-verified Cloud copy when the tablet reports the same size and an earlier date, including after its address changes. This assumes the same time zone; different versions can have the same size.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.syncPlugin.reuseCloudCopiesOnWifi)
          .onChange((value) =>
            this.syncPlugin.updateInstanceExecutionSettings({
              reuseCloudCopiesOnWifi: value,
            }),
          ),
      );
  }

  private displayPreservingScroll(): void {
    const generation = ++this.displayRefreshGeneration;
    const progressScrollTop = this.containerEl.querySelector<HTMLElement>(
      ".supernote-sync-progress-files",
    )?.scrollTop;
    const positions: Array<{ element: HTMLElement; top: number }> = [];
    for (
      let element: HTMLElement | null = this.containerEl;
      element;
      element = element.parentElement
    ) {
      if (element.scrollHeight > element.clientHeight)
        positions.push({ element, top: element.scrollTop });
    }
    const restore = (): void => {
      if (
        generation !== this.displayRefreshGeneration ||
        !this.containerEl.isConnected
      )
        return;
      for (const { element, top } of positions) {
        if (element.isConnected) element.scrollTop = top;
      }
      const newProgressList = this.containerEl.querySelector<HTMLElement>(
        ".supernote-sync-progress-files",
      );
      if (newProgressList && progressScrollTop !== undefined)
        newProgressList.scrollTop = progressScrollTop;
    };
    this.display();
    restore();
    window.requestAnimationFrame(restore);
  }

  private renderAutomations(container: HTMLElement): void {
    new Setting(container).setName("Automations").setHeading();
    const mirroredNotes = this.syncPlugin.getMirroredNotePaths();
    const automations = sortAutomationList(
      this.syncPlugin.settings.watchHooks,
      (automation) =>
        this.syncPlugin.getAutomationBlockingReason(automation, mirroredNotes),
    );
    if (automations.length === 0) {
      new Setting(container)
        .setName("No Automations")
        .setDesc("Create an Automation to deliver changed notebook pages.");
    }
    for (const item of automations) {
      const { automation, blockingReason } = item;
      new Setting(container)
        .setName(automation.name || "Untitled Automation")
        .setDesc(
          [
            automation.sourceNote || "No source notebook",
            actionLabel(automation.action),
            blockingReason ?? "Ready",
          ].join(" · "),
        )
        .addButton((button) => {
          button
            .setButtonText("Run now")
            .setDisabled(Boolean(blockingReason))
            .onClick(async () => {
              button.setDisabled(true).setButtonText("Running…");
              await this.syncPlugin.runWatchHookManually(automation.id);
              this.display();
            });
          if (blockingReason) {
            button.setTooltip(blockingReason);
          }
        })
        .addButton((button) =>
          button
            .setButtonText("Edit")
            .onClick(() =>
              this.open(automationEditorView(this.syncPlugin, automation)),
            ),
        );
    }
    new Setting(container).addButton((button) =>
      button
        .setButtonText("Add Automation")
        .onClick(() => this.open(automationEditorView(this.syncPlugin))),
    );
  }

  private renderTranscription(container: HTMLElement): void {
    new Setting(container).setName("Transcription").setHeading();
    const row = this.syncPlugin
      .setupPrerequisites()
      .find((prerequisite) => prerequisite.id === "transcription");
    const configuredEngine = this.syncPlugin.settings.transcriptionEngine;
    const engine = Platform.isDesktopApp ? configuredEngine : "api";
    const model =
      engine === "api"
        ? this.syncPlugin.settings.transcriptionApiModel
        : engine === "claude"
          ? this.syncPlugin.settings.transcriptionClaudeModel
          : engine === "codex"
            ? this.syncPlugin.settings.transcriptionCodexModel
            : "";
    const label =
      engine === "api"
        ? "OpenAI-compatible API"
        : engine === "claude"
          ? "Claude Code"
          : engine === "codex"
            ? "Codex CLI"
            : "Custom command";
    new Setting(container)
      .setName(label)
      .setDesc(
        [
          model ? `Model: ${model}` : null,
          row?.detail ?? "Configure Transcription.",
        ]
          .filter(Boolean)
          .join(" · "),
      )
      .addButton((button) =>
        button
          .setButtonText("Configure")
          .onClick(() => this.open(transcriptionEditorView(this.syncPlugin))),
      );
  }

  display(): void {
    const { containerEl } = this;
    this.syncProgressView?.dispose();
    this.syncProgressView = null;
    containerEl.empty();
    this.renderSetup(containerEl);
    this.renderSync(containerEl);
    this.renderAutomations(containerEl);
    this.renderTranscription(containerEl);
  }

  hide(): void {
    this.syncProgressView?.dispose();
    this.syncProgressView = null;
    super.hide();
  }
}
