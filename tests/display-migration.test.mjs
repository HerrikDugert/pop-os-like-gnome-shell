import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ExtensionTimers } from '../target/extension_timers.js';

const extensionSource = readFileSync(new URL('../src/extension.ts', import.meta.url), 'utf8');
const forkSource = readFileSync(new URL('../src/fork.ts', import.meta.url), 'utf8');

function extractMethod(source, name) {
    const start = source.indexOf('    ' + name + '(');
    assert.ok(start >= 0, `missing method ${name}`);
    const end = source.indexOf('\n    }', start);
    assert.ok(end >= 0, `missing end of method ${name}`);
    return source.slice(start, end + 6);
}

function eraseExtension(text) {
    return text.replace(/        type Migration = .*;\n/, '')
        .replaceAll(': () => boolean', '')
        .replaceAll('new exec.OnceExecutor<Migration, Migration[]>', 'new exec.OnceExecutor')
        .replaceAll('new Map<number, Display>()', 'new Map()')
        .replaceAll('new Map<number, number>()', 'new Map()')
        .replaceAll('new Set<number>()', 'new Set()')
        .replaceAll(': Set<Window.ShellWindow>', '')
        .replaceAll(': Array<Window.ShellWindow>', '')
        .replaceAll(': Map<number, Display>', '')
        .replaceAll(': DisplayTransition', '')
        .replaceAll(': Migration | null', '')
        .replaceAll('migration: null | [Fork, number, Rectangle, boolean]', 'migration')
        .replaceAll(': Array<Migration>', '')
        .replaceAll(': Set<number>', '')
        .replaceAll(': Ecs.Entity', '')
        .replaceAll(': Ext', '')
        .replaceAll(': number', '')
        .replaceAll(': boolean', '')
        .replaceAll('monitor as Monitor', 'monitor');
}

function eraseFork(text) {
    return text
        .replaceAll('ext: Ext, forest: Forest, area: Rectangle, monitor: number, workspace: number', 'ext, forest, area, monitor, workspace')
        .replaceAll(' as string', '');
}

class Rectangle {
    constructor([x, y, width, height]) {
        Object.assign(this, { x, y, width, height });
    }
    clone() {
        return new Rectangle([this.x, this.y, this.width, this.height]);
    }
}

function createWindow(entity, monitor, workspace = 0, options = {}) {
    const moves = [];
    const win = {
        entity,
        known_workspace: workspace,
        reassignment: false,
        destroying: false,
        actor: options.actor ?? true,
        actor_exists() { return Boolean(this.actor) && !this.destroying; },
        meta: {
            get_monitor() { return win._monitor; },
            change_workspace_by_index(ws, append) {
                moves.push([ws, append]);
                if (win.throwOnMove) throw new Error('move failed');
                win._workspace = ws;
                win.onMove?.(ws, append);
            },
        },
        _monitor: monitor,
        _workspace: workspace,
        moves,
        throwOnMove: Boolean(options.throwOnMove),
        onMove: options.onMove ?? null,
        stop_ui_work() {},
        cancel_decoration() {},
    };
    return win;
}

function createFork(entity, monitor, workspace, children = [], options = {}) {
    const ratios = [];
    const areas = [];
    const fork = {
        entity,
        monitor,
        workspace,
        is_toplevel: options.is_toplevel ?? true,
        smart_gapped: false,
        on_primary_display: monitor === 0,
        area: new Rectangle([0, 0, 1920, 1040]),
        children,
        ratios,
        areas,
        length() { return 1000; },
        set_ratio(value) { ratios.push(value); },
        set_area(area) {
            this.area = area;
            areas.push(area);
            return area;
        },
        measure(forest, ext, area, record) {
            if (options.throwOnMeasure) throw new Error('measure failed');
            fork.measured = area.clone();
            if (typeof record === 'function') record();
        },
    };
    return fork;
}

