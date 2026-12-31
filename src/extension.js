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
const TEXT_MEMORY = 'Memory: ';
const TEXT_SWAP = 'Swap: ';
const SIZE_UNITS = [ 'KiB', 'MiB', 'GiB', 'TiB' ];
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
        this._lastCores = new Map();
        this._hasBaseline = false;
        this._percentage = 0;
        this._corePercentages = new Map();
        this._coreValueLabels = new Map();
        this._iconIndex = 0;
        this._sourceId = null;
        this._input = null;
        this._memInput = null;
        this._sysmonApp = null;

        try {
            const statFile = Gio.File.new_for_path( '/proc/stat' );
            this._input = Gio.DataInputStream.new( statFile.read( null ) );
        }
        catch ( e ) {
            console.error( '[syspeek-gs] Failed to open /proc/stat:', e );
        }

        try {
            const memFile = Gio.File.new_for_path( '/proc/meminfo' );
            this._memInput = Gio.DataInputStream.new( memFile.read( null ) );
        }
        catch ( e ) {
            console.error( '[syspeek-gs] Failed to open /proc/meminfo:', e );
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
        this.menu.addMenuItem( new PopupMenu.PopupSeparatorMenuItem() );

        this._micpu = new PopupMenu.PopupSubMenuMenuItem( this._formatCpuText( 0 ) );
        this._micpu.label.add_style_class_name( 'syspeek-tnum' );
        this.menu.addMenuItem( this._micpu );
        this.menu.addMenuItem( new PopupMenu.PopupSeparatorMenuItem() );

        this._mimem = this._createInfoItem( `${TEXT_MEMORY}—` );
        this.menu.addMenuItem( this._mimem );

        this._miswap = this._createInfoItem( `${TEXT_SWAP}—` );
        this.menu.addMenuItem( this._miswap );

        this._syncSysmonApp();
        Shell.AppSystem.get_default().connectObject( 'installed-changed', () => this._syncSysmonApp(), this );

        this.menu.connectObject( 'open-state-changed', ( _menu, isOpen ) => {
                        if ( isOpen ) {
                            this._updateMenuLabel();
                            this._updateMemLabels();
                            if ( this._micpu.menu.isOpen ) {
                                this._onCoresOpened();
                            }
                        }
                        else {
                            this._clearCoresState();
                        }
                }, this );

        this._micpu.menu.connectObject( 'open-state-changed', ( _menu, isOpen ) => {
                        if ( isOpen ) {
                            this._onCoresOpened();
                        }
                        else {
                            this._clearCoresState();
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
        this._micpu?.menu?.disconnectObject( this );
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

        if ( this._memInput )
        {
            try {
                this._memInput.close( null );
            }
            catch ( e ) {
                console.error( '[syspeek-gs] Failed to close /proc/meminfo:', e );
            }
            this._memInput = null;
        }

        this._sysmonApp = null;
        this._gicons = null;
        this._lastCores?.clear();
        this._corePercentages?.clear();
        this._coreValueLabels?.clear();
        super._onDestroy();
    }

    _createInfoItem( text )
    {
        const item = new PopupMenu.PopupMenuItem( text, {
            activate: false,
            hover: false,
            can_focus: false
        } );
        item.track_hover = false;
        item.label.add_style_class_name( 'syspeek-tnum' );
        return item;
    }

    _formatCpuText( percentage ) {
        return `${TEXT_CPU}${percentage.toFixed( 1 )}%`;
    }

    _formatSize( kib )
    {
        if ( kib === 0 ) {
            return '0 B';
        }

        let value = kib;
        let unitIndex = 0;
        while ( value >= 1024 && unitIndex < SIZE_UNITS.length - 1 ) {
            value /= 1024;
            unitIndex++;
        }
        return `${value.toFixed( 1 )} ${SIZE_UNITS[unitIndex]}`;
    }

    _parseMemInfoValue( line, prefixLen )
    {
        const len = line.length;
        let i = prefixLen;
        while ( i < len && line.charCodeAt( i ) === 32 ) {
            i++;
        }

        const start = i;
        while ( i < len && line.charCodeAt( i ) >= 48 && line.charCodeAt( i ) <= 57 ) {
            i++;
        }

        if ( i === start ) {
            return null;
        }

        const val = Number( line.slice( start, i ) );
        return Number.isFinite( val ) ? val : null;
    }

    _readMemInfo()
    {
        if ( !this._memInput ) {
            return null;
        }

        try
        {
            this._memInput.seek( 0, GLib.SeekType.SET, null );

            let memTotal = null;
            let memAvailable = null;
            let swapTotal = null;
            let swapFree = null;

            while ( memTotal === null || memAvailable === null || swapTotal === null || swapFree === null )
            {
                const [ line ] = this._memInput.read_line_utf8( null );
                if ( line === null ) {
                    break;
                }

                if ( line.startsWith( 'MemTotal:' ) ) {
                    memTotal = this._parseMemInfoValue( line, 9 );
                }
                else if ( line.startsWith( 'MemAvailable:' ) ) {
                    memAvailable = this._parseMemInfoValue( line, 13 );
                }
                else if ( line.startsWith( 'SwapTotal:' ) ) {
                    swapTotal = this._parseMemInfoValue( line, 10 );
                }
                else if ( line.startsWith( 'SwapFree:' ) ) {
                    swapFree = this._parseMemInfoValue( line, 9 );
                }
            }

            if ( memTotal === null || memAvailable === null ) {
                return null;
            }

            const memUsed = Math.max( 0, memTotal - memAvailable );
            const hasSwap = swapTotal !== null && swapFree !== null && swapTotal > 0;
            const swapUsed = hasSwap ? Math.max( 0, swapTotal - swapFree ) : 0;

            return {
                memUsed,
                memTotal,
                swapUsed,
                swapTotal: hasSwap ? swapTotal : 0
            };
        }
        catch ( e ) {
            console.error( '[syspeek-gs] Failed to read /proc/meminfo:', e );
            return null;
        }
    }

    _updateMemLabels()
    {
        const mem = this._readMemInfo();
        if ( !mem ) {
            return;
        }

        this._mimem.label.set_text(
            `${TEXT_MEMORY}${this._formatSize( mem.memUsed )} of ${this._formatSize( mem.memTotal )}`
        );

        if ( mem.swapTotal > 0 ) {
            this._miswap.label.set_text(
                `${TEXT_SWAP}${this._formatSize( mem.swapUsed )} of ${this._formatSize( mem.swapTotal )}`
            );
            this._miswap.visible = true;
        }
        else {
            this._miswap.visible = false;
        }
    }

    _formatCoreValue( pct ) {
        return pct === null || pct === undefined ? '—' : `${pct.toFixed( 1 )}%`;
    }

    _isCoresVisible() {
        return this.menu.isOpen && this._micpu.menu.isOpen;
    }

    _clearCoresState()
    {
        this._lastCores.clear();
        this._corePercentages.clear();
    }

    _onCoresOpened()
    {
        const sample = this._readCpuTimes( true );
        if ( !sample ) {
            return;
        }

        this._lastCores = sample.cores;
        this._corePercentages = new Map();
        for ( const key of sample.cores.keys() ) {
            this._corePercentages.set( key, null );
        }
        this._updateCoreLabels();
    }

    _updateMenuLabel() {
        this._micpu.label.set_text( this._formatCpuText( this._percentage ) );
    }

    _coreListChanged()
    {
        if ( this._coreValueLabels.size !== this._corePercentages.size ) {
            return true;
        }

        for ( const key of this._corePercentages.keys() ) {
            if ( !this._coreValueLabels.has( key ) ) {
                return true;
            }
        }
        return false;
    }

    _syncCoreItems()
    {
        if ( !this._coreListChanged() ) {
            return;
        }

        this._micpu.menu.removeAll();
        this._coreValueLabels.clear();

        for ( const [ key, pct ] of this._corePercentages )
        {
            const coreNum = key.slice( 3 );
            const item = new PopupMenu.PopupBaseMenuItem( {
                activate: false,
                hover: false,
                can_focus: false,
                style_class: 'syspeek-core-item'
            } );
            item.track_hover = false;

            const nameLabel = new St.Label( {
                text: `CPU ${coreNum}`,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER
            } );
            const valueLabel = new St.Label( {
                text: this._formatCoreValue( pct ),
                style_class: 'syspeek-core-value',
                y_align: Clutter.ActorAlign.CENTER
            } );

            item.add_child( nameLabel );
            item.add_child( valueLabel );
            this._micpu.menu.addMenuItem( item );
            this._coreValueLabels.set( key, valueLabel );
        }
    }

    _updateCoreLabels()
    {
        this._syncCoreItems();
        for ( const [ key, valueLabel ] of this._coreValueLabels ) {
            const pct = this._corePercentages.get( key );
            valueLabel.set_text( this._formatCoreValue( pct ) );
        }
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
            this._updateMemLabels();
            if ( this._micpu.menu.isOpen ) {
                this._updateCoreLabels();
            }
        }
    }

    _parseCpuLine( line )
    {
        if ( !line.startsWith( 'cpu' ) ) {
            return null;
        }

        const parts = line.split( ' ' );
        const key = parts[0];
        let count = 0;
        let total = 0;
        let idle = 0;

        for ( let i = 1; i < parts.length && count < MAX_CPU_COLS; i++ )
        {
            const token = parts[i];
            if ( token === '' ) {
                continue;
            }

            const val = Number( token );
            if ( !Number.isFinite( val ) ) {
                return null;
            }

            total += val;
            if ( count === COL_IDLE || count === COL_IOWAIT ) {
                idle += val;
            }
            count++;
        }

        if ( count < MIN_CPU_COLS ) {
            return null;
        }

        return { key, total, busy: total - idle };
    }

    _readCpuTimes( readCores = false )
    {
        if ( !this._input ) {
            return null;
        }

        try
        {
            this._input.seek( 0, GLib.SeekType.SET, null );

            const [ firstLine ] = this._input.read_line_utf8( null );
            if ( firstLine === null ) {
                return null;
            }

            const firstParsed = this._parseCpuLine( firstLine );
            if ( !firstParsed || firstParsed.key !== 'cpu' ) {
                return null;
            }

            const aggregate = { total: firstParsed.total, busy: firstParsed.busy };
            if ( !readCores ) {
                return { aggregate, cores: null };
            }

            const cores = new Map();
            while ( true )
            {
                const [ line ] = this._input.read_line_utf8( null );
                if ( line === null || !line.startsWith( 'cpu' ) ) {
                    break;
                }

                const parsed = this._parseCpuLine( line );
                if ( parsed && parsed.key !== 'cpu' ) {
                    cores.set( parsed.key, { total: parsed.total, busy: parsed.busy } );
                }
            }

            return { aggregate, cores };
        }
        catch ( e ) {
            console.error( '[syspeek-gs] Failed to read /proc/stat:', e );
            return null;
        }
    }

    _calcPercentage( prevTotal, prevBusy, total, busy )
    {
        const deltaTotal = total - prevTotal;
        const deltaBusy = busy - prevBusy;

        if ( deltaTotal > 0 && deltaBusy > 0 ) {
            return Math.max( 0, Math.min( 100, ( deltaBusy / deltaTotal ) * 100 ) );
        }
        return 0;
    }

    _sampleBaseline()
    {
        // Read cores once on startup so the submenu is non-empty and can open
        const sample = this._readCpuTimes( true );
        if ( sample )
        {
            this._lastTotal = sample.aggregate.total;
            this._lastBusy = sample.aggregate.busy;
            this._corePercentages = new Map();
            for ( const key of sample.cores.keys() ) {
                this._corePercentages.set( key, null );
            }
            this._hasBaseline = true;
            this._syncCoreItems();
            this._corePercentages.clear();
        }
    }

    _readStat()
    {
        if ( !this._input ) {
            this._sourceId = null;
            return GLib.SOURCE_REMOVE;
        }

        const readCores = this._isCoresVisible();
        const sample = this._readCpuTimes( readCores );
        if ( !sample ) {
            return GLib.SOURCE_CONTINUE;
        }

        if ( this._hasBaseline )
        {
            const percentage = this._calcPercentage(
                this._lastTotal, this._lastBusy,
                sample.aggregate.total, sample.aggregate.busy
            );

            if ( readCores && sample.cores )
            {
                const nextLastCores = new Map();
                const corePercentages = new Map();
                for ( const [ key, cur ] of sample.cores )
                {
                    const prev = this._lastCores.get( key );
                    if ( prev && cur.total > prev.total ) {
                        const pct = this._calcPercentage( prev.total, prev.busy, cur.total, cur.busy );
                        corePercentages.set( key, pct );
                        nextLastCores.set( key, cur );
                    }
                    else if ( prev ) {
                        corePercentages.set( key, this._corePercentages.get( key ) ?? null );
                        nextLastCores.set( key, prev );
                    }
                    else {
                        corePercentages.set( key, null );
                        nextLastCores.set( key, cur );
                    }
                }

                this._lastCores = nextLastCores;
                this._corePercentages = corePercentages;
            }

            this._update( percentage );
        }
        else {
            this._hasBaseline = true;
        }

        this._lastTotal = sample.aggregate.total;
        this._lastBusy = sample.aggregate.busy;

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
