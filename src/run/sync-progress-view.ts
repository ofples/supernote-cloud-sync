import { setIcon } from "obsidian";

import type {
  RunRegistry,
  SyncFileProgress,
  SyncFileStatus,
} from "./run-registry";

export interface SyncActivityPort {
  runs: RunRegistry;
  openActivity: () => void;
  actions?: (
    runId: string,
    file: SyncFileProgress,
  ) => readonly SyncIssueAction[];
  bulkActions?: (runId: string) => readonly SyncIssueAction[];
}

export interface SyncIssueAction {
  id: string;
  label: string;
  warning?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  run: () => Promise<void>;
}

export interface SyncProgressViewOptions {
  source?: "cloud" | "device";
  runId?: string;
  actions?: SyncActivityPort["actions"];
  bulkActions?: SyncActivityPort["bulkActions"];
}

interface FileRow {
  element: HTMLElement;
  icon: HTMLElement;
  label: HTMLElement;
  status: HTMLElement;
  reason: HTMLElement;
  actions: HTMLElement;
  actionButtons: Map<string, HTMLButtonElement>;
  issueError: HTMLElement;
  busy: Set<string>;
  runners: Map<string, () => Promise<void>>;
}

const STATUS: Record<
  SyncFileStatus,
  { label: string; icon: string; done: boolean }
> = {
  pending: { label: "Waiting", icon: "circle-dashed", done: false },
  checking: { label: "Checking", icon: "loader-circle", done: false },
  downloading: { label: "Downloading", icon: "download", done: false },
  downloaded: { label: "Downloaded", icon: "circle-check", done: true },
  unchanged: { label: "Unchanged", icon: "circle-check", done: true },
  "reused-cloud": {
    label: "Reused Cloud copy",
    icon: "cloud-download",
    done: true,
  },
  "needs-attention": {
    label: "Needs attention",
    icon: "circle-alert",
    done: true,
  },
  failed: { label: "Failed", icon: "circle-x", done: true },
  "not-checked": { label: "Not checked", icon: "circle-dashed", done: false },
};

const concisePath = (path: string): string => {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 1
    ? `${parts.at(-1)} · ${parts.slice(0, -1).join("/")}`
    : path;
};

export class SyncProgressView {
  private readonly unsubscribe: () => void;
  private readonly heading: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly progress: HTMLProgressElement;
  private readonly list: HTMLElement;
  private readonly bulkError: HTMLElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly activityButton: HTMLButtonElement;
  private readonly rows = new Map<string, FileRow>();
  private source: "cloud" | "device" | undefined;
  private readonly runId: string | undefined;
  private durationTimer: number | null = null;
  private disposed = false;
  private readonly actionsForFile: SyncActivityPort["actions"] | undefined;
  private readonly bulkActionsForRun:
    | SyncActivityPort["bulkActions"]
    | undefined;
  private readonly bulkBar: HTMLElement;
  private readonly bulkButtons = new Map<string, HTMLButtonElement>();
  private readonly bulkBusy = new Set<string>();
  private readonly bulkRunners = new Map<string, () => Promise<void>>();

  constructor(
    private readonly container: HTMLElement,
    private readonly runs: RunRegistry,
    private readonly openActivity?: () => void,
    options: SyncProgressViewOptions = {},
  ) {
    this.source = options.source;
    this.runId = options.runId;
    this.actionsForFile = options.actions;
    this.bulkActionsForRun = options.bulkActions;
    container.addClass("supernote-sync-progress-view");
    this.heading = container.createEl("strong", {
      cls: "supernote-sync-progress-heading",
    });
    this.summary = container.createDiv({
      cls: "supernote-sync-progress-summary",
      attr: { "aria-live": "polite" },
    });
    this.progress = container.createEl("progress", {
      cls: "supernote-sync-progress-bar",
    });
    this.progress.max = 1;
    this.bulkBar = container.createDiv({
      cls: "supernote-sync-progress-bulk-actions",
    });
    this.bulkError = container.createDiv({
      cls: "supernote-sync-progress-file-action-error",
    });
    this.bulkBar.hidden = true;
    this.bulkError.hidden = true;
    const actions = container.createDiv({
      cls: "supernote-sync-progress-actions",
    });
    actions.hidden = Boolean(options.runId);
    this.copyButton = actions.createEl("button", { text: "Copy log" });
    this.copyButton.type = "button";
    this.copyButton.addEventListener("click", () => void this.copyLog());
    this.activityButton = actions.createEl("button", { text: "Open Activity" });
    this.activityButton.type = "button";
    this.activityButton.hidden = !openActivity;
    this.activityButton.addEventListener("click", () => this.openActivity?.());
    this.list = container.createDiv({
      cls: "supernote-sync-progress-files",
      attr: { role: "list", "aria-label": "Sync file results" },
    });
    this.unsubscribe = runs.subscribe((signal) => {
      if (
        signal.type === "metadata" &&
        (!this.runId || signal.runId === this.runId)
      )
        this.refresh();
    });
    this.refresh();
  }