function fixture() {
    const sources = new Map();
    const removed = [];
    const queue = [];
    const errors = [];
    const trace = [];
    const blockedTags = new Set();
    const attached = new Map();
    const windows = new Map();
    const monitorStore = new Map();
    const toplevel = new Map();
    const forks = new Map();
    const stacks = new Map();
    const stringReps = new Map();
    const arrangeCalls = [];
    const updateToplevelCalls = [];
    let serial = 0;
    let reused = null;
    let nextWorkspace = 1;

    const env = {
        ready: true,
        locked: false,
        primary: 0,
        smartGaps: false,
        monitors: [
            { index: 0, x: 0, y: 0, width: 1920, height: 1080 },
            { index: 1, x: 1920, y: 0, width: 1920, height: 1080 },
        ],
        workAreas: new Map([
            [0, [0, 28, 1920, 1052]],
            [1, [1920, 0, 1920, 1080]],
            [2, [3840, 28, 1920, 1052]],
        ]),
        nextUnusedHook: null,
    };

    const backend = {
        add(priority, delay, callback) {
            const id = reused ?? ++serial;
            reused = null;
            assert.equal(sources.has(id), false);
            sources.set(id, { priority, delay, callback });
            return id;
        },
        remove(id) {
            assert.equal(sources.delete(id), true, `invalid remove ${id}`);
            removed.push(id);
        },
    };

    const forkProto = new Function('global', `return ({ ${eraseFork(extractMethod(forkSource, 'migrate'))} });`)(
        { display: { get_primary_monitor: () => env.primary } },
    );

    function createForest() {
        return {
            forks,
            stacks,
            toplevel,
            string_reps: stringReps,
            *iter(forkEntity, kind = null) {
                const f = forks.get(forkEntity);
                if (!f) return;
                for (const item of f.children) {
                    if (kind === null || item.inner.kind === kind) yield item;
                }
            },
            on_record() { return () => {}; },
            arrange(ext, workspace, ignoreReset) {
                arrangeCalls.push([workspace, ignoreReset]);
            },
        };
    }

    const initialForest = createForest();
    const initialTiler = {
        forest: initialForest,
        attached: {
            iter: () => attached.entries(),
            contains: e => attached.has(e),
        },
        update_toplevel(ext, fork, monitor, smartGaps) {
            updateToplevelCalls.push([fork.entity, monitor, smartGaps, fork.area.clone()]);
        },
        destroy() {
            trace.push('tiler.destroy');
        },
    };

    const owner = {
        events_enabled: true,
        event_generation: 0,
        ignore_display_update: false,
        workareas_request: null,
        display_transition: null,
        displays_updating: null,
        gap_outer: 8,
        auto_tiler: initialTiler,
        displays: [
            0,
            new Map([
                [0, { area: new Rectangle([0, 0, 1920, 1080]), ws: new Rectangle([0, 28, 1920, 1052]) }],
                [1, { area: new Rectangle([1920, 0, 1920, 1080]), ws: new Rectangle([1920, 0, 1920, 1080]) }],
            ]),
        ],
        settings: {
            smart_gaps: () => env.smartGaps,
            set_edge_tiling() {},
            set_tile_by_default() {},
            active_hint: () => false,
        },
        button: { icon: {} },
        button_gio_icon_auto_off: 'off',
        allows_window_io() { return this.events_enabled; },
        windows: {
            get: e => windows.get(String(e)) ?? null,
            iter: () => [...windows.values()].map(w => [w.entity, w]),
            values: () => windows.values(),
        },
        monitors: {
            with(e, fn) {
                const mon = monitorStore.get(String(e));
                if (mon) fn(mon);
            },
            insert(e, val) {
                monitorStore.set(String(e), val);
            },
        },
        size_signals_block(win) { blockedTags.add(String(win.entity)); },
        size_signals_unblock(win) { blockedTags.delete(String(win.entity)); },
        monitor_work_area(index) {
            const rect = env.workAreas.get(index);
            return rect ? new Rectangle(rect) : new Rectangle([0, 0, 0, 0]);
        },
        find_unused_workspace(monitor) {
            env.nextUnusedHook?.(monitor);
            return [nextWorkspace++, null];
        },
        unregister_storage() { trace.push('unregister_storage'); },
        hide_all_borders() {},
        show_border_on_focused() {},
        stop_config_io() { trace.push('config'); },
        first_frames: { stop() { trace.push('frames'); } },
        register_fn(callback) { queue.push(callback); },
    };

    owner.extension_timers = new ExtensionTimers(
        backend,
        () => owner.events_enabled,
        () => owner.event_generation,
        error => errors.push(error),
    );

    const global = {
        display: {
            get_primary_monitor: () => env.primary,
            get_n_monitors: () => env.monitors.length,
            get_monitor_geometry(i) {
                const m = env.monitors[i];
                if (!m) return null;
                return new Rectangle([m.x, m.y, env.ready ? m.width : 0, m.height]);
            },
        },
    };
    const layoutManager = { get monitors() { return env.monitors; } };
    const sessionMode = { get isLocked() { return env.locked; } };

    const code = [
        eraseExtension(extractMethod(extensionSource, 'update_display_configuration')),
        eraseExtension(extractMethod(extensionSource, 'stop_window_io')),
        eraseExtension(extractMethod(extensionSource, 'auto_tile_off')),
    ].join(',\n');

    const methods = new Function('GLib', 'global', 'layoutManager', 'sessionMode', 'Rect', 'utils', 'exec', 'node', 'indicator',
        `return ({ ${code} });`)(
        { PRIORITY_DEFAULT: 0, timeout_add: (...args) => backend.add(...args), source_remove: id => backend.remove(id) },
        global,
        layoutManager,
        sessionMode,
        { Rectangle },
        { map_eq: () => false },
        { OnceExecutor: class { start() { throw new Error('legacy OnceExecutor should not be used'); } } },
        { NodeKind: { WINDOW: 2 } },
        null,
    );

    owner.update_display_configuration = methods.update_display_configuration;
    owner.stop_window_io = methods.stop_window_io;
    owner.auto_tile_off = methods.auto_tile_off;

    function addForkWithWindow(forkEntity, winEntity, monitor, workspace = 0, options = {}) {
        const win = createWindow(winEntity, options.actualMonitor ?? monitor, workspace, options);
        windows.set(String(winEntity), win);
        monitorStore.set(String(winEntity), [monitor, workspace]);
        attached.set(winEntity, forkEntity);
        const fork = createFork(forkEntity, monitor, workspace, [{ inner: { kind: 2, entity: winEntity } }], options);
        fork.migrate = forkProto.migrate;
        forks.set(forkEntity, fork);
        stringReps.set(forkEntity, `fork-${forkEntity[0]}`);
        toplevel.set(`fork-${forkEntity[0]}`, [forkEntity, [monitor, workspace]]);
        return { fork, win };
    }

    function tick(id) {
        const entry = sources.get(id);
        assert.ok(entry, `missing source ${id}`);
        const keep = entry.callback();
        if (!keep && sources.get(id) === entry) sources.delete(id);
        return keep;
    }

    function byDelay(delay) {
        return [...sources].find(([, entry]) => entry.delay === delay)?.[0];
    }

    return {
        owner, env, sources, removed, queue, errors, trace, blockedTags,
        forks, stacks, windows, monitorStore, toplevel, stringReps,
        arrangeCalls, updateToplevelCalls, createForest, forkProto,
        addForkWithWindow, tick, byDelay,
        settlingId: () => byDelay(2000),
        migrationId: () => byDelay(500),
        update(workareasOnly = false) { owner.update_display_configuration(workareasOnly); },
        stop() { owner.events_enabled = false; owner.event_generation++; owner.stop_window_io(); },
        start() { owner.events_enabled = true; },
        reuse(id) { reused = id; },
    };
}

