# Display timer B: owned display settling and fork migration

Base: `c0ee7c9` (431 passing tests).
This step migrates the 2 s display-settling timer (`displays_updating`) and the
`OnceExecutor`-based fork migration in `update_display_configuration` onto
`ExtensionTimers`, and hardens `Fork.migrate` against stale references and
leaked `reassignment` / `Tags.Blocked` state.

## Changes

- **Transition state (`Ext.display_transition`)**:
  Replaces the raw `displays_updating: SignalID | null` field with a tracked
  `DisplayTransition` (`phase: 'settling' | 'migrating'`, `baseline`, and
  `reassigned: Set<Window.ShellWindow>`).
- **Managed timers via `ExtensionTimers`**:
  - `'display-settling'` (2000 ms) replaces raw `GLib.timeout_add`.
  - `'display-migrations'` (500 ms per fork step + async `update_tiling`
    completion) replaces the untracked `new exec.OnceExecutor(...)`.
  - Both timers inherit generation, active-owner, `AutoTiler`/`Forest` identity,
    unlocked-session, monitor-availability, and numeric ID-reuse protection.
- **Preserved baseline and mid-transition updates**:
  - During `'settling'`, `transition.baseline` retains the pre-transition display
    configuration even though `this.displays` tracks the latest monitor list.
    - Subsequent updates with the same monitor IDs as `baseline` (temporary
      disconnect/reconnect) cancel settling and run `update_tiling` directly.
    - Updates still differing from `baseline` (e.g., `workareas-changed` or a
      further monitor swap) recompute `changes` against `baseline` and replace
      the 2 s timer without losing the original mapping.
    - Same-count monitor ID replacements (`{0, 1} -> {0, 2}`) trigger migration
      via `same_monitors` key checks.
  - During `'migrating'`, `f.monitor` and `f.workspace` are no longer mutated
    before `fork.migrate` runs, and target workareas are read live from
    `this.displays[1]` on each step:
    - Updates with unchanged monitor IDs refresh `this.displays` in place so
      remaining steps and final `update_tiling` use fresh geometry.
    - Updates with changed monitor IDs abort the remaining steps, clear pending
      `reassignment` flags, and start a fresh settling transition.
- **Lifecycle and error cleanup**:
  - `stop_window_io`, `auto_tile_off`, inactive/no-tiler updates, lock, and
    zero-monitor updates cancel pending display timers and clear `reassignment`.
  - Lock or zero-monitor interruptions during `'settling'` restore `this.displays`
    to `transition.baseline` so unlock/reconnect does not drop the migration.
  - Stale/removed/non-toplevel forks in the migration queue are skipped cleanly.
- **`Fork.migrate` (`src/fork.ts`)**:
  - Verifies `ext.allows_window_io()`, `ext.auto_tiler?.forest === forest`,
    `this.is_toplevel`, and `forest.forks.get(this.entity) === this` before
    mutating state and before `measure`/`arrange`.
  - Clones `area` instead of mutating `display.ws` in place, reads stacks from
    `forest.stacks`, guards `forest.string_reps.get(this.entity)`, skips dead
    actors when moving workspaces, clears `reassignment` on stack windows as
    well, and wraps blocking in `try ... finally` so `Tags.Blocked` is always
    removed on error.

## Verification

- `tests/display-migration.test.mjs` (18 cases) verifies settling, baseline
  preservation, temporary reconnect, mid-migration updates/aborts, stale
  `AutoTiler`/`Forest`/`Fork` rejection, ID reuse, lock/0-monitor/`auto_tile_off`/
  `stop_window_io` cleanup, reentrancy, and `Fork.migrate` exception cleanup.
- `tests/display-workarea.test.mjs` updates the two Part-A placeholder checks to
  reflect `display_transition` and `ExtensionTimers` ownership.
- Countercheck against `c0ee7c9`: all 18 cases in `tests/display-migration.test.mjs`
  fail on the unmodified base commit.
- Native GNOME/GTK integration remains unverified; drag timers and remaining
  callbacks in `src/extension.ts` remain separate work.
