// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// materialPrefs.js — na aba Desfoque: o material (Vidro, Liquid Glass, os
// estilos do Aero Blur, "Seguir o Aero Blur"), o Liquid Glass, a qualidade e o
// vidro de cada menu da dock.
//
// Passar o mouse sobre um material mostra a prévia dele antes de escolher;
// clicar aplica; "Reverter" volta ao que estava ao abrir as preferências.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {AERO_LOOKS, AERO_SCHEMA, AERO_UUID, LIQUID_PRESETS, SURFACES, fullStyle, readAeroPresets,
    readSurfaces} from '../lib/material.js';
import {BlurPreview} from './blurPreview.js';
import {group} from './rows.js';

const N_ = text => text;

/** Nomes dos estilos do Aero Blur (os mesmos de lá). */
export const AERO_LOOK_NAMES = {
    standard: [N_('Standard'), N_('The tone of Blur my Shell')],
    liquid: [N_('Liquid Glass'), N_('Aero Blur\'s liquid glass')],
    glass: [N_('Glass'), N_('Clear, with a fine border')],
    simple: [N_('Simple blur'), N_('Just the blur')],
    acrylic: [N_('Acrylic'), N_('Dense and tinted')],
    dark: [N_('Dark frosted'), N_('Deep and dark')],
    mist: [N_('Mist'), N_('Soft and bright')],
};

export const SURFACE_NAMES = {
    'start-menu': N_('Start Menu'),
    'menus': N_('Right-click menus'),
    'stacks': N_('Downloads and Trash stacks'),
    'previews': N_('Window previews'),
    'tooltips': N_('Labels'),
};

/** As chaves que "Reverter" desfaz. */
const REVERT_KEYS = ['blur-material', 'blur-liquid-preset', 'blur-liquid-style', 'blur-quality', 'blur-surfaces'];

/** As opções do Aero Blur, se ele está instalado (ativo ou não), e se está ativo. */
export function aeroInfo() {
    const shell = new Gio.Settings({schema_id: 'org.gnome.shell'});
    const active = !shell.get_boolean('disable-user-extensions') &&
        shell.get_strv('enabled-extensions').includes(AERO_UUID) &&
        !shell.get_strv('disabled-extensions').includes(AERO_UUID);
    for (const dir of [GLib.get_user_data_dir(), ...GLib.get_system_data_dirs()]) {
        const path = GLib.build_filenamev([dir, 'gnome-shell', 'extensions', AERO_UUID, 'schemas']);
        if (!GLib.file_test(GLib.build_filenamev([path, 'gschemas.compiled']), GLib.FileTest.EXISTS))
            continue;
        try {
            const schema = Gio.SettingsSchemaSource.new_from_directory(path,
                Gio.SettingsSchemaSource.get_default(), false).lookup(AERO_SCHEMA, false);
            if (schema)
                return {settings: new Gio.Settings({settings_schema: schema}), active, shell};
        } catch {
        }
    }
    return {settings: null, active: false, shell};
}

/** Os materiais para escolher: [{id, name, description}]. */
export function materialChoices(aero) {
    const list = [];
    if (aero.settings)
        list.push({id: 'follow-aero', name: _('Follow Aero Blur'), description: _('Its material, live')});
    list.push({id: 'glass', name: _('Orla glass'), description: _('Orla\'s lens and adaptive tone')});
    list.push({id: 'liquid', name: _('Liquid Glass'), description: _('Native, with or without Aero Blur')});
    for (const look of AERO_LOOKS) {
        if (look.id === 'liquid')
            continue;
        const [name, description] = AERO_LOOK_NAMES[look.id];
        list.push({id: `aero-${look.id}`, name: _(name), description: _(description)});
    }
    for (const preset of readAeroPresets(aero.settings)) {
        if (!preset.id.startsWith('look-'))
            list.push({id: `aero-preset:${preset.id}`, name: preset.name, description: _('Saved in Aero Blur')});
    }
    return list;
}

/**
 * O material da dock em cartões. Passar o mouse mostra a prévia; clicar
 * escolhe.
 */