test('2s settling schedules managed 500ms migrations and finishes with update_tiling', () => {
    const f = fixture();
    const a = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });
    const b = f.addForkWithWindow([2, 0], [11, 0], 1, 1, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);

    const sId = f.settlingId();
    assert.ok(sId);
    assert.equal(f.sources.size, 1);
    assert.equal(a.win.reassignment, false);
    assert.equal(b.win.reassignment, false);

    assert.equal(f.tick(sId), false);
    assert.equal(a.win.reassignment, true);
    assert.equal(b.win.reassignment, true);
    // Fork coordinates are not mutated before fork.migrate actually runs.
    assert.equal(a.fork.monitor, 1);
    assert.equal(b.fork.monitor, 1);

    const mId = f.migrationId();
    assert.ok(mId);
    assert.equal(f.tick(mId), true);
    assert.equal(a.fork.monitor, 0);
    assert.equal(a.fork.workspace, 0);
    assert.equal(a.win.reassignment, false);
    assert.equal(b.win.reassignment, true);
    assert.equal(f.updateToplevelCalls.length, 0);

    assert.equal(f.tick(mId), true);
    assert.equal(b.fork.monitor, 0);
    assert.equal(b.fork.workspace, 1);
    assert.equal(b.win.reassignment, false);

    // Final 500ms tick runs update_tiling and releases all state.
    assert.equal(f.tick(mId), false);
    assert.equal(f.sources.size, 0);
    assert.equal(f.owner.extension_timers.size, 0);
    assert.equal(f.owner.display_transition, null);
    assert.equal(f.updateToplevelCalls.length, 2);
});

