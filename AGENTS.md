# Tape agent rules

Read by Codex and Antigravity directly, and by Claude Code through `CLAUDE.md`.

## Bun and Node

Bun is the package manager: `bun install`, `bun run <script>`, `bun run --cwd <workspace dir> <script>` for one workspace, `bunx <bin>`. Node runs everything else: the daemon, the tests, the scripts. Run scripts as `bun run test` and `bun run build`, never `bun test` or `bun build` (Bun's own test runner and bundler).

## Proof before a PR

A change to `apps/daemon`, `apps/extension` or `apps/ui` is done once it is **proven in the running product**. Do this before opening a PR or saying the work is finished:

1. `bun run typecheck`, `bun run test` and `bun run format:check` pass. Add `bun run test:e2e` when `apps/extension` or `apps/ui` changed: it runs the extension's tests and the viewer suites in `e2e/` (`e2e/README.md`).
2. Run the `verify-tape` skill (`.agents/skills/verify-tape/SKILL.md`): launch, doctor, then the journey for each feature you touched (`features/`), then cleanup. If nothing checks the behaviour you changed, add a check and confirm it fails without your change: viewer UI behaviour goes in a test under `e2e/`, the rest in `journey.ts`. Done means `N/N checks passed` (and the e2e suites green) with the new check included.
3. Put the proof under `## Evidence` in the PR description (PR descriptions, below): the run dir, `N/N checks passed`, the evidence paths, screenshots for UI changes, and every human step left unverified (SKILL.md → Human steps).

For `apps/macos`, step 1 covers the Swift build and tests. Recording through the app is a human step; say so in the PR.

Docs-only and test-only changes need step 1 only.

## PR titles and labels

- **Titles:** use Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `ci:`, `refactor:`, `perf:`, `style:`) instead of type labels. A PR that works from a GitHub issue puts the issue number in the scope: `feat(#23): add Copy Diagnostics`.
- **Area labels (`ui`, `daemon`, `macos`, `extension`, `ci`, `docs`):** synced automatically by `.github/workflows/labeler.yml`.
- **Manual alert labels:** add only when they apply:
  - `security` — security boundaries, origin/host checks, or privacy hardening.
  - `one-way-door` — `Merge Danger` includes a decision that is hard or costly to reverse after release.
  - `needs-action` — shipping or closing the issue requires a manual step outside the repo (store upload, GitHub settings, release publish).

## PR descriptions

Write every PR body from `.github/pull_request_template.md`: `## Summary`, `## Evidence`, `## Merge Danger`, in that order, and no other `##` section. Above Summary goes only `Closes #N`. Proof and human steps belong under Evidence; risks and assumptions under Merge Danger, which ends on `**Door:** one-way|two-way` and `**Blast Radius:** <one word>`. In Claude Code, the `pr` skill writes it.

`scripts/pr-body.mjs` checks the shape: the stop hook below sends you back with the fix, and the `PR description` workflow fails the PR. Check a body yourself with `node scripts/pr-body.mjs --pr N`.

## Issues and PRs

GitHub issues here carry a status: Backlog, Todo, In progress, In review, Done. When your work comes from an issue `#N`, keep its status in step with the work:

1. When you start: `node scripts/issue-status.mjs N "In progress"`.
2. When you open the PR: besides the `(#N)` title scope, write `Closes #N` in the PR description. Only that line links the PR to the issue; the number in the title does not. Then set the status to `"In review"`, or leave it at `"In progress"` while the PR is a draft.
3. When the PR merges, GitHub closes the issue. You don't need to do anything.

A PR with no issue skips all three steps. A stop hook (`scripts/issue-sync-hook.mjs`, set up in `.claude/settings.json` and `.codex/hooks.json`) checks the current branch's open PR at the end of each turn, its description and its issue, and sends you back with the exact fix.

## The user's Tape

The user runs one Tape (`~/Applications/Tape.app`, daemon on :47823) for all worktrees. `bun run tape:use` and `bun run app:build` stop it and start it from your checkout, so run them only when the user asks (they then need `-- --yes`). Prove changes with the `verify-tape` skill, which never touches it.

## End-to-end tests

End-to-end tests use e2e; read `.agents/skills/e2e/SKILL.md` before writing or running one. In Tape:

- The configs live in `e2e/`, not in a root `e2e.config.ts`. `e2e/README.md` says which suite a test belongs in. Run commands from `e2e/` or with `-w @tape/e2e`.
- Tests in `e2e/viewer` and `e2e/daemon` gate merges, so they use locators and `expect` only, no `agent.*` steps: CI has no model.
- `bun run explore` and `bun run bugbash` (`e2e/README.md` → Bug bash) spend the user's Claude Code usage: run them only when asked, on their `claude` login, never with an API key.
- After upgrading e2e, refresh the skill with `bun run --cwd e2e skill:update`.

## Viewer components (`apps/ui`)

- Build UI from `src/components/ui`: shadcn components in the `ui-sdk-lyra` style, on `@ui-sdk/react`. Before you write a control, widget or primitive yourself, look for it in shadcn: `bunx shadcn view <name>` in `apps/ui`, then `bunx shadcn add <name>`. When the registry has none, wrap the `@ui-sdk/react` part in a new `src/components/ui` file (as `segmented-control.tsx` does), using its docs in `node_modules/@ui-sdk/react/docs/`.
- A new look for a component is a variant in its `src/components/ui` file; call sites pass layout classes only.
- `bun run --cwd apps/ui lint` checks both: shadcn lint, plus `tape-ui/prefer-components` against native controls and hand-written ARIA roles. Run it after viewer changes and fix what it reports. A deliberate exception gets `oxlint-disable-next-line <rule> -- <reason>` on that line.

## Viewer data (`apps/ui`)

- Read daemon data through the hooks in `apps/ui/src/queries.ts` (TanStack Query). Never fetch in `useEffect`: that path has no cancellation, no deduplication and no shared cache, and an older response can overwrite a newer one.
- Live updates come from the one `EventSource` that `useDaemonStream` opens at the root. A new stream event type is an entry in its `STREAM` map, which invalidates or writes the cache. Never open another `EventSource`: each holds one of the six connections a browser allows per host, across all tabs.
- Keep `useEffect` for subscriptions to things outside React (observers, timers, the native bridge). Derive values in render, keep edit drafts as `draft ?? serverValue`, and set the page title with `<title>` in JSX.
