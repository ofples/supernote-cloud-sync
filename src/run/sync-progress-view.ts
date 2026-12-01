import { setIcon } from "obsidian";

import type {
  RunRegistry,
  SyncFileProgress,
  SyncFileStatus,
} from "./run-registry";

export interface SyncActivityPort {
  runs: RunRegistry;
  openActivity: () => void;
}

export interface SyncProgressViewOptions {
  source?: "cloud" | "device";
  runId?: string;
}

interface FileRow {
  element: HTMLElement;
  icon: HTMLElement;
  label: HTMLElement;
  detail: HTMLElement;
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
  private readonly copyButton: HTMLButtonElement;
  private readonly activityButton: HTMLButtonElement;
  private readonly rows = new Map<string, FileRow>();
  private source: "cloud" | "device" | undefined;
  private readonly runId: string | undefined;
  private durationTimer: number | null = null;
  private disposed = false;

  constructor(
    private readonly container: HTMLElement,
    private readonly runs: RunRegistry,
    private readonly openActivity?: () => void,
    options: SyncProgressViewOptions = {},
  ) {
    this.source = options.source;
    this.runId = options.runId;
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
      this.container.hidden = true;
      return;
    }
    this.container.hidden = false;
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
    this.heading.setText(run.label);
    const progressCount = `${completed}/${checkedTotal} files checked`;
    const finished = run.status !== "running";
    const outcome =
      run.status === "cancelled"
        ? "Sync stopped"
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
    this.summary.setText(
      finished ? `${result} · ${elapsed}` : `${live} · ${elapsed}`,
    );
    this.progress.max = Math.max(1, files.length);
    this.progress.value = completed;
    this.progress.hidden = files.length === 0;
    this.progress.setAttr("aria-label", progressCount);
    this.scheduleDurationRefresh(run.status === "running");
    this.updateRows(files);
  }

  private updateRows(files: readonly SyncFileProgress[]): void {
    const retained = new Set<string>();
    for (const [index, file] of files.entries()) {
      retained.add(file.path);
      let row = this.rows.get(file.path);
      if (!row) {
        const element = this.list.createDiv({
          cls: "supernote-sync-progress-file",
          attr: { role: "listitem" },
        });
        const icon = element.createSpan({
          cls: "supernote-sync-progress-file-icon",
          attr: { "aria-hidden": "true" },
        });
        const label = element.createSpan({
          cls: "supernote-sync-progress-file-path",
        });
        const detail = element.createSpan({
          cls: "supernote-sync-progress-file-status",
        });
        row = { element, icon, label, detail };
        this.rows.set(file.path, row);
      }
      row.label.setText(concisePath(file.path));
      row.label.setAttr("title", file.path);
      row.detail.setText(
        [STATUS[file.status].label, file.detail].filter(Boolean).join(" · "),
      );
      row.detail.setAttr(
        "aria-label",
        `${STATUS[file.status].label}${file.detail ? `: ${file.detail}` : ""}`,
      );
      setIcon(row.icon, STATUS[file.status].icon);
      row.element.toggleClass(
        "is-error",
        file.status === "failed" || file.status === "needs-attention",
      );
      if (this.list.children.item(index) !== row.element) {
        this.list.insertBefore(row.element, this.list.children.item(index));
      }
    }
    for (const [path, row] of this.rows) {
      if (!retained.has(path)) {
        row.element.remove();
        this.rows.delete(path);
      }
    }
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
