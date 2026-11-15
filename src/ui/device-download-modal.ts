import { Modal, Setting, type App, type ButtonComponent } from "obsidian";

import type SupernoteSyncPlugin from "../main";

export class DeviceDownloadModal extends Modal {
  private addressInput!: HTMLInputElement;
  private foldersInput!: HTMLTextAreaElement;
  private statusEl!: HTMLElement;
  private busy = false;

  constructor(
    app: App,
    private readonly plugin: SupernoteSyncPlugin,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Download from Supernote");
    this.modalEl.addClass("supernote-device-download-modal");

    this.contentEl.createEl("p", {
      text: "Connect directly to your Supernote to download .note notebooks. Cloud sign-in is not used.",
    });
    const instructions = this.contentEl.createEl("div", {
      cls: "setting-item-description",
    });
    instructions.createEl("strong", { text: "Same Wi-Fi required" });
    instructions.createEl("p", {
      text: "Connect this computer and your Supernote to the same Wi-Fi network. On the device, open Browse & Access and enter the shown URL below (for example, http://192.168.1.20:8089). Keep Browse & Access open while downloading.",
    });

    new Setting(this.contentEl)
      .setName("Browse & Access URL")
      .setDesc("Enter the complete URL shown on your Supernote.")
      .addText((text) => {
        text
          .setPlaceholder("http://192.168.1.20:8089")
          .setValue(this.plugin.deviceAddress)
          .onChange(() => this.refreshButtons());
        this.addressInput = text.inputEl;
        this.addressInput.type = "url";
        this.addressInput.setAttribute("autocomplete", "url");
      });

    new Setting(this.contentEl)
      .setName("Device folders")
      .setDesc(
        `Enter one folder per line, or leave blank. ${this.plugin.defaultDeviceFoldersDescription}`,
      )
      .addTextArea((text) => {
        text
          .setPlaceholder("/Note/Daily\n/Note/Reflections")
          .setValue(this.plugin.deviceFolders)
          .onChange(() => this.refreshButtons());
        this.foldersInput = text.inputEl;
        this.foldersInput.rows = 3;
      });

    this.statusEl = this.contentEl.createDiv({
      cls: "supernote-device-download-status",
      attr: { "aria-live": "polite" },
    });
    this.statusEl.style.whiteSpace = "pre-line";

    const actions = new Setting(this.contentEl);
    actions.addButton((button) => {
      button.setButtonText("Test connection").onClick(() => this.run("test"));
      this.testButton = button;
    });
    actions.addButton((button) => {
      button.setButtonText("Cancel").onClick(() => this.close());
      this.cancelButton = button;
    });
    actions.addButton((button) => {
      button
        .setCta()
        .setButtonText("Download")
        .onClick(() => this.run("download"));
      this.downloadButton = button;
    });
    this.refreshButtons();
  }

  private testButton!: ButtonComponent;
  private cancelButton!: ButtonComponent;
  private downloadButton!: ButtonComponent;

  private refreshButtons(): void {
    const blocked = this.busy || !this.addressInput.value.trim();
    this.testButton?.setDisabled(blocked);
    this.downloadButton?.setDisabled(blocked);
    this.cancelButton?.setDisabled(this.busy);
    if (this.addressInput) this.addressInput.disabled = this.busy;
    if (this.foldersInput) this.foldersInput.disabled = this.busy;
  }

  private async run(action: "test" | "download"): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.statusEl.empty();
    this.statusEl.removeClass("is-success", "is-error");
    this.refreshButtons();
    const address = this.addressInput.value.trim();
    const folders = this.foldersInput.value;
    const button = action === "test" ? this.testButton : this.downloadButton;
    const idleLabel = action === "test" ? "Test connection" : "Download";
    button.setButtonText(action === "test" ? "Testing…" : "Downloading…");
    try {
      const summary =
        action === "test"
          ? await this.plugin.testDeviceConnection(address, folders)
          : await this.plugin.downloadFromDevice(address, folders);
      this.statusEl.setText(summary);
      this.statusEl.addClass("is-success");
    } catch (error) {
      this.statusEl.setText(
        error instanceof Error ? error.message : "The device request failed.",
      );
      this.statusEl.addClass("is-error");
    } finally {
      this.busy = false;
      button.setButtonText(idleLabel);
      this.refreshButtons();
    }
  }
}
