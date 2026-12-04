import * as Config from './config.js';
import * as Forest from './forest.js';
import * as Ecs from './ecs.js';
import * as Events from './events.js';
import * as Focus from './focus.js';
import * as Geom from './geom.js';
import * as GrabOp from './grab_op.js';
import * as Keybindings from './keybindings.js';
import * as Lib from './lib.js';
import * as log from './log.js';
import * as PanelSettings from './panel_settings.js';
import * as Rect from './rectangle.js';
import * as Settings from './settings.js';
import * as Tiling from './tiling.js';
import * as Window from './window.js';
import * as auto_tiler from './auto_tiler.js';
import * as node from './node.js';
import * as utils from './utils.js';
import * as Executor from './executor.js';
import { ExtensionTimers } from './extension_timers.js';
import { FirstFrames } from './first_frames.js';
import * as movement from './movement.js';
import * as stack from './stack.js';
import * as add_exception from './dialog_add_exception.js';
import * as dbus_service from './dbus_service.js';
import * as scheduler from './scheduler.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import type { Entity } from './ecs.js';
import type { ExtEvent } from './events.js';
import { Rectangle } from './rectangle.js';
import type { Indicator } from './panel_settings.js';

import { Fork } from './fork.js';

const display = global.display;
const wim = global.window_manager;
const wom = global.workspace_manager;

const Movement = movement.Movement;

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
// Import Mtk for GNOME 43+ (where Meta.Rectangle was moved to Mtk.Rectangle)
// On older GNOME versions where Mtk doesn't exist, we fall back to Meta
let Mtk: any;
try {
    Mtk = (await import('gi://Mtk')).default;
} catch (e) {
    Mtk = null;
}
const { GlobalEvent, WindowEvent } = Events;
const { cursor_rect, is_keyboard_op, is_resize_op, is_move_op } = Lib;
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
const {
    layoutManager,
    loadTheme,
    overview,
    panel,
    setThemeStylesheet,
    screenShield,
    sessionMode,
    windowAttentionHandler,
} = Main;
import { ScreenShield } from 'resource:///org/gnome/shell/ui/screenShield.js';
import {
    // AppSwitcher,
    // AppIcon,
    WindowSwitcherPopup,
} from 'resource:///org/gnome/shell/ui/altTab.js';
// import { SwitcherList } from 'resource:///org/gnome/shell/ui/switcherPopup.js';
import { Workspace } from 'resource:///org/gnome/shell/ui/workspace.js';
import { WorkspaceThumbnail } from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import { WindowPreview } from 'resource:///org/gnome/shell/ui/windowPreview.js';
import { PACKAGE_VERSION } from 'resource:///org/gnome/shell/misc/config.js';
import * as Tags from './tags.js';
import { get_current_path } from './paths.js';

const STYLESHEET_PATHS = ['light', 'dark', 'highcontrast'].map(stylesheet_path);
const STYLESHEETS = STYLESHEET_PATHS.map((path) => Gio.File.new_for_path(path));
const GNOME_VERSION = PACKAGE_VERSION;

enum Style {
    Light,
    Dark,
    HighContrast,
}

interface Display {
    area: Rectangle;
    ws: Rectangle;
}

interface DisplayTransition {
    phase: 'settling' | 'migrating';
    baseline: [number, Map<number, Display>];
    reassigned: Set<Window.ShellWindow>;
}

interface Monitor extends Rectangular {
    index: number;
}

interface Injection {
    object: any;
    method: string;
    func: any;
}

export class Ext extends Ecs.System<ExtEvent> {
    /** Mechanism for managing keybindings */
    keybindings: Keybindings.Keybindings = new Keybindings.Keybindings(this);

    /** Manage interactions with GSettings */
    settings: Settings.ExtensionSettings = new Settings.ExtensionSettings();

    // Widgets

    /** An overlay which shows a preview of where a window will be moved */
    overlay: St.Widget = new St.BoxLayout({ style_class: 'pop-shell-overlay', visible: false });

    ext: any;

    /** DBus */
    dbus: dbus_service.Service = new dbus_service.Service();

    // State

    /** Animate window movements */
    animate_windows: boolean = true;

    button: any = null;
    button_gio_icon_auto_on: any = null;
    button_gio_icon_auto_off: any = null;

    conf: Config.Config = new Config.Config();

    conf_watch: null | [any, SignalID] = null;

    /** Column sizes in snap-to-grid */
    column_size: number = 32;

    /** The currently-loaded theme variant */
    current_style: Style = Style.Dark;

    /** Active display settling or migration state */
    private display_transition: DisplayTransition | null = null;

    /** Row size in snap-to-grid */
    row_size: number = 32;

    /** The known display configuration, for tracking monitor removals and changes */
    displays: [number, Map<number, Display>] = [global.display.get_primary_monitor(), new Map()];

    /** The current scaling factor in GNOME Shell */
    dpi: number = St.ThemeContext.get_for_stage(global.stage).scale_factor;

    drag_signal: null | SignalID = null;

    /** If set, the user is currently selecting a window to add to floating exceptions */
    exception_selecting: boolean = false;

    /** The number of pixels between windows */
    gap_inner: number = 0;

    /** Exactly half of the value of the inner gap */
    gap_inner_half: number = 0;

    /** Previously-set value of the inner gap */
    gap_inner_prev: number = 0;

    /** The number of pixels around a display's work area */
    gap_outer: number = 0;

    /** Previously-set value of the outer gap */
    gap_outer_prev: number = 0;

    /** Information about a current possible grab operation */
    grab_op: GrabOp.GrabOp | null = null;

    /** A display config update is triggered on a workspace addition */
    ignore_display_update: boolean = false;

    /** Functions replaced in GNOME */
    injections: Array<Injection> = new Array();

    /** The window that was focused before the last window */
    private prev_focused: [null | Entity, null | Entity] = [null, null];

    /** Initially set to true when the extension is initializing */
    init: boolean = true;

    was_locked: boolean = false;

    /** Set when a window is being moved by the mouse */
    moved_by_mouse: boolean = false;

    private workareas_request: object | null = null;

    /** Record of misc. global objects and their attached signals */
    private signals: Map<GObject.Object, Array<SignalID>> = new Map();

    /** Stores windows that were focused on a workspace */
    private workspace_active: Map<number, null | Entity> = new Map();

    // Entity-component associations

    /** Store for stable sequences of each registered window */
    ids: Ecs.Storage<number> = this.register_storage();

    /** Store for keeping track of which monitor + workspace a window is on */
    monitors: Ecs.Storage<[number, number]> = this.register_storage();

    /** Stores movements that have been queued */
    movements: Ecs.Storage<Rectangular> = this.register_storage();

    /** Store for names associated with windows */
    names: Ecs.Storage<string> = this.register_storage();

    /** Signal ID which handles size-changed signals */
    size_changed_signal: SignalID = 0;

    /** Store for size-changed signals attached to each window */
    size_signals: Ecs.Storage<SignalID[]> = this.register_storage();

    /** Set to true if a window is snapped to the grid */
    snapped: Ecs.Storage<boolean> = this.register_storage();

    /** Primary storage for the window entities, containing the actual window */
    windows: Ecs.Storage<Window.ShellWindow> = this.register_storage();

    /** Signals which have been registered for each window */
    window_signals: Ecs.Storage<Array<SignalID>> = this.register_storage();

    // Systems

    /** Manages automatic tiling behaviors in the shell */
    auto_tiler: auto_tiler.AutoTiler | null = null;

    /** Performs focus selections */
    focus_selector: Focus.FocusSelector = new Focus.FocusSelector();

    /** Calculates window placements when tiling and focus-switching */
    tiler: Tiling.Tiler = new Tiling.Tiler(this);

    private event_executor: Executor.GLibExecutor<ExtEvent>;
    private events_enabled: boolean = true;
    private event_generation: number = 0;
    private idle_sources: Map<SignalID, object> = new Map();
    private first_frames = new FirstFrames({
        add: (priority, delay, callback) => GLib.timeout_add(priority, delay, callback),
        remove: source => { GLib.source_remove(source); },
    }, () => this.events_enabled, () => this.event_generation, why => {
        try { log.log(`First-frame callback failed: ${why}`); } catch (_) { }
    });
    private extension_timers = new ExtensionTimers({
        add: (priority, delay, callback) => GLib.timeout_add(priority, delay, callback),
        remove: source => { GLib.source_remove(source); },
    }, () => this.events_enabled, () => this.event_generation, why => {
        try { log.log(`Extension timer failed: ${why}`); } catch (_) { }
    });
    private exception_ipc: utils.AsyncIPC | null = null;
    private exception_generation: number = 0;
    private exception_select_timer: SignalID | null = null;
    private exception_reload_tokens: Set<any> = new Set();
    private config_requests: Set<any> = new Set();
    private config_generation: number = 0;

    constructor() {
        const executor = new Executor.GLibExecutor<ExtEvent>();
        super(executor);
        this.event_executor = executor;

        this.load_settings();
        this.reload_theme();

        this.dbus.FocusUp = () => this.focus_up();
        this.dbus.FocusDown = () => this.focus_down();
        this.dbus.FocusLeft = () => this.focus_left();
        this.dbus.FocusRight = () => this.focus_right();

        this.dbus.WindowFocus = (window: [number, number]) => {
            const target_window = this.windows.get(window);
            if (target_window) {
                target_window.activate();
                this.on_focused(target_window);
            }
        };

        this.dbus.WindowList = (): Array<[[number, number], string, string, string]> => {
            const wins = new Array();

            for (const window of this.tab_list(Meta.TabList.NORMAL, null)) {
                const string = window.window_app.get_id();
                wins.push([window.entity, window.title(), window.name(this), string ? string : '']);
            }

            return wins;
        };

        this.dbus.WindowQuit = (win: [number, number]) => {
            this.windows.get(win)?.meta.delete(global.get_current_time());
        };
    }

    // System interface

    /** Resume event registration when reusing this instance after disable. */
    start_events() {
        this.events_enabled = true;
    }

    /** Reject late registrations before removing the current mainloop source. */
    stop_events() {
        this.events_enabled = false;
        this.event_generation += 1;
        this.event_executor.stop();
        const sources = Array.from(this.idle_sources.keys());
        this.idle_sources.clear();
        for (const source of sources) {
            try { GLib.source_remove(source); }
            catch (why) {
                try { log.log(`Could not remove idle source: ${why}`); } catch (_) { }
            }
        }
    }

    register(event: ExtEvent): void {
        if (this.events_enabled) super.register(event);
    }

    /** Registers a generic callback to be executed in the event loop. */
    register_fn(callback: () => void, name?: string) {
        this.register({ tag: 1, callback, name });
    }

    /** Executes an event on the system */
    run(event: ExtEvent) {
        switch (event.tag) {
            /** Callback Event */
            case 1:
                event.callback();
                break;

            /** Window Event */
            case 2:
                let win = event.window;

                /** Validate that the window's actor still exists. */
                if (!win.actor_exists()) return;

                if (event.kind.tag === 1) {
                    const { window } = event;

                    let movement = this.movements.remove(window.entity);
                    if (!movement) return;

                    let actor = window.meta.get_compositor_private();
                    if (!actor) {
                        this.auto_tiler?.detach_window(this, window.entity);
                        return;
                    }

                    actor.remove_all_transitions();
                    const { x, y, width, height } = movement;

                    window.meta.move_resize_frame(true, x, y, width, height);
                    window.meta.move_frame(true, x, y);

                    this.monitors.insert(window.entity, [win.meta.get_monitor(), win.workspace_id()]);

                    if (win.activate_after_move) {
                        win.activate_after_move = false;
                        win.activate();
                    }

                    return;
                }

                switch (event.kind.event) {
                    case WindowEvent.Maximize:
                        this.unset_grab_op();
                        this.on_maximize(win);
                        break;

                    case WindowEvent.Minimize:
                        this.unset_grab_op();
                        this.on_minimize(win);
                        break;

                    case WindowEvent.Size:
                        if (this.auto_tiler && !win.is_maximized() && !win.meta.is_fullscreen()) {
                            this.auto_tiler.reflow(this, win.entity);
                        }
                        break;

                    case WindowEvent.Workspace:
                        this.on_workspace_changed(win);
                        break;

                    case WindowEvent.Fullscreen:
                        if (this.auto_tiler) {
                            let attachment = this.auto_tiler.attached.get(win.entity);
                            if (attachment) {
                                if (!win.meta.is_fullscreen()) {
                                    let fork = this.auto_tiler.forest.forks.get(win.entity);
                                    if (fork) {
                                        this.auto_tiler.reflow(this, win.entity);
                                    }
                                    if (win.stack !== null) {
                                        this.auto_tiler.forest.stacks.get(win.stack)?.set_visible(true);
                                    }
                                } else {
                                    // not full screened
                                    if (win.stack !== null) {
                                        this.auto_tiler.forest.stacks.get(win.stack)?.set_visible(false);
                                    }
                                }
                            }
                        }

                        break;
                }

                break;

            /** Window Create Event */
            case 3:
                let actor = event.window.get_compositor_private();
                if (!actor) return;

                this.on_window_create(event.window, actor);
                break;

            /** Stateless global events */
            case 4:
                switch (event.event) {
                    case GlobalEvent.GtkShellChanged:
                        this.on_gtk_shell_changed();
                        break;

                    case GlobalEvent.GtkThemeChanged:
                        this.on_gtk_theme_change();
                        break;

                    case GlobalEvent.MonitorsChanged:
                        this.update_display_configuration(false);
                        break;

                    case GlobalEvent.OverviewShown:
                        this.on_overview_shown();
                        break;
                }

                break;
        }
    }

    allows_window_io(): boolean {
        return this.events_enabled;
    }