test('workareas-changed during 2s settling preserves original baseline and updates geometry', () => {
    const f = fixture();
    const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    const oldId = f.settlingId();
    const oldCb = f.sources.get(oldId).callback;

    // Workarea changes on remaining monitor 0 during 2s wait.
    f.env.workAreas.set(0, [0, 48, 1920, 1032]);
    f.update(true);

    const newId = f.settlingId();
    assert.notEqual(newId, oldId);
    assert.equal(oldCb(), false);
    assert.equal(f.tick(newId), false);

    const mId = f.migrationId();
    assert.ok(mId);
    f.tick(mId);
    assert.equal(fork.monitor, 0);
    assert.equal(fork.measured.y, 48 + f.owner.gap_outer);
    assert.equal(fork.measured.height, 1032 - f.owner.gap_outer * 2);
    assert.equal(win.reassignment, false);
});

test('temporary disconnect and reconnect within 2s cancels settling and tiles directly', () => {
    const f = fixture();
    const { fork } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    const sId = f.settlingId();
    const captured = f.sources.get(sId).callback;

    // Monitor 1 returns before 2s expires.
    f.env.monitors = [
        { index: 0, x: 0, y: 0, width: 1920, height: 1080 },
        { index: 1, x: 1920, y: 0, width: 1920, height: 1080 },
    ];
    f.update(false);

    assert.equal(f.sources.size, 0);
    assert.equal(f.owner.display_transition, null);
    assert.equal(captured(), false);
    assert.equal(fork.monitor, 1);
    assert.equal(f.updateToplevelCalls.length, 1);
});

test('replacing a monitor with a different monitor ID of the same count triggers migration', () => {
    const f = fixture();
    const { fork } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 2 });

    // Monitor 1 removed, monitor 2 added (same size 2, different keys).
    f.env.monitors = [
        { index: 0, x: 0, y: 0, width: 1920, height: 1080 },
        { index: 2, x: 3840, y: 0, width: 1920, height: 1080 },
    ];
    f.update(false);

    const sId = f.settlingId();
    assert.ok(sId);
    f.tick(sId);
    f.tick(f.migrationId());
    assert.equal(fork.monitor, 2);
});

