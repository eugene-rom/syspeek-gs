/* global global */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const COL_IDLE = 3;
const COL_IOWAIT = 4;
const MIN_CPU_COLS = 5;
// user, nice, system, idle, iowait, irq, softirq, steal (excludes guest & guest_nice)
const MAX_CPU_COLS = 8;
const TEXT_SYSPEEK = 'SysPeek';
const TEXT_CPU = 'CPU: ';
const UPDATE_INTERVAL_SEC = 1;

const SYSMON_APPS = [
    // old GNOME System Monitor desktop file name
    'gnome-system-monitor.desktop',
    // new name
    'org.gnome.SystemMonitor.desktop',
    // "Resources" is default system monitor in Ubuntu since 26.04
    'net.nokyan.Resources.desktop',
    // "Resources" is GNOME app now (Ubuntu 26.10)
    'org.gnome.Resources.desktop',
    // Mission Center
    'io.missioncenter.MissionCenter.desktop'
];

class SysPeekGSBtn extends PanelMenu.Button
{
    static {
        GObject.registerClass( this );
    }

    constructor( path )
    {
        super( 0.5, TEXT_SYSPEEK );

        this._lastTotal = 0;
        this._lastBusy = 0;
        this._hasBaseline = false;
        this._percentage = 0;
        this._iconIndex = 0;
        this._sourceId = null;
        this._input = null;
        this._sysmonApp = null;

        try {
            const statFile = Gio.File.new_for_path( '/proc/stat' );
            this._input = Gio.DataInputStream.new( statFile.read( null ) );
        }
        catch ( e ) {
            console.error( '[syspeek-gs] Failed to open /proc/stat:', e );
        }

        this._gicons = [ ];
        for ( let i = 0; i <= 100; i += 10 ) {
            const iconFile = Gio.File.new_for_path( `${path}/icons/syspeek-${i}-symbolic.svg` );
            this._gicons.push( Gio.FileIcon.new( iconFile ) );
        }

        this._icon = new St.Icon( {
                gicon: this._gicons[0],
                style_class: 'system-status-icon syspeek-icon'
            } );
        this.add_child( this._icon );

        this._sysmonItem = new PopupMenu.PopupMenuItem( '' );
        this._sysmonItem.connect( 'activate', ( _item, event ) => {
                this._launchSysmon( event );
            } );
        this.menu.addMenuItem( this._sysmonItem );

        this._micpu = new PopupMenu.PopupMenuItem( this._formatCpuText( 0 ), {
                activate: false,
                hover: false,
                can_focus: false
            } );
        this._micpu.track_hover = false;
        this.menu.addMenuItem( this._micpu );

        this._syncSysmonApp();
        Shell.AppSystem.get_default().connectObject( 'installed-changed', () => this._syncSysmonApp(), this );

        this.menu.connectObject( 'open-state-changed', ( _menu, isOpen ) => {
                        if ( isOpen ) {
                            this._updateMenuLabel();
                        }
                }, this );

        // GNOME 49+ uses Clutter.ClickGesture on PanelMenu.Button
        if ( this._clickGesture )
        {
            this._clickGesture.connect( 'may-recognize',
                    gesture => gesture.get_button() !== Clutter.BUTTON_MIDDLE || this._sysmonApp === null );

            const middleClickGesture = new Clutter.ClickGesture( {
                required_button: Clutter.BUTTON_MIDDLE,
                recognize_on_press: true
            } );
            middleClickGesture.connect( 'recognize', () => {
                if ( this._launchSysmon( Clutter.get_current_event() ) ) {
                    this.menu.close();
                }
            } );
            this.add_action( middleClickGesture );
        }
        else
        {
            // Fallback middle-click handling for GNOME 45-48 (before Clutter.ClickGesture)
            this.connect( 'captured-event', ( _actor, event ) => {
                if ( event.type() === Clutter.EventType.BUTTON_PRESS &&
                        event.get_button() === Clutter.BUTTON_MIDDLE )
                {
                    if ( this._launchSysmon( event ) ) {
                        this.menu.close();
                        return Clutter.EVENT_STOP;
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            } );
        }

        if ( this._input ) {
            this._sampleBaseline();
            this._sourceId = GLib.timeout_add_seconds( GLib.PRIORITY_DEFAULT, UPDATE_INTERVAL_SEC, () => this._readStat() );
        }
    }

    _onDestroy()
    {
        if ( this._sourceId !== null ) {
            GLib.Source.remove( this._sourceId );
            this._sourceId = null;
        }

        Shell.AppSystem.get_default().disconnectObject( this );
        this.menu?.disconnectObject( this );

        if ( this._input )
        {
            try {
                this._input.close( null );
            }
            catch ( e ) {
                console.error( '[syspeek-gs] Failed to close /proc/stat:', e );
            }
            this._input = null;
        }

        this._sysmonApp = null;
        this._gicons = null;
        super._onDestroy();
    }

    _formatCpuText( percentage ) {
        return `${TEXT_CPU}${percentage.toFixed( 1 )}%`;
    }

    _updateMenuLabel() {
        this._micpu.label.set_text( this._formatCpuText( this._percentage ) );
    }

    _update( percentage )
    {
        this._percentage = percentage;

        const iconIndex = Math.max( 0, Math.min( this._gicons.length - 1, Math.round( percentage / 10 ) ) );
        if ( iconIndex !== this._iconIndex ) {
            this._iconIndex = iconIndex;
            this._icon.gicon = this._gicons[iconIndex];
        }

        if ( this.menu.isOpen ) {
            this._updateMenuLabel();
        }
    }

    _parseCpuLine( line )
    {
        const parts = line.trim().split( /\s+/ );
        if ( parts[0] !== 'cpu' ) {
            return null;
        }

        const stats = parts.slice( 1, 1 + MAX_CPU_COLS ).map( Number );
        if ( stats.length < MIN_CPU_COLS || !stats.every( Number.isFinite ) ) {
            return null;
        }

        return stats;
    }

    _readCpuTimes()
    {
        if ( !this._input ) {
            return null;
        }

        try
        {
            this._input.seek( 0, GLib.SeekType.SET, null );
            const [ line ] = this._input.read_line_utf8( null );
            if ( line === null ) {
                return null;
            }

            const stats = this._parseCpuLine( line );
            if ( !stats ) {
                return null;
            }

            const total = stats.reduce( ( a, b ) => a + b, 0 );
            const idle = stats[COL_IDLE] + stats[COL_IOWAIT];
            const busy = total - idle;
            return { total, busy };
        }
        catch ( e ) {
            console.error( '[syspeek-gs] Failed to read /proc/stat:', e );
            return null;
        }
    }

    _sampleBaseline()
    {
        const sample = this._readCpuTimes();
        if ( sample ) {
            this._lastTotal = sample.total;
            this._lastBusy = sample.busy;
            this._hasBaseline = true;
        }
    }

    _readStat()
    {
        if ( !this._input ) {
            this._sourceId = null;
            return GLib.SOURCE_REMOVE;
        }

        const sample = this._readCpuTimes();
        if ( !sample ) {
            return GLib.SOURCE_CONTINUE;
        }

        if ( this._hasBaseline )
        {
            const deltaTotal = sample.total - this._lastTotal;
            const deltaBusy = sample.busy - this._lastBusy;

            let percentage = 0;
            if ( deltaTotal > 0 && deltaBusy > 0 ) {
                percentage = Math.max( 0, Math.min( 100, ( deltaBusy / deltaTotal ) * 100 ) );
            }

            this._update( percentage );
        }
        else {
            this._hasBaseline = true;
        }

        this._lastTotal = sample.total;
        this._lastBusy = sample.busy;

        return GLib.SOURCE_CONTINUE;
    }

    _getSysmonApp()
    {
        const appSystem = Shell.AppSystem.get_default();
        for ( const desktopId of SYSMON_APPS )
        {
            const app = appSystem.lookup_app( desktopId );
            if ( app ) {
                return app;
            }
        }
        return null;
    }

    _syncSysmonApp()
    {
        this._sysmonApp = this._getSysmonApp();
        if ( this._sysmonApp ) {
            this._sysmonItem.label.set_text( `${this._sysmonApp.get_name()}...` );
            this._sysmonItem.visible = true;
        }
        else {
            this._sysmonItem.visible = false;
        }
    }

    _launchSysmon( event )
    {
        if ( !this._sysmonApp ) {
            return false;
        }

        const timestamp = event?.get_time?.() ?? global.get_current_time();
        this._sysmonApp.activate_full( -1, timestamp );
        return true;
    }
}

export default class SysPeekGS extends Extension
{
    enable() {
        this._syspeek = new SysPeekGSBtn( this.path );
        Main.panel.addToStatusArea( this.uuid, this._syspeek );
    }

    disable() {
        this._syspeek?.destroy();
        this._syspeek = null;
    }
}
