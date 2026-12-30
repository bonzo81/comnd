## Summary

<!-- What changes, and why. One or two sentences. -->

Closes #

## Verification

<!-- Tick what you ran. CI re-runs every gate; this is so reviewers can see it up front. -->

- [ ] `npm run build`
- [ ] `npm run test`
- [ ] `npm run test:coverage` — frontend coverage floors; CI runs it on the `ubuntu-22.04`
      leg
- [ ] `npm run lint` — ESLint (typescript-eslint, type-aware); CI runs it on one leg
- [ ] `npm run lint:css` — CSS token standard (ADR 018); required when touching stylesheets
      or a `var(--token)` read
- [ ] `npm run lint:eol` — `.editorconfig` rules on committed content; run `git add` first,
      the check reads the index rather than the working tree
- [ ] `npm run lint:window-capabilities` — windows using `onCloseRequested`/`destroy()`
      require `core:window:allow-destroy`
- [ ] `npm run lint:deps` — no React/Vue/Svelte or `serde_yml`/`serde_yaml`; `yaml_serde`
      present in `Cargo.toml` and `Cargo.lock`
- [ ] `npm run lint:legacy-ratchet` — `knowledge-base/*/legacy-unverified.txt` is shrink-only;
      fails if this branch adds an entry compared with the base revision
- [ ] `npm run lint:ci-sync` — PR template checklist and AGENTS.md gates match `ci.yml`
- [ ] `cargo check --all-targets` (in `src-tauri/`)
- [ ] `cargo fmt --all -- --check` (in `src-tauri/`) — CI runs it on one leg, formatting is
      OS-independent
- [ ] `cargo clippy --all-targets -- -D warnings` (in `src-tauri/`) — CI runs it on every
      leg; fix diagnostics rather than adding `#[allow]`
- [ ] `cargo test` (in `src-tauri/`)
- [ ] `cargo test --release --lib` (in `src-tauri/`) — required when adding or changing a
      test around debug-only (`debug_assertions`) code
- [ ] `npm run test:coverage:rust` — Rust coverage floors after `cargo llvm-cov --no-report`
      and `cargo llvm-cov report --json --summary-only --output-path target/coverage.json`
      in `src-tauri/`; CI runs it on the `ubuntu-22.04` leg
- [ ] `npm run smoke` — required when touching the keystroke path, the suggestion
      controller, the terminal view, `test/smoke/`, or dialog, menu or form markup whose
      smoke scenario asserts tab stops, focus or the active control state
- [ ] `npm run smoke:mutation:all` — required when `test/smoke/` or the mock host changed;
      one process proves all seven mutation categories
- [ ] `npm run smoke -- --mutation=focus|name|layout|suggestion|kb-layout|terminal-sidebar-layout`
      — a single-category re-check while iterating on one assertion
- [ ] `npm run smoke:netbox` — required when touching the NetBox integration, its mock,
      or `test/smoke/netbox.mjs`
- [ ] `npx commitlint --from origin/main` — Conventional Commits, 72-char subject

## Notes for reviewers

<!-- Screenshots for UI changes, the manual-matrix row for user-visible behaviour,
     anything deliberately out of scope. -->

- [ ] No hand-edited version numbers or `CHANGELOG.md` — release-please owns both