    /** Changes on every event-owner stop, including a rapid disable/reenable. */
    window_io_generation(): number {
        return this.event_generation;
    }

    refresh_window_decorations() {
        for (const window of this.windows.values()) window.update_decoration(this);
    }

    stop_window_io() {
        this.stop_config_io();
        this.extension_timers.stop();
        this.workareas_request = null;
        if (this.display_transition) {
            const transition = this.display_transition;
            this.display_transition = null;
            for (const window of transition.reassigned) window.reassignment = false;
            transition.reassigned.clear();
        }
        this.first_frames.stop();
        for (const window of this.windows.values()) {
            window.stop_ui_work();
            window.cancel_decoration();
        }
    }

    // Extension methods

    activate_window(window: Window.ShellWindow | null) {
        if (window) {
            window.activate();
        }
    }

    active_monitor(): number {
        return display.get_current_monitor();
    }

    active_window_list(): Array<Window.ShellWindow> {
        let workspace = wom.get_active_workspace();
        return this.tab_list(Meta.TabList.NORMAL_ALL, workspace);
    }

    active_workspace(): number {
        return wom.get_active_workspace_index();
    }

    actor_of(entity: Entity): null | Clutter.Actor {
        const window = this.windows.get(entity);
        return window ? window.meta.get_compositor_private() : null;
    }

    /// Connects a callback signal to a GObject, and records the signal.
    connect(object: GObject.Object, property: string, callback: (...args: any) => boolean | void): SignalID {
        const signal = object.connect(property, callback);
        const entry = this.signals.get(object);
        if (entry) {
            entry.push(signal);
        } else {
            this.signals.set(object, [signal]);
        }

        return signal;
    }

    connect_meta(win: Window.ShellWindow, signal: string, callback: (...args: any[]) => void): number {
        const id = win.meta.connect(signal, () => {
            if (win.actor_exists()) callback();
        });

        this.window_signals.get_or(win.entity, () => new Array()).push(id);

        return id;
    }

    connect_size_signal(win: Window.ShellWindow, signal: string, func: () => void): number {
        return this.connect_meta(win, signal, () => {
            if (!this.contains_tag(win.entity, Tags.Blocked)) func();
        });
    }

    connect_window(win: Window.ShellWindow) {
        const size_event = () => {
            this.extension_timers.schedule(win.meta, GLib.PRIORITY_LOW, 500, () => {
                this.register(Events.window_event(win, WindowEvent.Size));
                return false;
            }, () => this.windows.get(win.entity) === win && win.actor_exists());
        };

        this.connect_meta(win, 'workspace-changed', () => {
            this.register(Events.window_event(win, WindowEvent.Workspace));
        });

        this.size_signals.insert(win.entity, [
            this.connect_size_signal(win, 'size-changed', size_event),

            this.connect_size_signal(win, 'position-changed', size_event),

            this.connect_size_signal(win, 'notify::minimized', () => {
                this.register(Events.window_event(win, WindowEvent.Minimize));
            }),
        ]);
    }

    stop_config_io() {
        this.config_generation += 1;
        this.conf.invalidate_load();
        const requests = Array.from(this.config_requests);
        this.config_requests.clear();
        for (const request of requests) request.cancel();
    }

    private config_error(message: string): void {
        try { Main.notifyError('Pop Shell configuration', message); }
        catch (_) {
            try { log.log(message); } catch (_) { }
        }
    }

    private async reload_config_for_shell(valid: () => boolean = () => true,
        owner: Set<any> | null = null): Promise<void> {
        if (!this.events_enabled || !valid()) return;
        const generation = this.config_generation;
        const token = new Gio.Cancellable();
        const current = () => this.events_enabled && generation === this.config_generation && !token.is_cancelled() && valid();
        this.config_requests.add(token);
        owner?.add(token);
        try {
            const result = await this.conf.reload_async(token);
            if (!current()) return;
            if (result.tag === 1) {
                this.config_error(`Could not reload configuration: ${result.why}`);
            } else if (result.value) {
                this.tiling_config_reapply();
            }
        } catch (why) {
            if (current()) this.config_error(`Could not reload configuration: ${why}`);
        } finally {
            this.config_requests.delete(token);
            owner?.delete(token);
        }
    }

    private async save_window_exception(win: Window.ShellWindow, all_windows: boolean,
        generation: number): Promise<void> {
        if (!this.events_enabled || generation !== this.config_generation) return;
        const token = new Gio.Cancellable();
        const current = () => this.events_enabled && generation === this.config_generation && !token.is_cancelled();
        this.config_requests.add(token);
        try {
            let wmclass = win.meta.get_wm_class();
            if (all_windows && wmclass === '') wmclass = win.name(this);
            if (!wmclass) throw new Error('The selected window has no application class');
            const result = all_windows
                ? await this.conf.add_app_exception_async(wmclass, token)
                : await this.conf.add_window_exception_async(wmclass, win.title(), token);
            if (!current()) return;
            if (result.tag === 1) {
                const uncertain = result.persistence === 'unknown';
                this.config_error(uncertain
                    ? `The change may already have been saved. Reloading configuration. ${result.why}`
                    : `Could not save the exception: ${result.why}`);
                if (current() && uncertain) await this.reload_config_for_shell();
                return;
            }
            if (!result.value.applied) {
                const reloaded = await this.conf.reload_async(token);
                if (!current()) return;
                if (reloaded.tag === 1) {
                    this.config_error(`The save completed, but configuration could not be reloaded: ${reloaded.why}`);
                    return;
                }
                if (!reloaded.value) return;
            }
            this.tiling_config_reapply();
            this.exception_dialog();
        } catch (why) {
            if (current()) this.config_error(`Could not complete the exception change: ${why}`);
        } finally {
            this.config_requests.delete(token);
        }
    }

    exception_add(win: Window.ShellWindow) {
        if (!this.events_enabled) return;
        this.exception_selecting = false;
        const generation = this.config_generation;
        const current = () => this.events_enabled && generation === this.config_generation;
        let handled = false;
        const select = (all_windows: boolean) => {
            if (handled || !current()) return;
            handled = true;
            void this.save_window_exception(win, all_windows, generation);
        };
        const d = new add_exception.AddExceptionDialog(
            () => {
                if (handled || !current()) return;
                handled = true;
                this.exception_dialog();
            },
            () => select(true),
            () => select(false),
            () => {
                // Button actions close the modal immediately; do not race their save with a reload.
                if (!handled && current()) {
                    handled = true;
                    void this.reload_config_for_shell();
                }
            },
        );
        d.open();
    }

    stop_exception_dialog() {
        this.exception_generation += 1;
        for (const token of this.exception_reload_tokens) token.cancel();
        this.exception_reload_tokens.clear();
        const ipc = this.exception_ipc;
        this.exception_ipc = null;
        if (this.exception_select_timer !== null) {
            GLib.source_remove(this.exception_select_timer);
            this.exception_select_timer = null;
        }
        this.exception_selecting = false;
        ipc?.dispose();
    }

    exception_dialog() {
        if (!this.events_enabled || (this.exception_ipc && !this.exception_ipc.disposed)) return;
        this.stop_exception_dialog();
        const generation = this.exception_generation;
        const current = () => this.events_enabled && generation === this.exception_generation;
        const path = get_current_path() + '/floating_exceptions/main.js';
        const ipc = utils.async_process_ipc(['gjs', '--module', path]);
        if (!ipc) return;
        this.exception_ipc = ipc;
        ipc.read_lines((line: string) => {
            if (!current()) return false;
            switch (line.trim()) {
                case 'MODIFIED':
                case 'RELOAD':
                    this.register_fn(() => {
                        if (!current()) return;
                        void this.reload_config_for_shell(current, this.exception_reload_tokens);
                    });
                    break;
                case 'SELECT':
                    this.register_fn(() => {
                        if (current()) this.exception_select(generation);
                    });
                    return false;
            }
            return true;
        }, () => {
            if (this.exception_ipc === ipc) this.exception_ipc = null;
        });
    }

