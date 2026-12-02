# Changelog

All notable changes to Supernote Cloud Sync are documented here.

The project uses Semantic Versioning.

## 1.0.5-wifi.11

- Keep conflict resolution buttons within narrow panels, with wrapped labels and
  consistent spacing.
- Use neutral styling for Cloud and Wi-Fi copy choices, including bulk choices.

## 1.0.5-wifi.10

- Preserve the inline issue list's scroll position when refreshing Settings
  after Cloud sync completes.

## 1.0.5-wifi.9

- Resolve Cloud notebook conflicts inline in Activity, alongside Wi-Fi choices,
  with per-file and bulk actions for the visible run.
- Keep conflict rows and their resolution outcomes in a stable, scrollable
  progress view, and show concise errors when a resolution fails.

## 1.0.5-wifi.8

- Show shared, retained per-file progress for Cloud and Wi-Fi mirror runs,
  including checking, downloading, kept Cloud copies, and incomplete outcomes.

## 1.0.5-wifi.7

- Reuse locally checksum-verified Cloud copies during Wi-Fi sync after the
  tablet address changes, and retain divergent older tablet versions for
  Activity review.
- Clarify the same-size and earlier-date heuristic and its same-time-zone
  assumption.

## 1.0.5-wifi.6

- Surface actionable Wi-Fi notebook conflicts in Activity with Keep vault copy,
  Use Supernote copy, and Keep both resolutions. Resolution checks the current
  Browse & Access version where needed and never writes to the device.
- Queue older plain Wi-Fi conflict warnings after another Wi-Fi sync or opening
  the notebook from Wi-Fi; routine warnings remain in the log.

## 1.0.5-wifi.5

- Add an opt-in, device-local shortcut to reuse verified Cloud copies during the
  first Wi-Fi sync when notebook size and tablet timestamp qualify.

## 1.0.5-wifi.4

- Share the selected Mirror folder list between Cloud and Wi-Fi sync actions.
- Add Wi-Fi Mirror sync for selected folders while keeping automatic sync on
  Cloud.
- Document exact-path Cloud resolution and Wi-Fi's read-only `.note` scope.

## 1.0.5-wifi.3

- Add reader-only light and dark appearance controls, following Obsidian's theme
  until changed and keeping page and grid previews consistent.
- Add zoom controls to the compact page-grid menu on mobile while preserving
  pager gesture zoom.

## 1.0.5-wifi.2

- Unify Cloud and Wi-Fi access in one Supernote file browser.
- Browse Wi-Fi folders and download a folder's `.note` descendants or an
  individual notebook, with automatic desktop detection and manual IP fallback.
- Keep Cloud mirroring, Sync from Cloud, and automatic Cloud sync behavior.

## 1.0.4 - 2026-07-28

- Let large notebooks open beyond benchmark targets and add privacy-safe
  performance diagnostics and retry guidance.
- Improve mobile and desktop Cloud browsing with safe-area-aware layouts,
  animated transitions, and loading feedback.
- Suspend inactive readers, refine notebook controls, and add desktop toolbar
  zoom actions while preserving mobile gestures.
- Restore complete embedded fonts so Markdown PDFs render correctly in Supernote
  Partner and other PDF viewers.

## 1.0.3 - 2026-07-28

- Add Ko-fi support links to the README and Obsidian plugin metadata.

## 1.0.2 - 2026-07-28

- Expand the README and plugin description to cover the complete feature set.

## 1.0.1 - 2026-07-28

- Clear notebook swipe transforms without static inline style assignment.

## 1.0.0 - 2026-07-28

- Publish the first stable release for the Obsidian community directory.

## 1.0.0-beta.1 - 2026-07-28

- Add Supernote Cloud mirroring, a local notebook reader, embeds, Export, Send
  to Supernote, a Paired folder, transcription, and Automations.