  setSource(source: "cloud" | "device"): void {
    this.source = source;
    this.refresh();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    if (this.durationTimer !== null) window.clearTimeout(this.durationTimer);
    this.durationTimer = null;
    this.container.empty();
    this.rows.clear();
  }

  private refresh(): void {
    if (this.disposed) return;
    const run = this.runId
      ? this.runs.record(this.runId)
      : this.runs
          .records()
          .find(
            (candidate) =>
              candidate.kind === "sync" &&
              candidate.syncProgress &&
              (!this.source || candidate.engine === this.source),
          );
    if (!run?.syncProgress) {
      this.setHiddenIfChanged(this.container, true);
      return;
    }
    this.setHiddenIfChanged(this.container, false);
    const scrollPositions = this.captureScrollPositions();
    const files = run.syncProgress.files;
    const completed = files.filter((file) => STATUS[file.status].done).length;
    const checkedTotal = files.length;
    const needsAttention = files.filter(
      (file) => file.status === "failed" || file.status === "needs-attention",
    ).length;
    const notChecked = files.filter(
      (file) => file.status === "not-checked",
    ).length;
    const downloaded = files.filter(
      (file) => file.status === "downloaded",
    ).length;
    const unchanged = files.filter(
      (file) => file.status === "unchanged" || file.status === "reused-cloud",
    ).length;
    const current = files.find(
      (file) => file.status === "checking" || file.status === "downloading",
    );
    this.setTextIfChanged(this.heading, run.label);
    const progressCount = `${completed}/${checkedTotal} files checked`;
    const finished = run.status !== "running";
    const resolvedIssues = files.some((file) => file.resolved);
    const outcome =
      run.status === "cancelled"
        ? "Sync stopped"
        : run.status !== "succeeded" &&
            resolvedIssues &&
            !needsAttention &&
            !notChecked
          ? "File issues resolved"
          : run.status !== "succeeded" || needsAttention || notChecked
            ? "Finished with issues"
            : "Sync complete";
    const result = [
      outcome,
      files.length ? progressCount : "",
      files.length ? `${downloaded} downloaded · ${unchanged} unchanged` : "",
      needsAttention ? `${needsAttention} need attention` : "",
      notChecked ? `${notChecked} not checked` : "",
      run.status !== "succeeded" ? run.syncProgress.phase : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const live = [
      run.syncProgress.phase,
      current ? `${STATUS[current.status].label} ${current.path}` : "",
      files.length ? progressCount : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const elapsed = this.elapsed(run.startedAt, run.finishedAt);
    this.setTextIfChanged(
      this.summary,
      finished ? `${result} · ${elapsed}` : `${live} · ${elapsed}`,
    );
    const progressMax = Math.max(1, files.length);
    if (this.progress.max !== progressMax) this.progress.max = progressMax;
    if (this.progress.value !== completed) this.progress.value = completed;
    this.setHiddenIfChanged(this.progress, files.length === 0);
    if (this.progress.getAttribute("aria-label") !== progressCount)
      this.progress.setAttr("aria-label", progressCount);
    this.scheduleDurationRefresh(run.status === "running");
    this.updateBulkActions(run.id);
    this.updateRows(files, run.id);
    for (const { element, top } of scrollPositions) element.scrollTop = top;
  }

  private updateRows(files: readonly SyncFileProgress[], runId: string): void {
    const retained = new Set<string>();
    for (const file of files) {
      retained.add(file.path);
      let row = this.rows.get(file.path);
      if (!row) {
        const element = document.createElement("div");
        element.className = "supernote-sync-progress-file";
        element.setAttribute("role", "listitem");
        const content = this.list.appendChild(element);
        const icon = content.createSpan({
          cls: "supernote-sync-progress-file-icon",
          attr: { "aria-hidden": "true" },
        });
        const body = content.createDiv({
          cls: "supernote-sync-progress-file-body",
        });
        const label = body.createSpan({
          cls: "supernote-sync-progress-file-path",
        });
        const status = body.createSpan({
          cls: "supernote-sync-progress-file-status-label",
        });
        const reason = body.createSpan({
          cls: "supernote-sync-progress-file-reason",
        });
        const actions = body.createDiv({
          cls: "supernote-sync-progress-file-actions",
        });
        const issueError = body.createDiv({
          cls: "supernote-sync-progress-file-action-error",
        });
        issueError.hidden = true;
        row = {
          element,
          icon,
          label,
          status,
          reason,
          actions,
          actionButtons: new Map(),
          issueError,
          busy: new Set(),
          runners: new Map(),
        };
        this.rows.set(file.path, row);
      }
      this.setTextIfChanged(row.label, concisePath(file.path));
      if (row.label.getAttribute("title") !== file.path)
        row.label.setAttr("title", file.path);
      this.setTextIfChanged(row.status, STATUS[file.status].label);
      this.setTextIfChanged(row.reason, file.detail ?? "");
      this.setHiddenIfChanged(row.reason, !file.detail);
      const ariaLabel = `${STATUS[file.status].label}${file.detail ? `: ${file.detail}` : ""}`;
      if (row.reason.getAttribute("aria-label") !== ariaLabel)
        row.reason.setAttr("aria-label", ariaLabel);
      if (row.icon.dataset.icon !== STATUS[file.status].icon) {
        setIcon(row.icon, STATUS[file.status].icon);
        row.icon.dataset.icon = STATUS[file.status].icon;
      }
      row.element.toggleClass(
        "is-error",
        file.status === "failed" || file.status === "needs-attention",
      );
      const issueActions = this.actionsForFile?.(runId, file) ?? [];
      this.updateIssueActions(row, issueActions);
    }
    for (const [path, row] of this.rows) {
      if (!retained.has(path)) {
        row.element.remove();
        this.rows.delete(path);
      }
    }
  }

  private captureScrollPositions(): Array<{
    element: HTMLElement;
    top: number;
  }> {
    const positions: Array<{ element: HTMLElement; top: number }> = [];
    positions.push({ element: this.list, top: this.list.scrollTop });
    for (
      let parent = this.list.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (parent.scrollHeight > parent.clientHeight)
        positions.push({ element: parent, top: parent.scrollTop });
    }
    return positions;
  }

  private setTextIfChanged(element: HTMLElement, value: string): void {
    if (element.textContent !== value) element.setText(value);
  }

  private setHiddenIfChanged(element: HTMLElement, hidden: boolean): void {
    if (element.hidden !== hidden) element.hidden = hidden;
  }

  private updateIssueActions(
    row: FileRow,
    actions: readonly SyncIssueAction[],
  ): void {
    const wanted = new Set(actions.map((action) => action.id));
    for (const [id, button] of row.actionButtons) {
      if (!wanted.has(id)) {
        button.remove();
        row.actionButtons.delete(id);
        row.runners.delete(id);
      }
    }
    this.setHiddenIfChanged(row.actions, actions.length === 0);
    for (const action of actions) {
      let button = row.actionButtons.get(action.id);
      if (!button) {
        button = row.actions.createEl("button", { text: action.label });
        button.type = "button";
        button.addEventListener("click", () => {
          if (row.busy.has(action.id)) return;
          row.busy.add(action.id);
          this.updateActionDisabledStates();
          row.issueError.empty();
          row.issueError.hidden = true;
          const runner = row.runners.get(action.id);
          if (!runner) return;
          void runner()
            .then(() => {
              row.busy.delete(action.id);
              this.updateActionDisabledStates();
            })
            .catch((error: unknown) => {
              row.busy.delete(action.id);
              this.updateActionDisabledStates();
              this.setTextIfChanged(
                row.issueError,
                error instanceof Error
                  ? error.message
                  : "Could not complete this action.",
              );
              row.issueError.hidden = false;
            });
        });
        row.actionButtons.set(action.id, button);
      }
      row.runners.set(action.id, action.run);
      this.setTextIfChanged(button, action.label);
      button.toggleClass("mod-warning", Boolean(action.warning));
      button.dataset.actionId = action.id;
      button.dataset.actionDisabled = String(Boolean(action.disabled));
      button.disabled =
        row.busy.has(action.id) ||
        action.disabled === true ||
        this.bulkBusy.size > 0;
      button.title = action.disabledReason ?? "";
    }
  }

  private updateBulkActions(runId: string): void {
    const actions = this.bulkActionsForRun?.(runId) ?? [];
    const wanted = new Set(actions.map((action) => action.id));
    for (const [id, button] of this.bulkButtons) {
      if (!wanted.has(id)) {
        button.remove();
        this.bulkButtons.delete(id);
        this.bulkRunners.delete(id);
      }
    }
    this.setHiddenIfChanged(this.bulkBar, actions.length === 0);
    for (const action of actions) {
      let button = this.bulkButtons.get(action.id);
      if (!button) {
        button = this.bulkBar.createEl("button", { text: action.label });
        button.type = "button";
        button.addEventListener("click", () => {
          if (this.bulkBusy.has(action.id) || this.bulkBusy.size) return;
          this.bulkBusy.add(action.id);
          this.bulkError.empty();
          this.bulkError.hidden = true;
          this.updateActionDisabledStates();
          const runner = this.bulkRunners.get(action.id);
          if (!runner) return;
          void runner()
            .then(() => {
              this.bulkBusy.delete(action.id);
              this.updateActionDisabledStates();
            })
            .catch((error: unknown) => {
              this.bulkBusy.delete(action.id);
              this.setTextIfChanged(
                this.bulkError,
                error instanceof Error
                  ? error.message
                  : "Could not complete this action.",
              );
              this.bulkError.hidden = false;
              this.updateActionDisabledStates();
            });
        });
        this.bulkButtons.set(action.id, button);
      }
      this.bulkRunners.set(action.id, action.run);
      this.setTextIfChanged(button, action.label);
      button.toggleClass("mod-warning", Boolean(action.warning));
      button.dataset.actionDisabled = String(Boolean(action.disabled));
      button.disabled = this.bulkBusy.size > 0 || action.disabled === true;
      button.title = action.disabledReason ?? "";
    }
  }

  private updateActionDisabledStates(): void {
    for (const row of this.rows.values())
      for (const button of row.actionButtons.values())
        button.disabled =
          this.bulkBusy.size > 0 ||
          row.busy.size > 0 ||
          button.dataset.actionDisabled === "true";
    for (const button of this.bulkButtons.values())
      button.disabled =
        this.bulkBusy.size > 0 || button.dataset.actionDisabled === "true";
  }

  private async copyLog(): Promise<void> {
    const run = this.runs.record(this.runId ?? this.selectedRun()?.id ?? "");
    if (!run || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(this.runs.logText(run.id));
      this.copyButton.setText("Copied");
      window.setTimeout(() => {
        if (!this.disposed) this.copyButton.setText("Copy log");
      }, 1_200);
    } catch {
      this.copyButton.setText("Copy unavailable");
    }
  }

  private selectedRun() {
    return this.runs
      .records()
      .find(
        (candidate) =>
          candidate.kind === "sync" &&
          candidate.syncProgress &&
          (!this.source || candidate.engine === this.source),
      );
  }

  private elapsed(startedAt: number, finishedAt?: number): string {
    const seconds = Math.floor(
      Math.max(0, (finishedAt ?? Date.now()) - startedAt) / 1_000,
    );
    return seconds >= 60
      ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
      : `${seconds}s`;
  }

  private scheduleDurationRefresh(active: boolean): void {
    if (this.durationTimer !== null) window.clearTimeout(this.durationTimer);
    this.durationTimer = active
      ? window.setTimeout(() => {
          this.durationTimer = null;
          this.refresh();
        }, 1_000)
      : null;
  }
}
