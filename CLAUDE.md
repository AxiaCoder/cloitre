# Cloître

A desktop terminal that runs only Claude Code. One project per folder, several tabs per project, each tab starts in the project's folder.

Stack: Tauri v2, TypeScript and xterm.js in the webview, Rust for the pseudo-terminal layer only. Windows first, macOS next.

## Where things stand

Early stage. The work is tracked in GitHub issues, milestone POC. Start with issue #1 (rendering spike): its verdict can change the later issues.

## Architecture rules

- **Rust stays thin.** It spawns `claude` in a folder, reads, writes, resizes and stops the session (plus the raw-byte recording during the spike). It also owns the project list and opens the folder picker itself, so the folders `claude` may run in never come from the webview. It reads the paths of the files copied to the clipboard, which the webview cannot see. In development builds only, it serves the test widgets through the `widget` protocol, each under its own host, validates their manifests, checks what a widget asks against its manifest, runs the exact command lines a manifest declares, opens an address under a link it declares, and ends the renderer process of a frozen widget. Everything else is TypeScript in the webview.
- **The webview can run nothing but `claude` and the exact command lines of the widget manifests, in a validated project folder.** The manifest lines are run in development builds only for now, without a shell, never with an argument from the webview.
  - Rust builds the command line itself from a closed choice: New session, or Resume with a session id. The webview never passes raw arguments, otherwise `--dangerously-skip-permissions`, `--mcp-config` or `-p` would get through.
  - Rust validates the folder: canonical path, compared with the registered projects. A check made by the webview protects nothing.
  - The app's own Rust commands are declared in the app manifest and allowed through a capability. In Tauri v2 a command registered in `invoke_handler` is otherwise callable by every window. Check this against the Tauri documentation when implementing issue #2.
  - Never add a shell permission or a generic "run a command" permission.
- **The Rust/TypeScript contract is written down** in `docs/ARCHITECTURE.md`: one entry per Rust command (name, arguments, what it returns, what it refuses). Create the file with the first Rust command and update it with every change.
- **Windows first, macOS possible.** Any Windows-specific code goes in a clearly named module.
- **Tabs are restored, their `claude` processes are not.** On reopening, each tab offers Resume (reopens the previous Claude Code conversation) or New session. See issue #5.

## Quality

The checks a pull request must pass are listed in `.github/workflows/checks.yml`, which runs them on every pull request and every push to `main`. That file is the reference: a check added there applies to everyone, a check named only here does not.

- Every Rust function has a doc comment saying what it does and what its caller must know.
- No Rust code without a test. `cargo clippy --all-targets -- -D warnings` and `cargo test` pass before a pull request.
- Every named TypeScript function, method and class has a JSDoc comment (enforced by ESLint). `pnpm lint`, `pnpm typecheck` and `pnpm test` pass before a pull request.
- A bug starts with the test that reproduces it.

## Public repository

- Nothing personal in the repo, the issues or the pull requests: no local paths, no personal project names, no references to private tools, no tokens. Example data uses generic names.
- Work on a branch and open a pull request. Do not push to `main`.

## Out of scope until after the POC

Plugin system, running a regular shell, SSH, tab notifications.

## Commands

From the repository root:

- `pnpm install`
- `pnpm tauri dev`: run the app
- `pnpm lint`, `pnpm typecheck`, `pnpm test`
- `pnpm tauri build --debug`
- `pnpm tauri icon src-tauri/app-icon.svg`: regenerate every file of `src-tauri/icons/` from the icon source. Never edit a generated icon by hand.
- `pnpm bump-version <X.Y.Z>`: set the app version, for repairs only. Release Please bumps the version in its release pull request. `package.json` holds it; the command also writes `.release-please-manifest.json` and `src-tauri/Cargo.toml` and refreshes `src-tauri/Cargo.lock`, and `tauri.conf.json` reads it from `package.json`. Never edit a version by hand: `cargo test` fails when `Cargo.toml` and `package.json` disagree.

From `src-tauri`:

- `cargo clippy --all-targets -- -D warnings`
- `cargo test`