test('workareas-changed during active migration preserves queue and feeds fresh workarea to remaining forks', () => {
    const f = fixture();
    const a = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });
    const b = f.addForkWithWindow([2, 0], [11, 0], 1, 1, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());

    const mId = f.migrationId();
    assert.equal(f.tick(mId), true);
    assert.equal(a.fork.monitor, 0);

    // Workarea changes while B is still waiting in the migration queue.
    f.env.workAreas.set(0, [0, 64, 1920, 1016]);
    f.update(true);

    assert.equal(f.sources.has(mId), true);
    assert.equal(f.tick(mId), true);
    assert.equal(b.fork.monitor, 0);
    assert.equal(b.fork.measured.y, 64 + f.owner.gap_outer);
    assert.equal(b.fork.measured.height, 1016 - f.owner.gap_outer * 2);

    assert.equal(f.tick(mId), false);
    assert.equal(f.updateToplevelCalls.length, 2);
});

test('topology change during partial migration aborts remainder, cleans reassignment, and resettles remaining forks', () => {
    const f = fixture();
    const a = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });
    const b = f.addForkWithWindow([2, 0], [11, 0], 1, 1, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());

    const oldMigrationId = f.migrationId();
    const oldMigrationCb = f.sources.get(oldMigrationId).callback;
    assert.equal(f.tick(oldMigrationId), true);
    assert.equal(a.fork.monitor, 0);
    assert.equal(b.fork.monitor, 1);
    assert.equal(b.win.reassignment, true);

    // Monitor 2 plugs in before B migrates; Mutter places B's window on monitor 2.
    b.win._monitor = 2;
    f.env.monitors = [
        { index: 0, x: 0, y: 0, width: 1920, height: 1080 },
        { index: 2, x: 3840, y: 0, width: 1920, height: 1080 },
    ];
    f.update(false);

    assert.equal(b.win.reassignment, false);
    assert.equal(oldMigrationCb(), false);
    assert.equal(b.fork.monitor, 1);

    const newSettling = f.settlingId();
    assert.ok(newSettling);
    f.tick(newSettling);
    const newMigration = f.migrationId();
    f.tick(newMigration);
    f.tick(newMigration);
    assert.equal(b.fork.monitor, 2);
    assert.equal(b.win.reassignment, false);
});

test('stop_window_io cancels settling and migration, clears reassignment, and revokes across restart', () => {
    const f = fixture();
    const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());
    assert.equal(win.reassignment, true);

    const mId = f.migrationId();
    const captured = f.sources.get(mId).callback;
    f.stop();
    f.start();

    assert.equal(f.sources.size, 0);
    assert.equal(win.reassignment, false);
    assert.equal(captured(), false);
    assert.equal(fork.monitor, 1);
    assert.equal(f.updateToplevelCalls.length, 0);
});

test('auto_tile_off cancels pending display timers and cleans up reassignment flags', () => {
    const f = fixture();
    const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());
    assert.equal(win.reassignment, true);

    f.owner.auto_tile_off();
    assert.equal(f.sources.size, 0);
    assert.equal(win.reassignment, false);
    assert.equal(f.owner.auto_tiler, null);
    assert.equal(fork.monitor, 1);
});

test('AutoTiler and forest replacement invalidate pending migration and clean reassignment', () => {
    for (const replace of ['tiler', 'forest']) {
        const f = fixture();
        const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

        f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
        f.update(false);
        f.tick(f.settlingId());
        assert.equal(win.reassignment, true);

        const mId = f.migrationId();
        if (replace === 'tiler') {
            f.owner.auto_tiler = { forest: f.createForest(), update_toplevel() {} };
        } else {
            f.owner.auto_tiler.forest = f.createForest();
        }

        assert.equal(f.tick(mId), false);
        assert.equal(f.sources.size, 0);
        assert.equal(win.reassignment, false);
        assert.equal(fork.monitor, 1);
        assert.equal(f.updateToplevelCalls.length, 0);
    }
});