    exception_select(generation: number = this.exception_generation) {
        if (!this.events_enabled || generation !== this.exception_generation) return;
        if (this.exception_select_timer !== null) GLib.source_remove(this.exception_select_timer);
        const timer = GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
            if (this.exception_select_timer !== timer) return false;
            this.exception_select_timer = null;
            if (this.events_enabled && generation === this.exception_generation) {
                this.exception_selecting = true;
                overview.show();
            }
            return false;
        });
        this.exception_select_timer = timer;
    }

    exit_modes() {
        this.tiler.exit(this);
        this.overlay.visible = false;
    }

    find_monitor_to_retach(width: number, height: number): [number, Display] {
        if (!this.settings.workspaces_only_on_primary()) {
            for (const [index, display] of this.displays[1]) {
                if (display.area.width == width && display.area.height == height) {
                    return [index, display];
                }
            }
        }

        const primary = display.get_primary_monitor();
        return [primary, this.displays[1].get(primary) as Display];
    }

    find_unused_workspace(monitor: number): [number, any] {
        if (!this.auto_tiler) return [0, wom.get_workspace_by_index(0)];

        let id = 0;

        const tiled_windows = new Array<Window.ShellWindow>();

        for (const [window] of this.auto_tiler.attached.iter()) {
            if (!this.auto_tiler.attached.contains(window)) continue;

            const win = this.windows.get(window);

            if (win && !win.reassignment && win.meta.get_monitor() === monitor) tiled_windows.push(win);
        }

        cancel: while (true) {
            for (const window of tiled_windows) {
                if (window.workspace_id() === id) {
                    id += 1;
                    continue cancel;
                }
            }

            break;
        }

        let new_work;

        if (id + 1 === wom.get_n_workspaces()) {
            id += 1;
            new_work = wom.append_new_workspace(true, global.get_current_time());
        } else {
            new_work = wom.get_workspace_by_index(id);
        }

        return [id, new_work];
    }

    focus_left() {
        this.stack_select(
            (id, stack) => (id === 0 ? null : stack.tabs[id - 1].entity),
            () => this.activate_window(this.focus_selector.left(this, null)),
        );
    }

    focus_right() {
        this.stack_select(
            (id, stack) => (stack.tabs.length > id + 1 ? stack.tabs[id + 1].entity : null),
            () => this.activate_window(this.focus_selector.right(this, null)),
        );
    }

    focus_down() {
        this.activate_window(this.focus_selector.down(this, null));
    }

    focus_up() {
        this.activate_window(this.focus_selector.up(this, null));
    }

    /** Focuses the most recently used window on the adjacent display. */
    focus_monitor(direction: Meta.DisplayDirection) {
        const win = this.focus_window();
        if (!win) return;

        const monitor = Tiling.locate_monitor(win, direction);
        if (!monitor) return;

        const target = this.active_window_list().find(
            (candidate) => candidate.meta.get_monitor() === monitor[0] && !candidate.meta.minimized,
        );

        if (target) {
            this.activate_window(target);
        }
    }

    focus_window(): Window.ShellWindow | null {
        return this.get_window(display.get_focus_window());
    }

    stack_select(select: (id: number, stack: stack.Stack) => Entity | null, focus_shift: () => void) {
        const switched = this.stack_switch((stack: any) => {
            if (!stack) return false;

            const stack_con = this.auto_tiler?.forest.stacks.get(stack.idx);
            if (stack_con) {
                const id = stack_con.active_id;
                if (id !== -1) {
                    const next = select(id, stack_con);
                    if (next) {
                        stack_con.activate(next);
                        const window = this.windows.get(next);
                        if (window) {
                            window.activate();
                            return true;
                        }
                    }
                }
            }

            return false;
        });

        if (!switched) {
            focus_shift();
        }
    }

    stack_switch(apply: (stack: node.NodeStack) => boolean) {
        const window = this.focus_window();
        if (window) {
            if (this.auto_tiler) {
                const node = this.auto_tiler.find_stack(window.entity);
                return node ? apply(node[1].inner as node.NodeStack) : false;
            }
        }
    }

    /// Fetches the window component from the entity associated with the metacity window metadata.
    get_window(meta: Meta.Window | null): Window.ShellWindow | null {
        let entity = this.window_entity(meta);
        return entity ? this.windows.get(entity) : null;
    }

    inject(object: any, method: string, func: any) {
        const prev = object[method];
        this.injections.push({ object, method, func: prev });
        object[method] = func;
    }

    injections_add() {
        const screen_unlock_fn = ScreenShield.prototype['deactivate'];
        this.inject(ScreenShield.prototype, 'deactivate', (args: any) => {
            screen_unlock_fn.apply(screenShield, [args]);
            this.update_display_configuration(true);
        });
    }

    injections_remove() {
        for (const { object, method, func } of this.injections.splice(0)) {
            object[method] = func;
        }
    }

    load_settings() {
        this.set_gap_inner(this.settings.gap_inner());
        this.set_gap_outer(this.settings.gap_outer());
        this.gap_inner_prev = this.gap_inner;
        this.gap_outer_prev = this.gap_outer;

        this.column_size = this.settings.column_size() * this.dpi;
        this.row_size = this.settings.row_size() * this.dpi;
    }

    monitor_work_area(monitor: number): Rectangle {
        const meta = wom.get_active_workspace().get_work_area_for_monitor(monitor);

        return Rect.Rectangle.from_meta(meta as Rectangular);
    }

    monitor_area(monitor: number): Rectangle | null {
        const rect = global.display.get_monitor_geometry(monitor);
        return rect ? Rect.Rectangle.from_meta(rect as Rectangular) : null;
    }

    on_active_workspace_changed() {
        this.register_fn(() => {
            this.exit_modes();
            this.restack();

            const activate_window = (window: Window.ShellWindow) => {
                this.on_focused(window);
                window.activate(true);
                this.prev_focused = [null, window.entity];
            };

            const focused = this.focus_window();
            if (focused && focused.same_workspace()) {
                activate_window(focused);
                return;
            }

            // Activate the last-active window on workspace.
            const workspace_id = this.active_workspace();
            const active = this.workspace_active.get(workspace_id);
            if (active) {
                const window = this.windows.get(active);
                if (window && window.meta.get_workspace().index() == workspace_id && !window.meta.minimized) {
                    activate_window(window);
                    return;
                }
            }

            // If window was not found, activate the first window on workspace.
            const workspace = wom.get_workspace_by_index(workspace_id);
            if (workspace) {
                for (const win of workspace.list_windows()) {
                    const window = this.get_window(win);
                    if (window && !window.meta.minimized) {
                        activate_window(window);
                        return;
                    }
                }
            }
        });
    }

    on_destroy(win: Entity) {
        // Exit tiling adjustment mode on window destroy.
        if (this.tiler.window !== null && win == this.tiler.window) this.tiler.exit(this);

        const [prev_a, prev_b] = this.prev_focused;

        if (prev_a && Ecs.entity_eq(win, prev_a)) {
            this.prev_focused[0] = null;
        } else if (prev_b && Ecs.entity_eq(win, prev_b)) {
            this.prev_focused[1] = this.prev_focused[0];
            this.prev_focused[0] = null;
        }

        const window = this.windows.get(win);
        if (!window) return;

        const stack = window.stack;

        window.destroying = true;
        this.extension_timers.cancel(window.meta);
        window.stop_ui_work();
        window.cancel_decoration();

        // Disconnect all signals on this window
        this.window_signals.take_with(win, (signals) => {
            for (const signal of signals) {
                window.meta.disconnect(signal);
            }
        });

        if (this.auto_tiler) {
            const entity = this.auto_tiler.attached.get(win);
            if (entity) {
                const fork = this.auto_tiler.forest.forks.get(entity);
                if (fork?.right?.is_window(win)) {
                    const entity = fork.right.inner.kind === 3 ? fork.right.inner.entities[0] : fork.right.inner.entity;

                    this.windows.with(entity, (sibling) => sibling.activate());
                }
            }
        }

        if (this.auto_tiler) this.auto_tiler.detach_window(this, win);

        // If destroyed window belonged to a stack, ensure that the next window
        // to be focused is also a window in the same stack
        if (this.auto_tiler && stack !== null) {
            const stack_object = this.auto_tiler.forest.stacks.get(stack);
            const prev = this.prev_focused[1];
            if (stack_object && prev) {
                const prev_window = this.windows.get(prev);
                if (prev_window) {
                    if (prev_window.stack !== stack) {
                        stack_object.auto_activate();
                        this.prev_focused = [null, stack_object.active];
                        this.windows.get(stack_object.active)?.activate();
                    }
                }
            }
        }

        this.movements.remove(win);
        this.windows.remove(win);
        this.delete_entity(win);
    }

    on_display_move(_from_id: number, _to_id: number) {
        if (!this.auto_tiler) return;
    }

    /** Triggered when a window has been focused */
    on_focused(win: Window.ShellWindow) {
        this.workspace_active.set(this.active_workspace(), win.entity);
        scheduler.setForeground(win.meta);

        this.size_signals_unblock(win);

        if (this.exception_selecting) {
            this.exception_add(win);
        }

        // Track history of focused windows, but do not permit duplicates.
        if (this.prev_focused[1] !== win.entity) {
            this.prev_focused[0] = this.prev_focused[1];
            this.prev_focused[1] = win.entity;
        }

        // Update the active tab in the stack.
        if (null !== this.auto_tiler && null !== win.stack) {
            ext?.auto_tiler?.forest.stacks.get(win.stack)?.activate(win.entity);
        }

        this.unmaximize_workspace(win);

        this.show_border_on_focused();

        if (this.auto_tiler && win.is_tilable(this) && this.prev_focused[0] !== null) {
            let prev = this.windows.get(this.prev_focused[0]);
            let is_attached = this.auto_tiler.attached.contains(this.prev_focused[0]);

            if (
                prev &&
                prev !== win &&
                is_attached &&
                prev.actor_exists() &&
                prev.name(this) !== win.name(this) &&
                prev.workspace_id() === win.workspace_id()
            ) {
                if (prev.rect().contains(win.rect())) {
                    if (prev.is_maximized()) {
                        utils.unmaximize(prev.meta);
                    }
                } else if (prev.stack) {
                    utils.unmaximize(prev.meta);
                    this.auto_tiler.forest.stacks.get(prev.stack)?.restack();
                }
            }
        }

        if (this.conf.log_on_focus) {
            let msg =
                `focused Window(${win.entity}) {\n` +
                `  class: "${win.meta.get_wm_class()}",\n` +
                `  cmdline: ${win.cmdline()},\n` +
                `  monitor: ${win.meta.get_monitor()},\n` +
                `  name: ${win.name(this)},\n` +
                `  rect: ${win.rect().fmt()},\n` +
                `  workspace: ${win.workspace_id()},\n` +
                `  xid: ${win.xid()},\n` +
                `  stack: ${win.stack},\n`;

            if (this.auto_tiler) {
                msg += `  fork: (${this.auto_tiler.attached.get(win.entity)}),\n`;
            }

            log.debug(msg + '}');
        }
    }

    on_tile_attach(entity: Entity, window: Entity) {
        if (this.auto_tiler) {
            if (!this.auto_tiler.attached.contains(window)) {
                this.windows.with(window, (w) => {
                    if (w.prev_rect === null) {
                        w.prev_rect = w.meta.get_frame_rect();
                    }
                });
            }

            this.auto_tiler.attached.insert(window, entity);
        }
    }

    on_tile_detach(win: Entity) {
        if (!this.settings.untile_reset_windows()) return;
        this.windows.with(win, (window) => {
            if (window.prev_rect && !window.ignore_detach) {
                this.register(Events.window_move(this, window, window.prev_rect));
                window.prev_rect = null;
            }
        });
    }

    show_border_on_focused() {
        this.hide_all_borders();
        const focus = this.focus_window();
        if (focus) focus.show_border();
    }

    hide_all_borders() {
        for (const win of this.windows.values()) {
            win.hide_border();
        }
    }

    maximized_on_active_display(): boolean {
        const aws = this.workspace_id();
        for (const window of this.windows.values()) {
            if (!window.actor_exists()) continue;

            const wws = this.workspace_id(window);
            if (aws[0] === wws[0] && aws[1] === wws[1]) {
                if (window.is_maximized()) return true;
            }
        }

        return false;
    }

    on_gap_inner() {
        let current = this.settings.gap_inner();
        this.set_gap_inner(current);
        let prev_gap = this.gap_inner_prev / 4 / this.dpi;

        if (current != prev_gap) {
            this.update_inner_gap();
            Gio.Settings.sync();
        }
    }

    update_inner_gap() {
        if (this.auto_tiler) {
            for (const [entity] of this.auto_tiler.forest.toplevel.values()) {
                const fork = this.auto_tiler.forest.forks.get(entity);
                if (fork) {
                    this.auto_tiler.tile(this, fork, fork.area);
                }
            }
        } else {
            this.update_snapped();
        }
    }

    /** Unmaximize any maximized windows on the same workspace. */
    unmaximize_workspace(win: Window.ShellWindow) {
        if (this.auto_tiler) {
            let mon;
            let work;

            if (!win.is_tilable(this)) {
                return;
            }

            mon = win.meta.get_monitor();
            work = win.meta.get_workspace().index();

            for (const [, compare] of this.windows.iter()) {
                const is_same_space =
                    compare.meta.get_monitor() === mon && compare.meta.get_workspace().index() === work;

                if (
                    is_same_space &&
                    !this.contains_tag(compare.entity, Tags.Floating) &&
                    compare.is_maximized() &&
                    win.entity[0] !== compare.entity[0]
                ) {
                    utils.unmaximize(compare.meta);
                }
            }
        }
    }

    on_gap_outer() {
        let current = this.settings.gap_outer();
        this.set_gap_outer(current);

        let prev_gap = this.gap_outer_prev / 4 / this.dpi;
        let diff = current - prev_gap;

        if (diff != 0) {
            this.set_gap_outer(current);
            this.update_outer_gap(diff);

            Gio.Settings.sync();
        }
    }

    update_outer_gap(diff: number) {
        if (this.auto_tiler) {
            for (const [entity] of this.auto_tiler.forest.toplevel.values()) {
                const fork = this.auto_tiler.forest.forks.get(entity);

                if (fork) {
                    fork.area.array[0] += diff * 4;
                    fork.area.array[1] += diff * 4;
                    fork.area.array[2] -= diff * 8;
                    fork.area.array[3] -= diff * 8;

                    this.auto_tiler.tile(this, fork, fork.area);
                }
            }
        } else {
            this.update_snapped();
        }
    }

    /** Triggered when a grab operation has been ended */
    on_grab_end(meta: Meta.Window, op?: any) {
        let win = this.get_window(meta);

        if (win !== null) {
            win.grab = false;
        }

        if (null === win || !win.is_tilable(this)) {
            this.unset_grab_op();
            return;
        }

        this.on_grab_end_(win, op);
        this.unset_grab_op();
    }

    on_grab_end_(win: Window.ShellWindow, op?: any) {
        this.moved_by_mouse = true;
        this.size_signals_unblock(win);

        if (win.meta && win.meta.minimized) {
            this.on_minimize(win);
            return;
        }

        if (win.is_maximized()) {
            return;
        }

        const grab_op = this.grab_op;

        if (!win) {
            log.error('an entity was dropped, but there is no window');
            return;
        }

        if (this.auto_tiler && op === undefined) {
            let mon = this.monitors.get(win.entity);
            if (mon) {
                let rect = win.meta.get_work_area_for_monitor(mon[0]);
                if (rect && Rect.Rectangle.from_meta(rect).contains(cursor_rect())) {
                    this.auto_tiler.reflow(this, win.entity);
                } else {
                    this.auto_tiler.on_drop(this, win, true);
                }
            }

            return;
        }

        if (!(grab_op && Ecs.entity_eq(grab_op.entity, win.entity))) {
            log.error(`grabbed entity is not the same as the one that was dropped`);
            return;
        }

        if (this.auto_tiler) {
            let crect = win.rect();
            const rect = grab_op.rect;
            if (is_move_op(op)) {
                const cmon = win.meta.get_monitor();
                const prev_mon = this.monitors.get(win.entity);
                const mon_drop = prev_mon ? prev_mon[0] !== cmon : false;

                this.monitors.insert(win.entity, [win.meta.get_monitor(), win.workspace_id()]);

                if (rect.x != crect.x || rect.y != crect.y) {
                    if (rect.contains(cursor_rect())) {
                        if (this.auto_tiler.attached.contains(win.entity)) {
                            this.auto_tiler.on_drop(this, win, mon_drop);
                        } else {
                            this.auto_tiler.reflow(this, win.entity);
                        }
                    } else {
                        this.auto_tiler.on_drop(this, win, mon_drop);
                    }
                }
            } else {
                const fork_entity = this.auto_tiler.attached.get(win.entity);
                if (fork_entity) {
                    const forest = this.auto_tiler.forest;
                    const fork = forest.forks.get(fork_entity);
                    if (fork) {
                        if (win.stack) {
                            const tab_dimension = this.dpi * stack.TAB_HEIGHT;
                            crect.height += tab_dimension;
                            crect.y -= tab_dimension;
                        }

                        let top_level = forest.find_toplevel(this.workspace_id());
                        if (top_level) {
                            crect.clamp((forest.forks.get(top_level) as Fork).area);
                        }

                        const movement = grab_op.operation(crect);

                        if (this.movement_is_valid(win, movement)) {
                            forest.resize(this, fork_entity, fork, win.entity, movement, crect);
                            forest.arrange(this, fork.workspace);
                        } else {
                            forest.tile(this, fork, fork.area);
                        }
                    } else {
                        log.error(`no fork component found`);
                    }
                } else {
                    log.error(`no fork entity found`);
                }
            }
        } else if (this.settings.snap_to_grid()) {
            this.tiler.snap(this, win);
        }
    }

    previously_focused(active: Window.ShellWindow): null | Ecs.Entity {
        for (const id of [1, 0]) {
            const prev = this.prev_focused[id];
            if (prev && !Ecs.entity_eq(active.entity, prev)) {
                return prev;
            }
        }

        return null;
    }

    movement_is_valid(win: Window.ShellWindow, movement: movement.Movement) {
        if ((movement & Movement.SHRINK) !== 0) {
            if ((movement & Movement.DOWN) !== 0) {
                const w = this.focus_selector.up(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.y + r.height > win.rect().y) return false;
            } else if ((movement & Movement.UP) !== 0) {
                const w = this.focus_selector.down(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.y + r.height < win.rect().y) return false;
            } else if ((movement & Movement.LEFT) !== 0) {
                const w = this.focus_selector.right(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.x + r.width < win.rect().x) return false;
            } else if ((movement & Movement.RIGHT) !== 0) {
                const w = this.focus_selector.left(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.x + r.width > win.rect().x) return false;
            }
        }

        return true;
    }

    workspace_window_move(win: Window.ShellWindow, prev_monitor: number, next_monitor: number) {
        const prev_area = win.meta.get_work_area_for_monitor(prev_monitor);
        const next_area = win.meta.get_work_area_for_monitor(next_monitor);

        if (prev_area && next_area) {
            // get the current window rect
            let rect = win.rect();

            // Scale the window so it keeps its relative size on the new monitor,
            // but clamp it to the new monitor's work area so it never overflows.
            let h_ratio: number = next_area.height / prev_area.height;
            let w_ratio: number = next_area.width / prev_area.width;

            rect.height = Math.min(next_area.height, Math.round(rect.height * h_ratio));
            rect.width = Math.min(next_area.width, Math.round(rect.width * w_ratio));

            if (next_area.x < prev_area.x) {
                rect.x = ((next_area.x + rect.x - prev_area.x) / prev_area.width) * next_area.width;
            } else if (next_area.x > prev_area.x) {
                rect.x = (rect.x / prev_area.width) * next_area.width + next_area.x;
            }

            if (next_area.y < prev_area.y) {
                rect.y = ((next_area.y + rect.y - prev_area.y) / prev_area.height) * next_area.height;
            } else if (next_area.y > prev_area.y) {
                rect.y = (rect.y / prev_area.height) * next_area.height + next_area.y;
            }

            // Keep the window fully inside the new monitor's work area.
            rect.x = Math.max(next_area.x, Math.min(rect.x, next_area.x + next_area.width - rect.width));
            rect.y = Math.max(next_area.y, Math.min(rect.y, next_area.y + next_area.height - rect.height));

            if (this.auto_tiler) {
                if (this.is_floating(win)) {
                    utils.unmaximize(win.meta);
                }

                this.register(Events.window_move(this, win, rect));
            } else {
                win.move(this, rect, () => { });
                if (rect.width == next_area.width && rect.height == next_area.height) {
                    win.meta.maximize(Meta.MaximizeFlags.BOTH);
                }
            }
        }
    }

    move_monitor(direction: Meta.DisplayDirection) {
        const win = this.focus_window();
        if (!win) return;

        const prev_monitor = win.meta.get_monitor();
        const next_monitor = Tiling.locate_monitor(win, direction);

        if (next_monitor !== null) {
            if (this.auto_tiler && !this.is_floating(win)) {
                win.ignore_detach = true;
                this.auto_tiler.detach_window(this, win.entity);
                this.auto_tiler.attach_to_workspace(this, win, [next_monitor[0], win.workspace_id()]);
            } else {
                const prev_area = win.meta.get_work_area_for_monitor(prev_monitor);
                const next_area = win.meta.get_work_area_for_monitor(next_monitor[0]);

                if (prev_area && next_area) {
                    let rect = win.rect();
                    const h_ratio = next_area.height / prev_area.height;
                    const w_ratio = next_area.width / prev_area.width;

                    rect.height = Math.round(rect.height * h_ratio);
                    rect.width = Math.round(rect.width * w_ratio);
                    rect.x = next_area.x + Math.round((rect.x - prev_area.x) * (next_area.width / prev_area.width));
                    rect.y = next_area.y + Math.round((rect.y - prev_area.y) * (next_area.height / prev_area.height));
                    rect.x = Math.max(next_area.x, Math.min(rect.x, next_area.x + next_area.width - rect.width));
                    rect.y = Math.max(next_area.y, Math.min(rect.y, next_area.y + next_area.height - rect.height));
                    rect.width = Math.min(rect.width, next_area.width);
                    rect.height = Math.min(rect.height, next_area.height);

                    win.move(this, rect, () => { });

                    if (rect.width === next_area.width && rect.height === next_area.height) {
                        win.meta.maximize(Meta.MaximizeFlags.BOTH);
                    }
                }
            }
        }

        win.activate_after_move = true;
    }

    /** Move the built-in display below or to the right of the primary display. */
    move_builtin_display(position: 'below' | 'right') {
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            null,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            null,
            (_source: any, result: any) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(result);

                    proxy.call(
                        'GetCurrentState',
                        new (GLib as any).Variant('()', []),
                        Gio.DBusCallFlags.NONE,
                        -1,
                        null,
                        (_p: any, res: any) => {
                            try {
                                const r = (proxy as any).call_finish(res);
                                const [serial, monitors, logical_monitors, properties] = r.deep_unpack();

                                let builtinConnector: string | null = null;
                                for (const m of monitors) {
                                    const props = m[2];
                                    const connector = m[0][0];
                                    const isBuiltin = props ? (props['is-builtin'] === true || (typeof props['is-builtin']?.unpack === 'function' && props['is-builtin'].unpack() === true)) : false;
                                    if (isBuiltin) {
                                        builtinConnector = connector;
                                        break;
                                    }
                                }
                                if (!builtinConnector) {
                                    for (const m of monitors) {
                                        const connector = (m[0][0] || '').toLowerCase();
                                        if (connector.startsWith('edp') || connector.startsWith('dsi') || connector.startsWith('lvds') || connector.startsWith('lcd')) {
                                            builtinConnector = m[0][0];
                                            break;
                                        }
                                    }
                                }
                                if (!builtinConnector) {
                                    (globalThis as any).log('move_builtin_display: no built-in display found');
                                    return;
                                }

                                const primaryIdx = logical_monitors.findIndex((lm: any) => lm[4] === true);
                                const builtinIdx = logical_monitors.findIndex((lm: any) => Array.isArray(lm[5]) && lm[5].some((m: any) => m[0] === builtinConnector));

                                if (primaryIdx < 0 || builtinIdx < 0 || builtinIdx === primaryIdx) {
                                    (globalThis as any).log('move_builtin_display: primary/built-in not found or is primary');
                                    return;
                                }

                                const primary = logical_monitors[primaryIdx];
                                const builtin = logical_monitors[builtinIdx];

                                const currentMode = (monitorTuple: any) => {
                                    const modes = monitorTuple[1];
                                    for (const mode of modes) {
                                        if (mode[6] && mode[6]['is-current']) return mode;
                                    }
                                    return modes[0];
                                };

                                const primaryMonitorTuple = monitors.find((m: any) => m[0][0] === primary[5][0][0]);
                                const builtinMonitorTuple = monitors.find((m: any) => m[0][0] === builtinConnector);

                                if (!primaryMonitorTuple || !builtinMonitorTuple) {
                                    (globalThis as any).log('move_builtin_display: monitor tuples not found');
                                    return;
                                }

                                const primaryMode = currentMode(primaryMonitorTuple);
                                const primaryScale = primary[2];
                                const primaryWidth = primaryMode[1] / primaryScale;
                                const primaryHeight = primaryMode[2] / primaryScale;

                                let newX = builtin[0];
                                let newY = builtin[1];

                                if (position === 'below') {
                                    newX = primary[0];
                                    newY = primary[1] + primaryHeight;
                                } else {
                                    newX = primary[0] + primaryWidth;
                                    newY = primary[1];
                                }

                                const configs = logical_monitors.map((lm: any, idx: number) => {
                                    let x = lm[0];
                                    let y = lm[1];
                                    if (idx === builtinIdx) {
                                        x = newX;
                                        y = newY;
                                    }

                                    const scale = lm[2];
                                    const transform = lm[3];
                                    const isPrimary = lm[4];
                                    const monitorList = lm[5];

                                    const monEntries = monitorList.map((m: any) => {
                                        const connector = m[0];
                                        const mon = monitors.find((mm: any) => mm[0][0] === connector);
                                        const mode = mon ? currentMode(mon) : null;
                                        const modeId = mode ? mode[0] : '';
                                        return [connector, modeId, {}];
                                    });

                                    return [x, y, scale, transform, isPrimary, monEntries];
                                });

                                proxy.call(
                                    'ApplyMonitorsConfig',
                                    new (GLib as any).Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 2, configs, properties]),
                                    Gio.DBusCallFlags.NONE,
                                    -1,
                                    null,
                                    (_p2: any, res2: any) => {
                                        try {
                                            (proxy as any).call_finish(res2);
                                            (globalThis as any).log('move_builtin_display: moved ' + builtinConnector + ' ' + position);
                                        } catch (e) {
                                            (globalThis as any).log('move_builtin_display: ApplyMonitorsConfig failed: ' + e);
                                        }
                                    }
                                );
                            } catch (e) {
                                (globalThis as any).log('move_builtin_display: GetCurrentState failed: ' + e);
                            }
                        }
                    );
                } catch (e) {
                    (globalThis as any).log('move_builtin_display: proxy creation failed: ' + e);
                }
            }
        );
    }

    move_builtin_display_below() {
        this.move_builtin_display('below');
    }

    move_builtin_display_right() {
        this.move_builtin_display('right');
    }

    /** Moves the focused window across workspaces and displays */

    move_workspace(direction: Meta.DisplayDirection) {
        const win = this.focus_window();
        if (!win) return;

        /** Move a window between workspaces */
        const workspace_move = (direction: Meta.MotionDirection) => {
            const ws = win.meta.get_workspace();
            let neighbor = ws.get_neighbor(direction);

            const last_window = (): boolean => {
                const last = wom.get_n_workspaces() - 2 === ws.index() && ws.n_windows === 1;
                return last;
            };

            /** Places window onto the nearest window of a given workspace */
            const place_on_nearest_window = (auto_tiler: auto_tiler.AutoTiler, ws: Meta.Workspace, monitor: number) => {
                const src = win.meta.get_frame_rect();

                auto_tiler.detach_window(this, win.entity);

                const index = ws.index();
                const coord: [number, number] = [src.x, src.y];

                let nearest_window = null;
                let nearest_distance = null;

                for (const [entity, window] of this.windows.iter()) {
                    const other_monitor = window.meta.get_monitor();
                    const other_index = window.meta.get_workspace().index();
                    if (
                        !this.contains_tag(entity, Tags.Floating) &&
                        other_monitor == monitor &&
                        other_index === index &&
                        !Ecs.entity_eq(win.entity, window.entity)
                    ) {
                        const other_rect = window.rect();
                        const other_coord: [number, number] = [other_rect.x, other_rect.y];
                        const distance = Geom.distance(coord, other_coord);
                        if (nearest_distance === null || nearest_distance > distance) {
                            nearest_window = window;
                            nearest_distance = distance;
                        }
                    }
                }

                if (nearest_window === null) {
                    auto_tiler.attach_to_workspace(this, win, [monitor, index]);
                } else {
                    auto_tiler.attach_to_window(this, nearest_window, win, { src }, false);
                }
            };

            const move_to_neighbor = (neighbor: Meta.Workspace) => {
                const monitor = win.meta.get_monitor();
                if (this.auto_tiler && win.is_tilable(this)) {
                    win.ignore_detach = true;

                    place_on_nearest_window(this.auto_tiler, neighbor, monitor);

                    if (win.meta.minimized) {
                        this.size_signals_block(win);
                        win.meta.change_workspace_by_index(neighbor.index(), false);
                        this.size_signals_unblock(win);
                    }
                } else {
                    this.workspace_window_move(win, monitor, monitor);
                }

                this.workspace_active.set(neighbor.index(), win.entity);

                win.activate_after_move = true;
            };

            if (neighbor && neighbor.index() !== ws.index()) {
                move_to_neighbor(neighbor);
            } else if (direction === Meta.MotionDirection.DOWN && !last_window()) {
                if (this.settings.dynamic_workspaces()) {
                    neighbor = wom.append_new_workspace(false, global.get_current_time());
                } else {
                    return;
                }
            } else if (direction === Meta.MotionDirection.UP && ws.index() === 0) {
                if (this.settings.dynamic_workspaces()) {
                    // Add a new workspace, to push everyone to free up the first one
                    wom.append_new_workspace(false, global.get_current_time());

                    // Move everything one workspace down
                    this.on_workspace_modify(
                        () => true,
                        (current) => current + 1,
                        true,
                    );

                    neighbor = wom.get_workspace_by_index(0);

                    if (!neighbor) return;

                    move_to_neighbor(neighbor);
                } else {
                    return;
                }
            } else {
                return;
            }

            this.size_signals_block(win);
            win.meta.change_workspace_by_index(neighbor.index(), true);
            neighbor.activate_with_focus(win.meta, global.get_current_time());
            this.size_signals_unblock(win);
        };

        switch (direction) {
            case Meta.DisplayDirection.DOWN:
                workspace_move(Meta.MotionDirection.DOWN);
                break;

            case Meta.DisplayDirection.UP:
                workspace_move(Meta.MotionDirection.UP);
                break;
        }

        if (this.auto_tiler) this.restack();
    }

    /** Triggered when a grab operation has been started */
    on_grab_start(meta: null | Meta.Window, op: any) {
        if (!meta) return;
        let win = this.get_window(meta);
        if (win) {
            win.grab = true;

            if (win.is_tilable(this)) {
                let entity = win.entity;
                let rect = win.rect();

                this.unset_grab_op();

                this.grab_op = new GrabOp.GrabOp(entity, rect);

                this.size_signals_block(win);

                /** Display an overlay indicating where the window will be placed if dropped */

                if (overview.visible || !win || is_keyboard_op(op) || is_resize_op(op)) return;

                const workspace = this.active_workspace();

                this.drag_signal = GLib.timeout_add(GLib.PRIORITY_LOW, 200, () => {
                    this.overlay.visible = false;

                    if (!win || !this.auto_tiler || !this.grab_op || this.grab_op.entity !== entity) {
                        this.drag_signal = null;
                        return false;
                    }

                    const [cursor, monitor] = this.cursor_status();

                    let attach_to = null;
                    for (const found of this.windows_at_pointer(cursor, monitor, workspace)) {
                        if (found != win && this.auto_tiler.attached.contains(found.entity)) {
                            attach_to = found;
                            break;
                        }
                    }

                    const fork = this.auto_tiler.get_parent_fork(entity);
                    if (!fork) return true;

                    let windowless = this.auto_tiler.largest_on_workspace(this, monitor, workspace) === null;

                    if (attach_to === null) {
                        if (fork.left.inner.kind === 2 && fork.right?.inner.kind === 2) {
                            let attaching = fork.left.is_window(entity)
                                ? fork.right.inner.entity
                                : fork.left.inner.entity;

                            attach_to = this.windows.get(attaching);
                        }
                    }

                    let area, monitor_attachment;

                    if (windowless) {
                        [area, monitor_attachment] = [this.monitor_work_area(monitor), true];
                        area.x += this.gap_outer;
                        area.y += this.gap_outer;
                        area.width -= this.gap_outer * 2;
                        area.height -= this.gap_outer * 2;
                    } else if (attach_to) {
                        const is_sibling = this.auto_tiler.windows_are_siblings(entity, attach_to.entity);

                        [area, monitor_attachment] =
                            (win.stack === null && attach_to.stack === null && is_sibling) ||
                                (win.stack === null && is_sibling)
                                ? [fork.area, false]
                                : [attach_to.meta.get_frame_rect(), false];
                    } else {
                        return true;
                    }

                    const result = monitor_attachment ? null : auto_tiler.cursor_placement(this, area, cursor);

                    if (!result) {
                        this.overlay.x = area.x;
                        this.overlay.y = area.y;
                        this.overlay.width = area.width;
                        this.overlay.height = area.height;

                        this.overlay.visible = true;

                        return true;
                    }

                    const { orientation, swap } = result;

                    const half_width = area.width / 2;
                    const half_height = area.height / 2;

                    let new_area: [number, number, number, number] =
                        orientation === Lib.Orientation.HORIZONTAL
                            ? swap
                                ? [area.x, area.y, half_width, area.height]
                                : [area.x + half_width, area.y, half_width, area.height]
                            : swap
                                ? [area.x, area.y, area.width, half_height]
                                : [area.x, area.y + half_height, area.width, half_height];

                    this.overlay.x = new_area[0];
                    this.overlay.y = new_area[1];
                    this.overlay.width = new_area[2];
                    this.overlay.height = new_area[3];

                    this.overlay.visible = true;

                    return true;
                });
            }
        }
    }

    on_gtk_shell_changed() {
        this.reload_theme();
        load_theme(this.current_style);
    }

    on_gtk_theme_change() {
        this.reload_theme();
        load_theme(this.current_style);
    }

    reload_theme() {
        this.current_style = this.settings.is_dark()
            ? Style.Dark
            : this.settings.is_high_contrast()
                ? Style.HighContrast
                : Style.Light;
    }

    /** Handle window maximization notifications */
    on_maximize(win: Window.ShellWindow) {
        if (win.is_maximized()) {
            // Raise maximized to top so stacks won't appear over them.
            const actor = win.meta.get_compositor_private();
            if (actor) global.window_group.set_child_above_sibling(actor, null);

            this.on_monitor_changed(win, (_cfrom, cto, workspace) => {
                if (win) {
                    win.ignore_detach = true;
                    this.monitors.insert(win.entity, [cto, workspace]);
                    this.auto_tiler?.detach_window(this, win.entity);
                }
            });
        } else {
            // Retile on unmaximize after waiting for other events to complete, such as animations
            this.register_fn(() => {
                if (this.auto_tiler) {
                    let fork_ent = this.auto_tiler.attached.get(win.entity);
                    if (fork_ent) {
                        let fork = this.auto_tiler.forest.forks.get(fork_ent);
                        if (fork) this.auto_tiler.tile(this, fork, fork.area);
                    }
                }
            });
        }
    }

    /** Handle window minimization notifications */
    on_minimize(win: Window.ShellWindow) {
        if (this.focus_window() == win && this.settings.active_hint()) {
            if (win.meta.minimized) {
                win.hide_border();
            } else {
                this.show_border_on_focused();
            }
        }

        if (this.auto_tiler) {
            if (win.meta.minimized) {
                const attached = this.auto_tiler.attached.get(win.entity);
                if (!attached) return;

                const fork = this.auto_tiler.forest.forks.get(attached);
                if (!fork) return;

                let attachment: boolean | number;
                if (win.stack !== null) {
                    attachment = win.stack;
                } else {
                    attachment = fork.left.is_window(win.entity);
                }

                win.was_attached_to = [attached, attachment];
                this.auto_tiler.detach_window(this, win.entity);
            } else if (!this.contains_tag(win.entity, Tags.Floating)) {
                if (win.was_attached_to) {
                    const [entity, attachment] = win.was_attached_to;
                    delete win.was_attached_to;

                    const tiler = this.auto_tiler;

                    const fork = tiler.forest.forks.get(entity);
                    if (fork) {
                        if (typeof attachment === 'boolean') {
                            tiler.forest.attach_fork(this, fork, win.entity, attachment);
                            tiler.tile(this, fork, fork.area);
                            return;
                        } else {
                            const stack = tiler.forest.stacks.get(attachment);
                            if (stack) {
                                const stack_info = tiler.find_stack(stack.active);
                                if (stack_info) {
                                    const node = stack_info[1].inner as node.NodeStack;

                                    win.stack = attachment;
                                    node.entities.push(win.entity);
                                    tiler.update_stack(this, node);
                                    tiler.forest.on_attach(fork.entity, win.entity);
                                    stack.activate(win.entity);
                                    tiler.tile(this, fork, fork.area);
                                    return;
                                }
                            }
                        }
                    }
                }

                this.auto_tiler.auto_tile(this, win, false);
            }
        }
    }

    /** Handles the event of a window moving from one monitor to another. */
    on_monitor_changed(
        win: Window.ShellWindow,
        func: (exp_mon: null | number, act_mon: number, act_work: number) => void,
    ) {
        const actual_monitor = win.meta.get_monitor();
        const actual_workspace = win.workspace_id();
        const monitor = this.monitors.get(win.entity);

        if (monitor) {
            const [expected_monitor, expected_workspace] = monitor;
            if (expected_monitor != actual_monitor || actual_workspace != expected_workspace) {
                func(expected_monitor, actual_monitor, actual_workspace);
            }
        } else {
            func(null, actual_monitor, actual_workspace);
        }
    }

    on_overview_shown() {
        this.exit_modes();
        this.unset_grab_op();
    }

    on_show_window_titles() {
        const show_title = this.settings.show_title();
        if (indicator?.toggle_titles) indicator.toggle_titles.setToggleState(show_title);
        this.refresh_window_decorations();
    }

    on_smart_gap() {
        if (this.auto_tiler) {
            const smart_gaps = this.settings.smart_gaps();
            for (const [entity, [mon]] of this.auto_tiler.forest.toplevel.values()) {
                const node = this.auto_tiler.forest.forks.get(entity);
                if (node?.right === null) {
                    this.auto_tiler.update_toplevel(this, node, mon, smart_gaps);
                }
            }
        }
    }

    on_window_create(window: Meta.Window, actor: Clutter.Actor) {
        let win = this.get_window(window);
        if (win) {
            const entity = win.entity;
            actor.connect('destroy', () => {
                if (win && win.border) {
                    win.border.destroy();
                    win.border = null;
                }

                this.on_destroy(entity);

                return false;
            });

            if (win.is_tilable(this)) {
                this.connect_window(win);
            }
        }
    }

    on_workspace_added(_number: number) {
        this.ignore_display_update = true;
    }

    /** Handle workspace change events */
    on_workspace_changed(win: Window.ShellWindow) {
        if (this.auto_tiler && !this.contains_tag(win.entity, Tags.Floating)) {
            const id = this.workspace_id(win);
            const prev_id = this.monitors.get(win.entity);
            if (!prev_id || id[0] != prev_id[0] || id[1] != prev_id[1]) {
                win.ignore_detach = true;
                this.monitors.insert(win.entity, id);
                if (win.is_tilable(this)) {
                    this.auto_tiler.detach_window(this, win.entity);
                    this.auto_tiler.attach_to_workspace(this, win, id);
                }
            }

            if (win.meta.minimized) {
                this.size_signals_block(win);
                win.meta.unminimize();
                this.size_signals_unblock(win);
            }
        }
    }

    on_workspace_index_changed(prev: number, next: number) {
        this.on_workspace_modify(
            (current) => current == prev,
            (_) => next,
        );
    }

    on_workspace_modify(
        condition: (current: number) => boolean,
        modify: (current: number) => number,
        change_workspace: boolean = false,
    ) {
        function window_move(ext: Ext, entity: Entity, ws: WorkspaceID) {
            if (change_workspace) {
                const window = ext.windows.get(entity);
                if (!window || !window.actor_exists() || window.meta.is_on_all_workspaces()) return;

                ext.size_signals_block(window);
                window.meta.change_workspace_by_index(ws, false);
                ext.size_signals_unblock(window);
            }
        }

        if (this.auto_tiler) {
            for (const [entity, monitor] of this.auto_tiler.forest.toplevel.values()) {
                if (condition(monitor[1])) {
                    const value = modify(monitor[1]);
                    monitor[1] = value;
                    let fork = this.auto_tiler.forest.forks.get(entity);
                    if (fork) {
                        fork.workspace = value;
                        for (const child of this.auto_tiler.forest.iter(entity)) {
                            if (child.inner.kind === 1) {
                                fork = this.auto_tiler.forest.forks.get(child.inner.entity);
                                if (fork) fork.workspace = value;
                            } else if (child.inner.kind === 2) {
                                window_move(this, child.inner.entity, value);
                            } else if (child.inner.kind === 3) {
                                let stack = this.auto_tiler.forest.stacks.get(child.inner.idx);
                                if (stack) {
                                    stack.workspace = value;

                                    for (const entity of child.inner.entities) {
                                        window_move(this, entity, value);
                                    }

                                    stack.restack();
                                }
                            }
                        }
                    }
                }
            }

            // Fix phantom apps in dash
            for (const window of this.windows.values()) {
                if (!window.actor_exists()) this.auto_tiler.detach_window(this, window.entity);
            }
        } else {
            let to_delete = new Array();

            for (const [entity, window] of this.windows.iter()) {
                if (!window.actor_exists()) {
                    to_delete.push(entity);
                    continue;
                }

                const ws = window.workspace_id();
                if (condition(ws)) {
                    window_move(this, entity, modify(ws));
                }
            }

            for (const e of to_delete) this.delete_entity(e);
        }
    }

    on_workspace_removed(number: number) {
        this.on_workspace_modify(
            (current) => current > number,
            (prev) => prev - 1,
        );
    }

    restack() {
        // Retry for the current tiler only; repeated requests coalesce.
        const tiler = this.auto_tiler;
        let attempts = 0;
        this.extension_timers.schedule('stack-restack', GLib.PRIORITY_LOW, 50, current => {
            if (!tiler) return false;
            for (const container of tiler.forest.stacks.values()) {
                if (!current()) return false;
                container.restack();
            }
            attempts += 1;
            return attempts < 11;
        }, () => tiler !== null && this.auto_tiler === tiler);
    }

    set_gap_inner(gap: number) {
        this.gap_inner_prev = this.gap_inner;
        this.gap_inner = gap * 4 * this.dpi;
        this.gap_inner_half = this.gap_inner / 2;
    }

    set_gap_outer(gap: number) {
        this.gap_outer_prev = this.gap_outer;
        this.gap_outer = gap * 4 * this.dpi;
    }

    set_overlay(rect: Rectangle) {
        this.overlay.x = rect.x;
        this.overlay.y = rect.y;
        this.overlay.width = rect.width;
        this.overlay.height = rect.height;
    }

    /** Begin listening for signals from windows, and add any pre-existing windows. */
    signals_attach() {
        // this.conf_watch = this.attach_config();

        this.tiler.queue.start(100, (movement) => {
            movement();
            return true;
        });

        if (this.settings.int) {
            this.connect(this.settings.int, 'changed::gtk-theme', () => {
                this.register(Events.global(GlobalEvent.GtkThemeChanged));
            });
        }

        if (this.settings.shell) {
            this.connect(this.settings.shell, 'changed::name', () => {
                this.register(Events.global(GlobalEvent.GtkShellChanged));
            });
        }

        const workspace_manager = wom;

        for (const [, ws] of iter_workspaces(workspace_manager)) {
            let index = ws.index();

            this.connect(ws, 'notify::workspace-index', () => {
                if (ws !== null) {
                    let new_index = ws.index();
                    this.on_workspace_index_changed(index, new_index);
                    index = new_index;
                }
            });
        }

        this.connect(display, 'workareas-changed', () => {
            this.update_display_configuration(true);
        });

        this.size_changed_signal = this.connect(wim, 'size-change', (_, actor, event, _before, _after) => {
            if (this.auto_tiler) {
                let win = this.get_window(actor.get_meta_window());
                if (!win) return;

                if (event === Meta.SizeChange.MAXIMIZE || event === Meta.SizeChange.UNMAXIMIZE) {
                    this.register(Events.window_event(win, WindowEvent.Maximize));
                } else {
                    this.register(Events.window_event(win, WindowEvent.Fullscreen));
                }
            }
        });

        this.connect(this.settings.ext, 'changed', (_s, key: string) => {
            switch (key) {
                case 'active-hint':
                    if (indicator) indicator.toggle_active.setToggleState(this.settings.active_hint());

                    this.show_border_on_focused();
                    break;
                case 'active-hint-border-radius':
                case 'active-hint-border-width':
                case 'active-hint-show-on-maximized':
                    this.show_border_on_focused();
                    break;
                case 'gap-inner':
                    this.on_gap_inner();
                    break;
                case 'gap-outer':
                    this.on_gap_outer();
                    break;
                case 'show-title':
                    this.on_show_window_titles();
                    break;
                case 'smart-gaps':
                    this.on_smart_gap();
                    this.show_border_on_focused();
                    break;
                case 'show-skip-taskbar':
                    if (this.settings.show_skiptaskbar()) {
                        _show_skip_taskbar_windows(this);
                    } else {
                        _hide_skip_taskbar_windows();
                    }
            }
        });

        if (this.settings.mutter) {
            this.connect(this.settings.mutter, 'changed::workspaces-only-on-primary', () => {
                this.register(Events.global(GlobalEvent.MonitorsChanged));
            });
        }

        this.connect(layoutManager, 'monitors-changed', () => {
            this.register(Events.global(GlobalEvent.MonitorsChanged));
        });

        this.connect(sessionMode, 'updated', () => {
            if (indicator) {
                indicator.button.visible = !sessionMode.isLocked;
            }

            if (sessionMode.isLocked) {
                this.exit_modes();
            }
        });

        this.connect(overview, 'showing', () => {
            this.register(Events.global(GlobalEvent.OverviewShown));
        });

        this.connect(overview, 'hiding', () => {
            const window = this.focus_window();
            if (window) {
                this.on_focused(window);
            }
            this.register(Events.global(GlobalEvent.OverviewHidden));
        });

        // We have to connect this signal in an idle_add; otherwise work areas stop being calculated
        this.register_fn(() => {
            if (screenShield?.locked) this.update_display_configuration(false);

            this.connect(display, 'notify::focus-window', () => {
                // Disallow refocus if a modal window is active
                if (Main.modalCount !== 0) {
                    const { actor } = Main.modalActorFocusStack[0];
                    if (actor.style_class !== 'switcher-popup') {
                        return;
                    }
                }

                const refocus_tiled_window = () => {
                    // Re-focus a window that was unfocused.
                    let window: Window.ShellWindow | null = null;
                    const [x, y] = this.prev_focused;

                    if (y) {
                        window = this.windows.get(y);
                    }

                    if (window === null && x) {
                        window = this.windows.get(x);
                    }

                    if (window && window.same_monitor() && window.same_workspace() && !window.meta.minimized) {
                        window.activate(false);
                    } else {
                        this.hide_all_borders();
                    }
                };

                // Delay in case the focused window was not focused yet.
                // Note: Fixes Intellij IDE windows.
                this.register_fn(() => {
                    let meta_window = global.display.get_focus_window();

                    if (meta_window) {
                        const shell_window = this.get_window(meta_window);

                        if (shell_window) {
                            // Avoid re-focusing a window that's already focused.
                            if (shell_window.entity !== this.prev_focused[1] && !shell_window.meta.minimized) {
                                this.on_focused(shell_window);
                            }
                        } else if (!meta_window.is_override_redirect()) {
                            // Prevent focusing desktop extension in auto-tiler mode
                            if (this.auto_tiler && meta_window.window_type === Meta.WindowType.DESKTOP) {
                                refocus_tiled_window();
                            } else {
                                // This section fixes Steam's sub-menus.
                                meta_window.activate(global.get_current_time());
                            }
                        }
                    } else if (this.auto_tiler) {
                        refocus_tiled_window();
                    }
                });

                return false;
            });

            const window = this.focus_window();
            if (window) {
                this.on_focused(window);
            }

            return false;
        });

        this.connect(display, 'window_created', (_, window: Meta.Window) => {
            this.register({ tag: 3, window });
        });

        if (GNOME_VERSION?.startsWith('3.')) {
            this.connect(display, 'grab-op-begin', (_, _display, win, op) => {
                this.on_grab_start(win, op);
            });

            this.connect(display, 'grab-op-end', (_, _display, win, op) => {
                this.register_fn(() => this.on_grab_end(win, op));
            });
        } else {
            // GNOME 40 removed the first argument of the callback
            this.connect(display, 'grab-op-begin', (_display, win, op) => {
                this.on_grab_start(win, op);
            });

            this.connect(display, 'grab-op-end', (_display, win, op) => {
                this.register_fn(() => this.on_grab_end(win, op));
            });
        }

        this.connect(overview, 'window-drag-begin', (_, win) => {
            this.on_grab_start(win, 1);
        });

        this.connect(overview, 'window-drag-end', (_, win) => {
            this.register_fn(() => this.on_grab_end(win));
        });

        this.connect(overview, 'window-drag-cancelled', () => {
            this.unset_grab_op();
        });

        this.connect(wim, 'switch-workspace', () => {
            this.hide_all_borders();
        });

        this.connect(workspace_manager, 'active-workspace-changed', () => {
            this.on_active_workspace_changed();
        });

        this.connect(workspace_manager, 'workspace-removed', (_, number) => {
            this.on_workspace_removed(number);
        });

        this.connect(workspace_manager, 'workspace-added', (_, number) => {
            this.on_workspace_added(number);
        });

        // Bind show desktop and remove the active hint
        this.connect(workspace_manager, 'showing-desktop-changed', () => {
            this.hide_all_borders();
            this.prev_focused = [null, null];
        });

        this.connect(St.ThemeContext.get_for_stage(global.stage), 'notify::scale-factor', () => this.update_scale());

        // Modes

        if (this.settings.tile_by_default() && !this.auto_tiler) {
            this.auto_tiler = new auto_tiler.AutoTiler(
                new Forest.Forest()
                    .connect_on_attach(this.on_tile_attach.bind(this))
                    .connect_on_detach(this.on_tile_detach.bind(this)),
                this.register_storage<Entity>(),
            );
        }

        // Post-init

        if (this.init) {
            for (const window of this.tab_list(Meta.TabList.NORMAL, null)) {
                this.register({ tag: 3, window: window.meta });
            }

            this.register_fn(() => (this.init = false));
        } else {
            this.queue_untracked_windows();
        }
    }

    /** Discover windows created while disabled or waiting for the async startup load. */
    queue_untracked_windows() {
        for (const window of display.get_tab_list(Meta.TabList.NORMAL, null)) {
            let id: number;
            try { id = window.get_stable_sequence(); }
            catch (_) { continue; }
            if (this.ids.find(value => value === id).next().done) {
                this.register({ tag: 3, window });
            }
        }
    }

    signals_remove() {
        for (const [object, signals] of this.signals) {
            for (const signal of signals) {
                object.disconnect(signal);
            }
        }

        if (this.conf_watch) {
            this.conf_watch[0].disconnect(this.conf_watch[1]);
            this.conf_watch = null;
        }

        this.tiler.queue.stop();
        this.tiler.queue.clear();

        this.signals.clear();
    }

    size_changed_block() {
        utils.block_signal(wim, this.size_changed_signal);
    }

    size_changed_unblock() {
        utils.unblock_signal(wim, this.size_changed_signal);
    }

    size_signals_block(win: Window.ShellWindow) {
        this.add_tag(win.entity, Tags.Blocked);
    }

    size_signals_unblock(win: Window.ShellWindow) {
        this.delete_tag(win.entity, Tags.Blocked);
    }

    // Snaps all windows to the window grid
    snap_windows() {
        for (const window of this.windows.values()) {
            if (window.is_tilable(this)) this.tiler.snap(this, window);
        }
    }

    /** Switch to a workspace by its index */
    switch_to_workspace(id: number) {
        this.workspace_by_id(id)?.activate(global.get_current_time());
    }

    tab_list(tablist: number, workspace: Meta.Workspace | null): Array<Window.ShellWindow> {
        const windows = display.get_tab_list(tablist, workspace);

        const matched = new Array();

        for (const window of windows) {
            const win = this.get_window(window);
            if (win) matched.push(win);
        }

        return matched;
    }

    *tiled_windows(): IterableIterator<Entity> {
        for (const entity of this.entities()) {
            if (this.contains_tag(entity, Tags.Tiled)) {
                yield entity;
            }
        }
    }

    /// If the auto-tilable status of a window has changed, detach or attach the window.
    tiling_config_reapply() {
        if (this.auto_tiler) {
            const at = this.auto_tiler;
            for (const [entity, window] of this.windows.iter()) {
                const attachment = at.attached.get(entity);
                if (window.is_tilable(this)) {
                    if (!attachment) {
                        at.auto_tile(this, window, this.init);
                    }
                } else if (attachment) {
                    at.detach_window(this, entity);
                }
            }
        }
    }

    toggle_tiling() {
        if (this.settings.tile_by_default()) {
            this.auto_tile_off();
        } else {
            this.auto_tile_on();
        }
    }

    auto_tile_off() {
        this.workareas_request = null;
        this.extension_timers?.cancel('display-workareas');
        this.extension_timers?.cancel('display-settling');
        this.extension_timers?.cancel('display-migrations');
        if (this.display_transition) {
            const transition = this.display_transition;
            this.display_transition = null;
            for (const window of transition.reassigned) window.reassignment = false;
            transition.reassigned.clear();
        }

        this.settings.set_edge_tiling(true);
        this.hide_all_borders();

        if (this.auto_tiler) {
            this.unregister_storage(this.auto_tiler.attached);
            this.auto_tiler.destroy(this);
            this.auto_tiler = null;
            this.settings.set_tile_by_default(false);

            if (indicator) indicator.toggle_tiled.setToggleState(false);

            this.button.icon.gicon = this.button_gio_icon_auto_off; // type: Gio.Icon

            if (this.settings.active_hint()) {
                this.show_border_on_focused();
            }
        }
    }

    auto_tile_on() {
        this.settings.set_edge_tiling(false);
        this.hide_all_borders();

        if (indicator) indicator.toggle_tiled.setToggleState(true);

        const original = this.active_workspace();

        let tiler = this.auto_tiler;
        if (!tiler) {
            tiler = new auto_tiler.AutoTiler(
                new Forest.Forest()
                    .connect_on_attach(this.on_tile_attach.bind(this))
                    .connect_on_detach(this.on_tile_detach.bind(this)),
                this.register_storage(),
            );
            this.auto_tiler = tiler;
        }

        this.settings.set_tile_by_default(true);
        this.button.icon.gicon = this.button_gio_icon_auto_on; // type: Gio.Icon

        for (const window of this.windows.values()) {
            if (window.is_tilable(this)) {
                let actor = window.meta.get_compositor_private();
                if (actor) {
                    if (!window.meta.minimized) {
                        tiler.auto_tile(this, window, true);
                    }
                }
            }
        }

        this.register_fn(() => this.switch_to_workspace(original));
    }

    /** Calls a function once windows are no longer queued for movement. */
    schedule_idle(func: () => boolean): boolean {
        if (!this.events_enabled) return false;
        const generation = this.event_generation;
        const current = () => this.events_enabled && generation === this.event_generation;
        const invoke = () => {
            if (!current()) return false;
            try { return func(); }
            catch (why) {
                try { log.log(`Idle callback failed: ${why}`); } catch (_) { }
                return false;
            }
        };
        if (this.movements.is_empty()) {
            invoke();
        } else {
            const request = {};
            const signal = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                if (this.idle_sources.get(signal) !== request) return false;
                if (!current()) {
                    this.idle_sources.delete(signal);
                    return false;
                }
                if (!this.movements.is_empty()) return true;
                const keep = invoke() && current() && this.idle_sources.get(signal) === request;
                if (!keep && this.idle_sources.get(signal) === request) this.idle_sources.delete(signal);
                return keep;
            });
            this.idle_sources.set(signal, request);
        }
        return false;
    }

    should_ignore_workspace(monitor: number): boolean {
        return this.settings.workspaces_only_on_primary() && monitor !== global.display.get_primary_monitor();
    }

    unset_grab_op() {
        if (this.drag_signal !== null) {
            this.overlay.visible = false;
            GLib.source_remove(this.drag_signal);
            this.drag_signal = null;
        }

        if (this.grab_op !== null) {
            let window = this.windows.get(this.grab_op.entity);
            if (window) this.size_signals_unblock(window);
            this.grab_op = null;
        }

        this.moved_by_mouse = false;
    }

    update_display_configuration_before() { }

    update_display_configuration(workareas_only: boolean) {
        const clear_reassignments = (reassigned: Set<Window.ShellWindow>) => {
            for (const window of reassigned) {
                window.reassignment = false;
            }
            reassigned.clear();
        };

        const cancel_transition = (restore_baseline: boolean) => {
            this.extension_timers.cancel('display-settling');
            this.extension_timers.cancel('display-migrations');
            const transition = this.display_transition;
            if (!transition) return;
            this.display_transition = null;
            clear_reassignments(transition.reassigned);
            if (restore_baseline && transition.phase === 'settling') {
                this.displays = transition.baseline;
            }
        };

        if (!this.events_enabled || !this.auto_tiler || sessionMode.isLocked) {
            this.workareas_request = null;
            this.extension_timers.cancel('display-workareas');
            cancel_transition(this.events_enabled && this.auto_tiler !== null && sessionMode.isLocked);
            return;
        }

        if (this.ignore_display_update) {
            this.ignore_display_update = false;
            return;
        }

        // Revoke both a native retry and any already queued continuation.
        this.workareas_request = null;
        this.extension_timers.cancel('display-workareas');

        // Ignore the update if there are no monitors to assign to
        if (layoutManager.monitors.length === 0) {
            cancel_transition(true);
            return;
        }

        const retry_tiler = this.auto_tiler;
        const retry_forest = retry_tiler.forest;
        const generation = this.event_generation;
        const request = {};
        this.workareas_request = request;
        const tiler_current = () => this.events_enabled && generation === this.event_generation &&
            this.auto_tiler === retry_tiler && retry_tiler.forest === retry_forest &&
            !sessionMode.isLocked && layoutManager.monitors.length > 0;
        const retry_current = () => this.workareas_request === request && tiler_current();

        const primary_display = global.display.get_primary_monitor();

        const primary_display_ready = (ext: Ext): boolean => {
            const area = global.display.get_monitor_geometry(primary_display);
            const work_area = ext.monitor_work_area(primary_display);

            if (!area || !work_area) return false;

            return !(area.width === work_area.width && area.height === work_area.height);
        };

        function displays_ready(): boolean {
            const monitors = global.display.get_n_monitors();

            if (monitors === 0) return false;

            for (let i = 0; i < monitors; i += 1) {
                const display = global.display.get_monitor_geometry(i);

                if (!display) return false;

                if (display.width < 1 || display.height < 1) return false;
            }

            return true;
        }

        if (!displays_ready() || !primary_display_ready(this)) {
            if (this.display_transition !== null) {
                this.workareas_request = null;
                return;
            }
            this.extension_timers.schedule('display-workareas', GLib.PRIORITY_DEFAULT, 500, () => {
                this.register_fn(() => {
                    if (!retry_current()) return;
                    this.workareas_request = null;
                    this.update_display_configuration(workareas_only);
                });
                return false;
            }, retry_current);

            return;
        }

        // Update every tree on each display with the new dimensions
        const update_tiling = () => {
            if (!tiler_current()) return;

            for (const f of retry_forest.forks.values()) {
                if (!tiler_current()) return;
                if (!f.is_toplevel) continue;

                const display = this.monitor_work_area(f.monitor);

                if (display && display.width > 0 && display.height > 0) {
                    const area = new Rect.Rectangle([display.x, display.y, display.width, display.height]);

                    f.smart_gapped = false;
                    f.set_area(area.clone());
                    retry_tiler.update_toplevel(this, f, f.monitor, this.settings.smart_gaps());
                }
            }
        };

        const same_monitors = (a: Map<number, Display>, b: Map<number, Display>): boolean => {
            if (a.size !== b.size) return false;
            for (const key of a.keys()) {
                if (!b.has(key)) return false;
            }
            return true;
        };

        // Fetch a new list of monitors
        const updated = new Map<number, Display>();

        for (const monitor of layoutManager.monitors) {
            const mon = monitor as Monitor;

            const area = new Rect.Rectangle([mon.x, mon.y, mon.width, mon.height]);
            const ws = this.monitor_work_area(mon.index);

            updated.set(mon.index, { area, ws });
        }

        const active_transition = this.display_transition;

        if (active_transition && active_transition.phase === 'migrating') {
            if (same_monitors(this.displays[1], updated)) {
                this.displays = [primary_display, updated];
                return;
            }
            cancel_transition(false);
        }

        const settling_transition = this.display_transition;
        const [old_primary, old_displays] = settling_transition ? settling_transition.baseline : this.displays;

        if (same_monitors(old_displays, updated)) {
            if (settling_transition) {
                cancel_transition(false);
            }
            this.displays = [primary_display, updated];
            update_tiling();
            return;
        }

        const transition: DisplayTransition = settling_transition ?? {
            phase: 'settling',
            baseline: this.displays,
            reassigned: new Set(),
        };
        this.display_transition = transition;

        const changes = new Map<number, number>();

        // Records which display's windows were moved to what new display's ID
        for (const [entity, w] of this.windows.iter()) {
            if (!w.actor_exists()) continue;

            this.monitors.with(entity, ([mon]) => {
                const assignment = mon === old_primary ? primary_display : w.meta.get_monitor();
                changes.set(mon, assignment);
            });
        }

        this.displays = [primary_display, updated];
        this.workareas_request = null;
        this.extension_timers.cancel('display-workareas');

        const transition_valid = () => this.display_transition === transition && tiler_current();

        const mark_for_reassignment = (fork: Ecs.Entity): Array<Window.ShellWindow> => {
            const windows: Array<Window.ShellWindow> = [];
            for (const win of retry_forest.iter(fork, node.NodeKind.WINDOW)) {
                if (win.inner.kind === 2) {
                    const entity = win.inner.entity;
                    const window = this.windows.get(entity);
                    if (window) {
                        window.reassignment = true;
                        transition.reassigned.add(window);
                        windows.push(window);
                    }
                }
            }
            return windows;
        };

        type Migration = [Fork, number, boolean, Array<Window.ShellWindow>];

        const apply_migrations = (migrations: Array<Migration>, assigned_monitors: Set<number>) => {
            let index = 0;

            const abort_migration = () => {
                clear_reassignments(transition.reassigned);
                if (this.display_transition === transition) {
                    this.display_transition = null;
                }
            };

            const finish_migrations = (current: () => boolean) => {
                const can_tile = current() && tiler_current();
                abort_migration();
                if (can_tile) update_tiling();
            };

            if (!transition_valid()) {
                abort_migration();
                return;
            }

            this.extension_timers.schedule('display-migrations', GLib.PRIORITY_DEFAULT, 500, current => {
                try {
                    const step_current = () => current() && tiler_current();
                    while (index < migrations.length) {
                        if (!step_current()) {
                            abort_migration();
                            return false;
                        }

                        const [fork, new_monitor, find_workspace, fork_windows] = migrations[index++];
                        const display = this.displays[1].get(new_monitor);

                        if (retry_forest.forks.get(fork.entity) !== fork || !fork.is_toplevel || !display) {
                            for (const window of fork_windows) {
                                window.reassignment = false;
                                transition.reassigned.delete(window);
                            }
                            continue;
                        }

                        let new_workspace: number;

                        if (find_workspace) {
                            if (assigned_monitors.has(new_monitor)) {
                                [new_workspace] = this.find_unused_workspace(new_monitor);
                            } else {
                                assigned_monitors.add(new_monitor);
                                new_workspace = 0;
                            }
                        } else {
                            new_workspace = fork.workspace;
                        }

                        if (!step_current()) {
                            abort_migration();
                            return false;
                        }

                        try {
                            fork.migrate(this, retry_forest, display.ws.clone(), new_monitor, new_workspace);
                        } finally {
                            for (const window of fork_windows) {
                                window.reassignment = false;
                                transition.reassigned.delete(window);
                            }
                        }

                        if (!step_current()) {
                            abort_migration();
                            return false;
                        }

                        if (retry_forest.forks.get(fork.entity) === fork && fork.is_toplevel) {
                            fork.set_ratio(fork.length() / 2);
                        }

                        return true;
                    }

                    finish_migrations(current);
                    return false;
                } catch (why) {
                    abort_migration();
                    throw why;
                }
            }, () => this.display_transition === transition);

            if (!this.extension_timers.has('display-migrations') || !transition_valid()) {
                this.extension_timers.cancel('display-migrations');
                abort_migration();
            }
        };

        // Delay actions in case of temporary connection loss
        this.extension_timers.schedule('display-settling', GLib.PRIORITY_DEFAULT, 2000, current => {
            if (!current()) return false;

            const migrations: Array<Migration> = new Array();
            const assigned_monitors = new Set<number>();

            for (const [old_mon, new_mon] of changes) {
                if (old_mon === new_mon) assigned_monitors.add(new_mon);
            }

            const displays = this.displays[1];

            for (const f of retry_forest.forks.values()) {
                if (!f.is_toplevel) continue;

                let migration: Migration | null = null;

                for (const [old_monitor, new_monitor] of changes) {
                    const display = displays.get(new_monitor);

                    if (!display) continue;

                    if (f.monitor === old_monitor) {
                        migration = [f, new_monitor, true, []];
                        break;
                    }
                }

                if (!migration) {
                    const display = displays.get(f.monitor);
                    if (display) {
                        migration = [f, f.monitor, false, []];
                    }
                }

                if (migration) {
                    migration[3] = mark_for_reassignment(migration[0].entity);
                    migrations.push(migration);
                }
            }

            transition.phase = 'migrating';
            apply_migrations(migrations, assigned_monitors);
            return false;
        }, transition_valid);
    }

    update_scale() {
        const new_dpi = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const diff = new_dpi / this.dpi;
        this.dpi = new_dpi;

        this.column_size *= diff;
        this.row_size *= diff;

        this.gap_inner_prev *= diff;
        this.gap_inner *= diff;
        this.gap_inner_half *= diff;
        this.gap_outer_prev *= diff;
        this.gap_outer *= diff;

        this.update_inner_gap();
        this.update_outer_gap(diff);
    }

    update_snapped() {
        for (const entity of this.snapped.find((val) => val)) {
            const window = this.windows.get(entity);
            if (window) this.tiler.snap(this, window);
        }
    }

    /// Fetches the window entity which is associated with the metacity window metadata.
    window_entity(meta: Meta.Window | null): Entity | null {
        if (!meta) return null;

        let id: number;

        try {
            id = meta.get_stable_sequence();
        } catch (e) {
            return null;
        }

        // Locate the window entity with the matching ID
        let entity = this.ids.find((comp) => comp == id).next().value;

        // If not found, create a new entity with a ShellWindow component.
        if (!entity) {
            const actor = meta.get_compositor_private();
            if (!actor) return null;

            let window_app: any, name: string;

            try {
                window_app = Window.window_tracker.get_window_app(meta);
                name = window_app.get_name().replace(/&/g, '&amp;');
            } catch (e) {
                return null;
            }

            // Only permit normal, dialog, and modal dialogs
            const window_type = (meta as any).get_window_type();
            if (window_type !== 0 && window_type !== 3 && window_type !== 4) {
                return null;
            }

            entity = this.create_entity();

            this.ids.insert(entity, id);
            this.names.insert(entity, name);

            let win = new Window.ShellWindow(entity, meta, window_app, this);

            this.windows.insert(entity, win);
            win.update_decoration(this);
            this.monitors.insert(entity, [win.meta.get_monitor(), win.workspace_id()]);

            const grab_focus = (valid: () => boolean = () => true) => {
                this.schedule_idle(() => {
                    this.windows.with(entity, (window) => {
                        const current = () => valid() && this.windows.get(win.entity) === win && win.actor_exists();
                        if (window !== win || !current()) return;
                        window.meta.raise();
                        if (!current()) return;
                        window.meta.unminimize();
                        if (current()) window.activate(false);
                    });
                    return false;
                });
            };

            if (this.auto_tiler && !win.meta.minimized && win.is_tilable(this)) {
                const tiler = this.auto_tiler;
                const generation = this.event_generation;
                const current = () => this.events_enabled && generation === this.event_generation &&
                    this.auto_tiler === tiler && this.windows.get(win.entity) === win &&
                    win.actor_exists() && win.meta.get_compositor_private() === actor &&
                    !win.meta.minimized && win.is_tilable(this);
                this.first_frames.arm(win.meta, actor, GLib.PRIORITY_DEFAULT, 250, () => {
                    tiler.auto_tile(this, win, this.init);
                    if (current()) grab_focus(current);
                }, current);
            } else {
                grab_focus();
            }
        }
        return entity;
    }

    /// Returns the tilable window(s) that the mouse pointer is currently hovering above.
    *windows_at_pointer(cursor: Rectangle, monitor: number, workspace: number): IterableIterator<Window.ShellWindow> {
        for (const entity of this.monitors.find((m) => m[0] == monitor && m[1] == workspace)) {
            let window = this.windows.with(entity, (window) => {
                return window.is_tilable(this) && window.rect().contains(cursor) ? window : null;
            });

            if (window) yield window;
        }
    }

    cursor_status(): [Rectangle, number] {
        const cursor = cursor_rect();
        // Use Mtk.Rectangle if available (newer GNOME), otherwise fallback to Meta.Rectangle
        const rect = Mtk ?
            new Mtk.Rectangle({ x: cursor.x, y: cursor.y, width: 1, height: 1 }) :
            new Meta.Rectangle({ x: cursor.x, y: cursor.y, width: 1, height: 1 });
        const monitor = display.get_monitor_index_for_rect(rect);
        return [cursor, monitor];
    }

    /** Fetch a workspace by its index */
    workspace_by_id(id: number): Meta.Workspace | null {
        return wom.get_workspace_by_index(id);
    }

    workspace_id(window: Window.ShellWindow | null = null): [number, number] {
        let id: [number, number] = window
            ? [window.meta.get_monitor(), window.workspace_id()]
            : [this.active_monitor(), this.active_workspace()];

        id[0] = Math.max(0, id[0]);
        id[1] = Math.max(0, id[1]);

        return id;
    }

    is_floating(window: Window.ShellWindow): boolean {
        let shall_float: boolean = false;
        let wm_class = window.meta.get_wm_class();
        let wm_title = window.meta.get_title();

        if (wm_class && wm_title) {
            shall_float = this.conf.window_shall_float(wm_class, wm_title);
        }

        let floating_tagged = this.contains_tag(window.entity, Tags.Floating);
        let force_tiled_tagged = this.contains_tag(window.entity, Tags.ForceTile);
        // Tags.Tiled does not seem to matter, so not checking here

        return (floating_tagged && !force_tiled_tagged) || (shall_float && !force_tiled_tagged);
    }
}