export function materialGroup(page, binder, preview, aero) {
    const settings = binder.settings;
    const grp = group(page, _('Material'), aero.settings
        ? (aero.active ? _('Aero Blur is on: "Follow Aero Blur" uses its material; any other is this Dock\'s own')
            : _('Aero Blur is installed but off: "Follow Aero Blur" uses Orla\'s glass until it is on'))
        : _('Each one works on its own; with Aero Blur installed, the Dock can also follow it'));

    // Reverter: volta ao que estava ao abrir esta janela.
    const saved = Object.fromEntries([...REVERT_KEYS, ...BLUR_CLASSIC_KEYS].map(k => [k, settings.get_value(k)]));
    const revert = new Gtk.Button({label: _('Revert'), valign: Gtk.Align.CENTER, css_classes: ['flat'],
        tooltip_text: _('Back to the values from when this window opened')});
    revert.connect('clicked', () => {
        for (const [key, value] of Object.entries(saved))
            settings.set_value(key, value);
    });
    grp.set_header_suffix(revert);

    const flow = new Gtk.FlowBox({
        selection_mode: Gtk.SelectionMode.NONE, homogeneous: true,
        min_children_per_line: 2, max_children_per_line: 4, column_spacing: 6, row_spacing: 6,
        margin_top: 8, margin_bottom: 8, margin_start: 8, margin_end: 8,
    });
    const cards = [];
    for (const choice of materialChoices(aero)) {
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 2, margin_top: 6, margin_bottom: 6});
        box.append(new Gtk.Label({label: choice.name, xalign: 0, css_classes: ['heading']}));
        box.append(new Gtk.Label({label: choice.description, xalign: 0, wrap: true, css_classes: ['caption', 'dim-label']}));
        const button = new Gtk.ToggleButton({child: box, css_classes: ['flat', 'orla-material-card']});
        button.connect('clicked', () => {
            settings.set_string('blur-material', choice.id);
            sync();
        });
        const hover = new Gtk.EventControllerMotion();
        hover.connect('enter', () => preview.previewMaterial(choice.id));
        hover.connect('leave', () => preview.previewMaterial(null));
        button.add_controller(hover);
        cards.push({id: choice.id, button});
        flow.append(button);
    }
    function sync() {
        const current = settings.get_string('blur-material');
        for (const card of cards)
            card.button.active = card.id === current;
    }
    binder._watch('blur-material', sync);
    sync();
    grp.add(new Adw.PreferencesRow({activatable: false, child: flow}));

    // Qualidade (vale para a dock e os menus).
    const quality = new Adw.ActionRow({title: _('Effect quality'),
        subtitle: _('Economy uses a smaller blur and a simpler lens: lighter on integrated graphics')});
    const toggles = new Adw.ToggleGroup({homogeneous: true, margin_top: 4, margin_bottom: 10, margin_start: 10, margin_end: 10});
    toggles.add(new Adw.Toggle({name: 'high', label: _('High')}));
    toggles.add(new Adw.Toggle({name: 'balanced', label: _('Balanced')}));
    toggles.add(new Adw.Toggle({name: 'economy', label: _('Economy')}));
    toggles.connect('notify::active-name', () => {
        if (toggles.active_name && settings.get_string('blur-quality') !== toggles.active_name)
            settings.set_string('blur-quality', toggles.active_name);
    });
    const syncQuality = () => (toggles.active_name = settings.get_string('blur-quality'));
    binder._watch('blur-quality', syncQuality);
    syncQuality();
    grp.add(quality);
    grp.add(new Adw.PreferencesRow({activatable: false, child: toggles}));
    return grp;
}

/** As chaves do vidro clássico (para Reverter). */
export const BLUR_CLASSIC_KEYS = ['blur-brightness', 'blur-adaptive', 'blur-tint-color', 'blur-tint-opacity',
    'blur-intensity', 'blur-vibrancy', 'blur-refraction', 'blur-dispersion', 'blur-sheen', 'blur-border-glow',
    'blur-highlight-angle', 'blur-grain'];

// ---------- Controles de um estilo guardado em JSON ----------

function readJson(settings, key) {
    try {
        const value = JSON.parse(settings.get_string(key));
        return value && typeof value === 'object' ? value : {};
    } catch {
        return {};
    }
}

/**
 * Um controle deslizante de um valor dentro de um estilo em JSON. `read` e
 * `write` dão e guardam o estilo inteiro.
 */
function styleSlider({title, subtitle, key, lower, upper, step, digits = 2, read, write, watch}) {
    const row = new Adw.ActionRow({title, subtitle: subtitle ?? ''});
    const adjustment = new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5});
    const scale = new Gtk.Scale({adjustment, digits, draw_value: true, hexpand: true, width_request: 220,
        valign: Gtk.Align.CENTER});
    let syncing = false;
    const sync = () => {
        syncing = true;
        adjustment.value = read()[key] ?? lower;
        syncing = false;
    };
    // Um valor por quadro, por mais rápido que o controle seja arrastado.
    let tick = 0;
    adjustment.connect('value-changed', () => {
        if (syncing || tick)
            return;
        tick = scale.add_tick_callback(() => {
            tick = 0;
            write({...read(), [key]: digits === 0 ? Math.round(adjustment.value) : adjustment.value});
            return GLib.SOURCE_REMOVE;
        });
    });
    watch(sync);
    sync();
    row.add_suffix(scale);
    return row;
}

