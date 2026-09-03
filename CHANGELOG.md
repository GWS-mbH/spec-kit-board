# Change Log

All notable changes to the "spec-kit-dashboard" extension will be documented in this file.

Check [Keep a Changelog](https://keepachangelog.com/) for recommendations on how to structure this file.

## [1.0.0] - 2026-09-03

- Added a persisted reasoning-effort selector for guided workflow runs and kept the core workflow tab names in English for German UI.
- Migrated guided workflow execution from named Spec Kit custom agents to workspace `SKILL.md` files, including registered project hooks.
- Updated the guided workflow integration to use Spec Kit 1.0.3 as its basis.
- Renamed the extension and all visible branding to Spec Kit Dashboard.
- Added a machine-wide default Spec folder with one-time dashboard setup and a command for changing it later.
- Added guided Azure DevOps setup when organization, project, or team settings are missing in the Workitem view.

## [0.0.4] - 2026-08-25

- Corrected the visible extension branding.

## [0.0.3] - 2026-08-25

- Updated the visible extension branding.

## [0.0.2] - 2026-08-25

- Prepared the extension manifest and documentation for its first Visual Studio Marketplace release.
- Deduplicated workflow model choices, restored semantic Auto routing, and shortened the execution label to `Agent`.
- Improved responsive Spec Kit workspace layout for narrow editor groups, including container-aware backlog filters and overflow-safe controls.
- Fixed custom-agent execution by routing `runSubagent` through a real Copilot Chat participant and its required tool invocation token.
- Added search, status, and assignee filters to the Azure DevOps Feature backlog.
- Added prerequisite-gated forward workflow navigation and per-step interactive agent chats with visible execution state.
- Added optional Clarify execution through the mandatory `speckit-clarify` agent in the guided workflow.
- Added local Spec Kit root and feature discovery.
- Added structured GFM task parsing and lifecycle status derivation.
- Added Activity Bar tree, read-only Kanban board, and debounced file watching.
- Added feature selection, workflow navigation, artifact section boards, and source navigation.
- Reworked the webview into a Spec Kit dashboard with progress metrics and responsive navigation.
- Added rendered views for all core artifacts plus recursive Contracts and Checklists discovery.
- Added a five-lane implementation board with direct source navigation from task cards.
- Added explicit task lanes, agent/profile/role/model metadata, subtask progress, and task detail dialogs.
- Added project constitution, glossary browser, lint/decay summary, Git worktrees, and environment diagnostics.
- Added feature dossier filtering and JSON snapshot export.
- Added safe Markdown link routing and Markdown, JSON, YAML, CSV, text, and binary artifact handling.
- Added project-level source settings, path validation, and automatic refresh for constitution, glossary, lint, and active-feature changes.