let ext: Ext | null = null;
let indicator: Indicator | null = null;
let startup_cancellable: any = null;
let startup_generation = 0;
let initialized = false;
let activating = false;
let chrome_added = false;

function cancel_startup() {
    startup_generation += 1;
    const cancellable = startup_cancellable;
    startup_cancellable = null;
    ext?.conf.invalidate_load();
    cancellable?.cancel();
}

declare global {
    var popShellExtension: any;
}

export default class PopShellExtension extends Extension {
    enable() {
        globalThis.popShellExtension = this;
        log.info('enable');

        if (activating) return;
        if (ext && initialized) {
            ext.start_events();
            ext.dbus.start();
            if (ext.settings.show_skiptaskbar()) {
                _show_skip_taskbar_windows(ext);
            } else {
                _hide_skip_taskbar_windows();
            }
            if (ext.was_locked) ext.was_locked = false;
            return;
        }

        cancel_startup();
        if (!ext) ext = new Ext();
        ext.stop_events();

        const cancellable = new Gio.Cancellable();
        startup_cancellable = cancellable;
        void this.load_and_enable(ext, startup_generation, cancellable);
    }

    private async load_and_enable(target: Ext, generation: number, cancellable: any): Promise<void> {
        const current = () => ext === target && startup_generation === generation &&
            !cancellable.is_cancelled();
        try {
            const result = await target.conf.reload_async(cancellable);
            if (!current()) return;
            if (sessionMode.isLocked) {
                cancel_startup();
                return;
            }
            startup_cancellable = null;
            if (result.tag === 1) {
                log.error(`Configuration load failed; startup remains paused: ${result.why}`);
                return;
            }
            if (!result.value) {
                log.warn('Configuration load was superseded; startup remains paused');
                return;
            }
            this.finish_enable(target);
        } catch (why) {
            if (!current()) return;
            startup_cancellable = null;
            log.error(`Extension startup failed: ${why}`);
            // Roll back resources if synchronous activation failed partway through.
            if (activating) {
                try { this.disable(); }
                catch (cleanup) { log.log(`Startup rollback failed: ${cleanup}`); }
            }
        }
    }