/** Um seletor de cor (rgb(…)) dentro de um estilo em JSON. */
function styleColor({title, key, read, write, watch}) {
    const row = new Adw.ActionRow({title});
    const button = new Gtk.ColorDialogButton({dialog: new Gtk.ColorDialog({with_alpha: false}), valign: Gtk.Align.CENTER});
    let syncing = false;
    const sync = () => {
        syncing = true;
        const rgba = new Gdk.RGBA();
        rgba.parse(read()[key] ?? 'rgb(255,255,255)');
        button.rgba = rgba;
        syncing = false;
    };
    button.connect('notify::rgba', () => {
        if (syncing)
            return;
        const c = button.rgba;
        write({...read(), [key]: `rgb(${Math.round(c.red * 255)},${Math.round(c.green * 255)},${Math.round(c.blue * 255)})`});
    });
    watch(sync);
    sync();
    row.add_suffix(button);
    return row;
}

/** Os controles de um estilo no formato do Aero Blur. */
function styleControls(add, opts) {
    const p = {lower: 0, upper: 1, step: 0.05};
    add(styleSlider({...opts, ...p, key: 'liquid-intensity', title: _('Refraction'),
        subtitle: _('How much the edge bends what is behind it')}));
    add(styleSlider({...opts, ...p, key: 'liquid-glare', title: _('Edge highlight'),
        subtitle: _('The thin light on the rim')}));
    add(styleSlider({...opts, ...p, key: 'liquid-edge-glow', title: _('Edge glow'),
        subtitle: _('Colours get more vivid near the rim')}));
    add(styleSlider({...opts, lower: 0, upper: 80, step: 1, digits: 0, key: 'blur-radius', title: _('Blur')}));
    add(styleSlider({...opts, lower: 0.5, upper: 2, step: 0.05, key: 'saturation', title: _('Vibrancy')}));
    add(styleColor({...opts, key: 'tint-color', title: _('Tint')}));
    add(styleSlider({...opts, ...p, key: 'tint-opacity', title: _('Tint strength')}));
    add(styleSlider({...opts, lower: 0.3, upper: 1.6, step: 0.02, key: 'brightness', title: _('Brightness')}));
    add(styleSlider({...opts, lower: 0.3, upper: 1, step: 0.02, key: 'opacity', title: _('Opacity')}));
}

/** O Liquid Glass: claro, escuro, neutro ou personalizado. */
export function liquidGroup(page, binder) {
    const settings = binder.settings;
    const grp = group(page, _('Liquid Glass'), _('A lens at the edge, a fine highlight and a clear body'));
    const restore = new Gtk.Button({label: _('Restore default'), valign: Gtk.Align.CENTER, css_classes: ['flat']});
    restore.connect('clicked', () => {
        settings.reset('blur-liquid-preset');
        settings.reset('blur-liquid-style');
    });
    grp.set_header_suffix(restore);

    const presets = new Adw.ToggleGroup({homogeneous: true, margin_top: 10, margin_bottom: 10, margin_start: 10, margin_end: 10});
    for (const [id, label] of [['neutral', _('Neutral')], ['light', _('Light')], ['dark', _('Dark')], ['custom', _('Custom')]])
        presets.add(new Adw.Toggle({name: id, label}));
    presets.connect('notify::active-name', () => {
        const id = presets.active_name;
        if (!id || settings.get_string('blur-liquid-preset') === id)
            return;
        if (id === 'custom' && settings.get_string('blur-liquid-style') === '{}') {
            const from = LIQUID_PRESETS[settings.get_string('blur-liquid-preset')] ?? LIQUID_PRESETS.neutral;
            settings.set_string('blur-liquid-style', JSON.stringify(from));
        }
        settings.set_string('blur-liquid-preset', id);
    });
    const syncPresets = () => (presets.active_name = settings.get_string('blur-liquid-preset'));
    binder._watch('blur-liquid-preset', syncPresets);
    syncPresets();
    grp.add(new Adw.PreferencesRow({activatable: false, child: presets}));

    // Mexer num controle passa para "Personalizado", a partir do preset atual.
    const read = () => {
        const preset = settings.get_string('blur-liquid-preset');
        // O estilo completo (com o base do Aero Blur): todo controle tem valor.
        return preset === 'custom'
            ? fullStyle(LIQUID_PRESETS.neutral, readJson(settings, 'blur-liquid-style'))
            : fullStyle(LIQUID_PRESETS[preset] ?? LIQUID_PRESETS.neutral);
    };
    const write = style => {
        settings.set_string('blur-liquid-style', JSON.stringify(style));
        if (settings.get_string('blur-liquid-preset') !== 'custom')
            settings.set_string('blur-liquid-preset', 'custom');
    };
    const watch = fn => ['blur-liquid-preset', 'blur-liquid-style'].forEach(k => binder._watch(k, fn));
    styleControls(row => grp.add(row), {read, write, watch});
    return grp;
}