test('stale or detached fork in migration queue is skipped safely and cleans reassignment', () => {
    const f = fixture();
    const a = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });
    const b = f.addForkWithWindow([2, 0], [11, 0], 1, 1, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());

    // Remove A from forest before migration tick runs.
    f.forks.delete(a.fork.entity);
    const mId = f.migrationId();
    assert.equal(f.tick(mId), true);
    assert.equal(a.fork.monitor, 1);
    assert.equal(a.win.reassignment, false);
    assert.equal(b.fork.monitor, 0);
    assert.equal(b.win.reassignment, false);
    assert.equal(f.tick(mId), false);
    assert.equal(f.updateToplevelCalls.length, 1);
});

test('lock during settling restores baseline so unlock still detects and migrates the change', () => {
    const f = fixture();
    const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    assert.ok(f.settlingId());

    f.env.locked = true;
    f.update(false);
    assert.equal(f.sources.size, 0);
    assert.equal(f.owner.displays[1].has(1), true);

    f.env.locked = false;
    f.update(true);
    const sId = f.settlingId();
    assert.ok(sId);
    f.tick(sId);
    f.tick(f.migrationId());
    assert.equal(fork.monitor, 0);
    assert.equal(win.reassignment, false);
});

test('zero monitors during active migration cancel it and clean reassignment', () => {
    const f = fixture();
    const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());
    assert.equal(win.reassignment, true);

    f.env.monitors = [];
    f.update(false);
    assert.equal(f.sources.size, 0);
    assert.equal(win.reassignment, false);
    assert.equal(fork.monitor, 1);
});

test('reentrant auto_tile_off inside find_unused_workspace stops before migrating or setting ratio', () => {
    const f = fixture();
    const a = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });
    const b = f.addForkWithWindow([2, 0], [11, 0], 1, 1, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());
    const mId = f.migrationId();
    assert.equal(f.tick(mId), true);

    f.env.nextUnusedHook = () => f.owner.auto_tile_off();
    assert.equal(f.tick(mId), false);
    assert.equal(b.fork.monitor, 1);
    assert.equal(b.fork.ratios.length, 0);
    assert.equal(b.win.reassignment, false);
    assert.equal(f.sources.size, 0);
});

test('numeric source ID reuse cannot let an old settling callback cancel a newer transition', () => {
    const f = fixture();
    const { fork } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, { actualMonitor: 0 });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    const id = f.settlingId();
    const oldCb = f.sources.get(id).callback;

    f.stop();
    f.start();
    f.reuse(id);
    f.owner.displays = [0, new Map([
        [0, { area: new Rectangle([0, 0, 1920, 1080]), ws: new Rectangle([0, 28, 1920, 1052]) }],
        [1, { area: new Rectangle([1920, 0, 1920, 1080]), ws: new Rectangle([1920, 0, 1920, 1080]) }],
    ])];
    f.update(false);

    assert.equal(oldCb(), false);
    assert.equal(fork.monitor, 1);
    assert.equal(f.sources.has(id), true);
    assert.equal(f.settlingId(), id);
    f.tick(id);
    f.tick(f.migrationId());
    assert.equal(fork.monitor, 0);
});

test('Fork.migrate unblocks Tags.Blocked and clears reassignment on move or measure failure', () => {
    for (const mode of ['throwOnMove', 'throwOnMeasure']) {
        const f = fixture();
        const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, {
            actualMonitor: 0,
            [mode]: true,
        });

        f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
        f.update(false);
        f.tick(f.settlingId());
        assert.equal(win.reassignment, true);

        const mId = f.migrationId();
        assert.equal(f.tick(mId), false);
        assert.equal(f.errors.length, 1);
        assert.equal(f.blockedTags.has(String(win.entity)), false);
        assert.equal(win.reassignment, false);
        assert.equal(f.sources.size, 0);
        assert.equal(f.owner.display_transition, null);
        assert.equal(fork.ratios.length, 0);
    }
});