    private finish_enable(ext: Ext): void {
        activating = true;
        ext.start_events();
        ext.register_fn(() => load_theme(ext.current_style));
        ext.register_fn(() => {
            if (ext.auto_tiler) ext.snap_windows();
        });
        ext.dbus.start();

        if (ext.settings.show_skiptaskbar()) {
            _show_skip_taskbar_windows(ext);
        } else {
            _hide_skip_taskbar_windows();
        }

        ext.injections_add();
        ext.signals_attach();
        ext.refresh_window_decorations();

        disable_window_attention_handler();

        layoutManager.addChrome(ext.overlay);
        chrome_added = true;

        if (!indicator) {
            indicator = new PanelSettings.Indicator(ext);
            panel.addToStatusArea('pop-shell', indicator.button);
        }

        ext.keybindings.enable(ext.keybindings.global).enable(ext.keybindings.window_focus);

        if (ext.settings.tile_by_default()) {
            ext.auto_tile_on();
        }
        initialized = true;
        activating = false;
    }

    disable() {
        log.info('disable');

        if (ext) {
            if (sessionMode.isLocked && initialized) {
                ext.was_locked = true;
                return;
            }

            cancel_startup();
            ext.stop_events();
            ext.stop_exception_dialog();
            ext.stop_window_io();

            delete globalThis.popShellExtension;
            if (!initialized && !activating) return;
            initialized = false;
            activating = false;
            ext.was_locked = false;

            ext.injections_remove();
            ext.signals_remove();
            ext.dbus.destroy();
            ext.exit_modes();
            ext.hide_all_borders();

            if (chrome_added) {
                layoutManager.removeChrome(ext.overlay);
                chrome_added = false;
            }

            ext.keybindings.disable(ext.keybindings.global).disable(ext.keybindings.window_focus);

            if (ext.auto_tiler) {
                ext.unregister_storage(ext.auto_tiler.attached);
                ext.auto_tiler.destroy(ext);
                ext.auto_tiler = null;
            }

            _hide_skip_taskbar_windows();
        }

        if (indicator) {
            indicator.destroy();
            indicator = null;
        }

        enable_window_attention_handler();
    }
}