/** Um estilo pronto do Aero Blur: não há o que ajustar aqui. */
export function aeroLookGroup(page) {
    return group(page, _('Aero Blur style'),
        _('The same values as in Aero Blur. To fine-tune, choose Liquid Glass or Glass, or edit it in Aero Blur'));
}

/** O vidro de cada menu e popup da dock. */
export function surfacesGroup(page, binder, extensionPath, aero) {
    const settings = binder.settings;
    const grp = group(page, _('Dock menus and popups'),
        _('Each one follows the Dock, or has its own material'));
    const read = () => readSurfaces(settings);
    const write = all => settings.set_string('blur-surfaces', JSON.stringify(all));

    const buttons = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
    const restore = new Gtk.Button({label: _('Restore default'), css_classes: ['flat']});
    restore.connect('clicked', () => settings.reset('blur-surfaces'));
    buttons.append(restore);
    grp.set_header_suffix(buttons);

    const choices = materialChoices(aero);
    for (const {id} of SURFACES) {
        const expander = new Adw.ExpanderRow({title: _(SURFACE_NAMES[id]), show_enable_switch: true,
            subtitle: _('Off: follows the Dock')});
        const preview = new BlurPreview(settings, extensionPath, {surface: id, aero: aero.settings, compact: true});
        expander.add_row(new Adw.PreferencesRow({activatable: false, child: preview}));

        const combo = new Adw.ComboRow({title: _('Material'),
            model: Gtk.StringList.new(choices.filter(c => c.id !== 'follow-aero' || aero.settings).map(c => c.name))});
        const ids = choices.filter(c => c.id !== 'follow-aero' || aero.settings).map(c => c.id);
        expander.add_row(combo);

        const readStyle = () => ({...(read()[id]?.style ?? {})});
        const writeStyle = style => {
            const all = read();
            all[id] = {...(all[id] ?? {}), follow: false, style};
            write(all);
        };
        const watch = fn => binder._watch('blur-surfaces', fn);
        styleControls(row => expander.add_row(row), {read: () => ({...defaultsFor(read()[id]), ...readStyle()}),
            write: writeStyle, watch});

        const all = new Gtk.Button({label: _('Apply to all'), halign: Gtk.Align.END, css_classes: ['flat'],
            margin_top: 6, margin_bottom: 6, margin_end: 6});
        all.connect('clicked', () => {
            const current = read()[id] ?? {};
            const next = {};
            for (const s of SURFACES)
                next[s.id] = {...current};
            write(next);
        });
        expander.add_row(new Adw.PreferencesRow({activatable: false, child: all}));

        let syncing = false;
        const sync = () => {
            syncing = true;
            const own = read()[id];
            expander.enable_expansion = Boolean(own && own.follow === false);
            const index = ids.indexOf(own?.material ?? 'liquid');
            combo.selected = index >= 0 ? index : 0;
            syncing = false;
        };
        expander.connect('notify::enable-expansion', () => {
            if (syncing)
                return;
            const all = read();
            all[id] = {...(all[id] ?? {material: 'liquid'}), follow: !expander.enable_expansion};
            write(all);
        });
        combo.connect('notify::selected', () => {
            if (syncing)
                return;
            const all = read();
            all[id] = {...(all[id] ?? {}), follow: false, material: ids[combo.selected]};
            write(all);
        });
        binder._watch('blur-surfaces', sync);
        sync();
        grp.add(expander);
    }
    return grp;
}

/** Os valores de partida dos controles de uma superfície. */
function defaultsFor(own) {
    const material = own?.material ?? 'liquid';
    const look = AERO_LOOKS.find(l => `aero-${l.id}` === material);
    return fullStyle(look && material !== 'liquid' ? look.style : LIQUID_PRESETS.neutral);
}