test('Fork.migrate clones target area and guards stale forest, stack lookup, and missing string_rep', () => {
    const f = fixture();
    const stackWin = createWindow([12, 0], 1, 0);
    stackWin.reassignment = true;
    f.windows.set(String(stackWin.entity), stackWin);
    const deadWin = createWindow([13, 0], 1, 0, { actor: false });
    deadWin.reassignment = true;
    f.windows.set(String(deadWin.entity), deadWin);

    const stack = { workspace: 0 };
    f.stacks.set(7, stack);

    const fork = createFork([3, 0], 1, 0, [
        { inner: { kind: 2, entity: deadWin.entity } },
        { inner: { kind: 3, idx: 7, entities: [stackWin.entity] } },
    ]);
    fork.migrate = f.forkProto.migrate;
    f.forks.set(fork.entity, fork);

    // 1. Stale forest reference is rejected without mutating stack or fork.
    const staleForest = f.createForest();
    const sharedArea = new Rectangle([0, 28, 1920, 1052]);
    fork.migrate(f.owner, staleForest, sharedArea, 0, 2);
    assert.equal(fork.monitor, 1);
    assert.equal(stack.workspace, 0);

    // 2. Valid forest runs without mutating sharedArea, avoids undefined string_rep key,
    // skips dead actor move, and updates stack + stack window reassignment.
    fork.migrate(f.owner, f.auto_tiler?.forest ?? f.owner.auto_tiler.forest, sharedArea, 0, 2);
    assert.equal(sharedArea.x, 0);
    assert.equal(sharedArea.y, 28);
    assert.equal(sharedArea.width, 1920);
    assert.equal(sharedArea.height, 1052);
    assert.equal(f.toplevel.has(undefined), false);
    assert.equal(stack.workspace, 2);
    assert.equal(deadWin.moves.length, 0);
    assert.equal(deadWin.reassignment, false);
    assert.equal(stackWin.moves.length, 1);
    assert.equal(stackWin.reassignment, false);
    assert.equal(f.blockedTags.size, 0);
});

test('stop_window_io cancels 2s settling and keeps empty migration update_tiling guarded', () => {
    const f = fixture();
    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    const sId = f.settlingId();
    const sCb = f.sources.get(sId).callback;
    f.stop();
    f.start();
    assert.equal(f.sources.size, 0);
    assert.equal(sCb(), false);

    // Empty migrations still run async update_tiling after 500ms when active.
    f.owner.displays = [0, new Map([
        [0, { area: new Rectangle([0, 0, 1920, 1080]), ws: new Rectangle([0, 28, 1920, 1052]) }],
        [1, { area: new Rectangle([1920, 0, 1920, 1080]), ws: new Rectangle([1920, 0, 1920, 1080]) }],
    ])];
    f.forks.clear();
    f.update(false);
    f.tick(f.settlingId());
    const mId = f.migrationId();
    assert.ok(mId);
    assert.equal(f.tick(mId), false);
    assert.equal(f.owner.display_transition, null);
    assert.equal(f.sources.size, 0);
});

test('reentrant stop inside fork.migrate aborts before set_ratio and completion', () => {
    const f = fixture();
    const { fork, win } = f.addForkWithWindow([1, 0], [10, 0], 1, 0, {
        actualMonitor: 0,
        onMove: () => f.stop(),
    });

    f.env.monitors = [{ index: 0, x: 0, y: 0, width: 1920, height: 1080 }];
    f.update(false);
    f.tick(f.settlingId());
    const mId = f.migrationId();
    assert.equal(f.tick(mId), false);
    assert.equal(fork.ratios.length, 0);
    assert.equal(win.reassignment, false);
    assert.equal(f.blockedTags.size, 0);
    assert.equal(f.sources.size, 0);
    assert.equal(f.updateToplevelCalls.length, 0);
});