const handler = windowAttentionHandler;

function enable_window_attention_handler() {
    if (handler && !handler._windowDemandsAttentionId) {
        handler._windowDemandsAttentionId = global.display.connect('window-demands-attention', (display, window) => {
            handler._onWindowDemandsAttention(display, window);
        });
    }
}

function disable_window_attention_handler() {
    if (handler && handler._windowDemandsAttentionId) {
        global.display.disconnect(handler._windowDemandsAttentionId);
        handler._windowDemandsAttentionId = null;
    }
}

function stylesheet_path(name: string) {
    return get_current_path() + '/' + name + '.css';
}

// Supplements the loaded theme with the extension's theme.
function load_theme(style: Style): string | any {
    let pop_stylesheet = Number(style);
    try {
        const theme_context = St.ThemeContext.get_for_stage(global.stage);

        const existing_theme: null | any = theme_context.get_theme();

        const pop_stylesheet_path = STYLESHEET_PATHS[pop_stylesheet];

        if (existing_theme) {
            /* Must unload stylesheets, or else the previously loaded
             * stylesheets will persist when loadTheme() is called
             * (found in source code of imports.ui.main).
             */
            for (const s of STYLESHEETS) {
                existing_theme.unload_stylesheet(s);
            }

            // Merge theme update with pop shell styling
            existing_theme.load_stylesheet(STYLESHEETS[pop_stylesheet]);

            // Perform theme update
            theme_context.set_theme(existing_theme);
        } else {
            // User does not have a theme loaded, so use pop styling + default
            setThemeStylesheet(pop_stylesheet_path);
            loadTheme();
        }

        return pop_stylesheet_path;
    } catch (e) {
        log.error('failed to load stylesheet: ' + e);
        return null;
    }
}

