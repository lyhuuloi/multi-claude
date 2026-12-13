# Changelog

## Unreleased

- Profile roots survive a macOS reboot. APFS renumbers `st_dev` at boot, so every registered root
  used to fail with "The profile root identity does not match its registration" until the catalog
  was edited. Roots now record their persistent APFS volume UUID and verify against it; uid, inode,
  canonical path and receipt nonce are still required, and a failed volume lookup still refuses.
  Upgrade: run `multi-claude doctor --apply` once (`list` and the profile commands prompt for it until then);
  it records the volume of each root whose recorded `st_dev` still verifies. A root already
  renumbered before that run is left unchanged and still refuses: re-register it, or restore its
  recorded device by hand after checking that its inode and receipt (`.bcm-root.json`, or `.bcm-copy.json`
  beside a dedicated copy) match, then
  run `doctor --apply`. Once a volume is recorded, older builds refuse the catalog
  (`catalog-schema`), so upgrade every profile's command to this build first. Roots with a volume
  run `df` and `diskutil` to verify (cached for 2 s per device).

- Documented how to manually bring Desktop Code-tab sessions to another account in the same profile.

- The interactive `add` target menu now lists Terminal, Desktop, then Paired, and defaults
  to Terminal. Interactive users who typed target numbers should re-check their selection;
  `--target` is unaffected.

- Launching, `repair` and `doctor --apply` can restage a dedicated Claude copy replaced by
  an external updater when its private parent and receipt still match. The replaced bundle
  is preserved under private `recovery/displaced-…/Claude.app` storage for manual review;
  doctor explains the condition without trusting or modifying the replacement.

- Renamed from `ben-claude-multi` to `multi-claude`: package, command, help text and launcher
  identifier. A registry under `~/.config/ben-claude-multi` and `~/.local/share/ben-claude-multi`
  keeps working in place. After installing, run `multi-claude doctor --apply` and
  `multi-claude repair <label>` for each Desktop profile, then remove the old global package.

- Optional `/Applications` shortcut for a Desktop launcher. `add` asks (default no);
  `repair <label> --shortcut` adds or adopts one and `--no-shortcut` drops it. `rename`, `remove`,
  `status` and `doctor` follow it. The link is never a managed root; see SECURITY.md.
- README rewritten: who the tool is for, source install, quick start per profile type, where files
  live, updates and troubleshooting.

- `npm publish` now builds and runs the full test suite first through `prepublishOnly`, so a stale
  or missing local `dist/` can no longer be published.
- Desktop and paired profiles can be created again: application copies whose helper bundles carry
  parentheses in their names (`Claude Helper (GPU).app`) are inventoried and cleaned up. Selected
  locations still refuse those characters.
- `open-profile` and the Dock launcher no longer refuse every launch on macOS versions where
  `launchctl getenv` exits 0 for a name that is not set; only names with a value count.
- The launcher-managed update policy is written as `configLibrary/<id>.json`, the name Claude Desktop
  reads. A policy written by 1.0.0 is reported as changed; switch it with `desktop-updates`.
- The Dock launcher no longer stops with "The profile engine is missing": its engine check called
  `/usr/bin/test`, which macOS does not ship; it now calls `/bin/test`. Recompile existing launchers
  with `repair <label>`.

## 1.0.0

Initial release of multi-claude for macOS and Node.js 20 or newer.

Desktop and paired flows are experimental; see README Status.

- Code, Desktop and paired profiles with UUID-based terminal and compiled Dock
  routes, explicit configuration selectors and subscription credential defaults.
- Pinned application verification, private staged copies, metadata tinting,
  conservative version comparisons and confirmed wrong-location process handling.
- Opt-in allowlisted setup import, guarded reference mapping, optional file-backed
  gh configuration, and explicitly selected extension/connector transfer.
- Confirmed rename/removal, kept data by default, retired-path consent, owned update
  policy and launcher repair that preserves unknown bundles and foreign policy.
- Descriptor-checked filesystem operations, identity leases, expected-image
  transactions, conflict-preserving recovery and no successful-operation backups.
- Sibling read rules, live-session notices, read-only health inventory, safe doctor
  repair plans, post-repair audit and local maintenance revision tracking.
- Secret-free account/Git/SSH diagnostics, compiled lock-bound packaging and
  offline production-install validation without runtime dependencies.

Configuration separation is not process confinement. Git/SSH, working repositories,
baseline data and some Claude caches/logs/preferences remain shared. Read permission
denials are enforced; Grep/Glob coverage is best-effort. Effective permission reload,
Dock behavior and external application authentication assumptions require separate
attended evidence for the installed versions. Unknown behavior stays visible rather
than being reported as verified isolation.