function* iter_workspaces(manager: any): IterableIterator<[number, any]> {
    let idx = 0;
    let ws = manager.get_workspace_by_index(idx);
    while (ws !== null) {
        yield [idx, ws];
        idx += 1;
        ws = manager.get_workspace_by_index(idx);
    }
}

let default_isoverviewwindow_ws: any;
let default_isoverviewwindow_ws_thumbnail: any;
let default_init_appswitcher: any;
let default_getwindowlist_windowswitcher: any;
let default_getcaption_windowpreview: any;
let default_getcaption_workspace: any;

/**
 * Decorates the default gnome-shell workspace/overview handling
 * of skip_task_bar. And have those window types included in pop-shell.
 * Should only be called on extension#enable()
 *
 * NOTE to future maintainer:
 * Skip taskbar has been left out by upstream for a reason. And the
 * Shell.WindowTracker seems to skip handling skip taskbar windows, so they are
 * null or undefined. GNOME 40+ and lower version checking should be done to
 * constantly support having them within pop-shell.
 *
 * Known skip taskbars ddterm, conky, guake, minimized to tray apps, etc.
 *
 * While minimize to tray are the target for this feature,
 * skip taskbars that float/and avail workspace all
 * need to added to config.ts as default floating
 *
 */
function _show_skip_taskbar_windows(ext: Ext) {
    // Handle the overview
    if (!default_isoverviewwindow_ws) {
        default_isoverviewwindow_ws = Workspace.prototype._isOverviewWindow;
        Workspace.prototype._isOverviewWindow = function (win: any) {
            let meta_win = win;
            if (GNOME_VERSION?.startsWith('3.36')) meta_win = win.get_meta_window();
            return is_valid_minimize_to_tray(meta_win, ext) || default_isoverviewwindow_ws(win);
        };
    }

    // Handle _getCaption errors
    if (GNOME_VERSION?.startsWith('3.36')) {
        // imports.ui.windowPreview is not in 3.36,
        // _getCaption() is still in workspace.js
        if (!default_getcaption_workspace) {
            default_getcaption_workspace = Workspace.prototype._getCaption;
            // 3.36 _getCaption
            Workspace.prototype._getCaption = function () {
                let metaWindow = this._windowClone.metaWindow;
                if (metaWindow.title) return metaWindow.title;

                let tracker = Shell.WindowTracker.get_default();
                let app = tracker.get_window_app(metaWindow);
                return app ? app.get_name() : '';
            };
        }
    } else {
        if (!default_getcaption_windowpreview) {
            default_getcaption_windowpreview = WindowPreview.prototype._getCaption;
            log.debug(`override workspace._getCaption`);
            // 3.38 _getCaption
            WindowPreview.prototype._getCaption = function () {
                if (this.metaWindow.title) return this.metaWindow.title;

                let tracker = Shell.WindowTracker.get_default();
                let app = tracker.get_window_app(this.metaWindow);
                return app ? app.get_name() : '';
            };
        }
    }

    // Handle the workspace thumbnail
    if (!default_isoverviewwindow_ws_thumbnail) {
        default_isoverviewwindow_ws_thumbnail = WorkspaceThumbnail.prototype._isOverviewWindow;
        WorkspaceThumbnail.prototype._isOverviewWindow = function (win: any) {
            let meta_win = win.get_meta_window();
            return is_valid_minimize_to_tray(meta_win, ext) || default_isoverviewwindow_ws_thumbnail(win);
        };
    }

    // let cfg = ext.conf;

    // Handle switch-applications
    // if (!default_init_appswitcher) {
    //   default_init_appswitcher = AppSwitcher.prototype._init;
    //   // Do not use the Shell.AppSystem apps
    //   AppSwitcher.prototype._init = function (_apps: any, altTabPopup: any) {
    //     // Simulate super._init(true);
    //     SwitcherList.prototype._init.call(this, true);
    //     this.icons = [];
    //     this._arrows = [];

    //     let windowTracker = Shell.WindowTracker.get_default();
    //     let settings = new Gio.Settings({ schema_id: 'org.gnome.shell.app-switcher' });

    //     let workspace = null;
    //     if (settings.get_boolean('current-workspace-only')) {
    //       let workspaceManager = global.workspace_manager;
    //       workspace = workspaceManager.get_active_workspace();
    //     }

    //     let allWindows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, workspace);
    //     // Remove duplicate app names after including skip task bar windows too
    //     // E.g. Extensions instance plus when opening an extensions prefs window
    //     // Or Android windows when alt-tabbing (depends on where switch apps is bound)
    //     let allWindowsWithSkipTaskBar = allWindows.filter((w, i, a) => {
    //       let app: any = windowTracker.get_window_app(w);
    //       return (
    //         i ===
    //         a.findIndex(wi => {
    //           let w_app: any = windowTracker.get_window_app(wi);
    //           return app && w_app ? app.get_name() === w_app.get_name() : false;
    //         })
    //       );
    //     });

    //     // This block collects the windows associated to an app icon
    //     for (let i = 0; i < allWindowsWithSkipTaskBar.length; i++) {
    //       let meta_win = allWindowsWithSkipTaskBar[i];
    //       let show_skiptb = !cfg.skiptaskbar_shall_hide(meta_win);
    //       if (meta_win.is_skip_taskbar() && !show_skiptb) continue;
    //       let appIcon = new AppIcon(windowTracker.get_window_app(meta_win));
    //       appIcon.cachedWindows = allWindows.filter(
    //         w => windowTracker.get_window_app(w) === appIcon.app
    //       );
    //       if (appIcon.cachedWindows.length > 0) this._addIcon(appIcon);
    //     }

    //     this._curApp = -1;
    //     this._altTabPopup = altTabPopup;
    //     this._mouseTimeOutId = 0;

    //     this.connect('destroy', this._onDestroy.bind(this));
    //   };
    // }

    // Handle switch-windows
    if (!default_getwindowlist_windowswitcher) {
        default_getwindowlist_windowswitcher = WindowSwitcherPopup.prototype._getWindowList;
        WindowSwitcherPopup.prototype._getWindowList = function () {
            let workspace = null;

            if (this._settings.get_boolean('current-workspace-only')) {
                let workspaceManager = global.workspace_manager;
                workspace = workspaceManager.get_active_workspace();
            }

            let windows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, workspace);
            return windows
                .map((w) => {
                    let meta_win = w.is_attached_dialog() ? w.get_transient_for() : w;
                    if (meta_win) {
                        if (!meta_win.skip_taskbar || is_valid_minimize_to_tray(meta_win, ext)) {
                            return meta_win;
                        }
                    }
                    return null;
                })
                .filter((w, i, a) => w != null && a.indexOf(w) == i);
        };
    }
}

/**
 * This is the cleanup/restore of the decorator for skip_taskbar when pop-shell
 * is disabled.
 * Should only be called on extension#disable()
 *
 * Default functions should be checked if they exist,
 * especially when skip taskbar setting was left on during an update
 *
 */
function _hide_skip_taskbar_windows() {
    if (default_isoverviewwindow_ws) {
        Workspace.prototype._isOverviewWindow = default_isoverviewwindow_ws;
        default_isoverviewwindow_ws = null;
    }

    if (GNOME_VERSION?.startsWith('3.36')) {
        if (default_getcaption_workspace) {
            Workspace.prototype._getCaption = default_getcaption_workspace;
            default_getcaption_workspace = null;
        }
    } else {
        if (default_getcaption_windowpreview) {
            WindowPreview.prototype._getCaption = default_getcaption_windowpreview;
            default_getcaption_windowpreview = null;
        }
    }

    if (default_isoverviewwindow_ws_thumbnail) {
        WorkspaceThumbnail.prototype._isOverviewWindow = default_isoverviewwindow_ws_thumbnail;
        default_isoverviewwindow_ws_thumbnail = null;
    }

    if (default_init_appswitcher) {
        // AppSwitcher.prototype._init = default_init_appswitcher;
        default_init_appswitcher = null;
    }

    if (default_getwindowlist_windowswitcher) {
        WindowSwitcherPopup.prototype._getWindowList = default_getwindowlist_windowswitcher;
        default_getwindowlist_windowswitcher = null;
    }
}

/**
 * Moved skip task bar checking on this function/method
 * Synchronized with ShellTracker type checks and watch out for attached dialogs
 *
 * Thanks to Bananaman and upstream gnome-shell devs for the information
 *
 * https://github.com/pop-os/shell/issues/1251
 */
function is_valid_minimize_to_tray(meta_win: Meta.Window, ext: Ext) {
    let cfg = ext.conf;
    let valid_min_to_tray = false;
    switch (meta_win.window_type) {
        case Meta.WindowType.NORMAL:
        case Meta.WindowType.UTILITY: // Gimp (Non-Single Window Mode)
            // Don't track OR (override redirect)-windows since those are never
            // allowed to be window managed:
            valid_min_to_tray = !meta_win.is_override_redirect();
            break;
    }

    let gnome_shell_wm_class = meta_win.get_wm_class() === 'Gjs' || meta_win.get_wm_class() === 'Gnome-shell';
    let show_skiptb = !cfg.skiptaskbar_shall_hide(meta_win);

    valid_min_to_tray =
        valid_min_to_tray &&
        !meta_win.is_attached_dialog() &&
        show_skiptb &&
        meta_win.skip_taskbar &&
        meta_win.get_wm_class() !== null &&
        !gnome_shell_wm_class;

    return valid_min_to_tray;
}
