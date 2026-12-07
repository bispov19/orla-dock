// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// aeroLink.js — o Aero Blur está ativo? E as opções dele (no Shell).
//
// A Orla segue o material do Aero Blur ("Seguir o Aero Blur"), mas é sempre ela
// quem desenha a dock e os menus dela, que levam a classe aero-blur-skip: um
// ator nunca recebe dois vidros (docs/AERO-BLUR.md). O desenho do vidro da
// dock fica com a Orla porque ele tem tamanho fixo durante a ampliação; o
// efeito do Aero Blur acompanha o tamanho do ator e seria refeito a cada
// quadro.
//
// Avisa (`onChanged`) quando o Aero Blur liga, desliga, é recarregado ou muda
// uma opção. Lê as opções direto do GSettings dele (o mesmo que as
// preferências da Orla fazem), então funciona com qualquer versão dele.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';

import {AERO_SCHEMA, AERO_UUID} from './material.js';

/** As opções do Aero Blur a partir da pasta dele, ou null. */
export function aeroSettingsAt(dir) {
    try {
        const path = GLib.build_filenamev([dir, 'schemas']);
        if (!GLib.file_test(GLib.build_filenamev([path, 'gschemas.compiled']), GLib.FileTest.EXISTS))
            return null;
        const source = Gio.SettingsSchemaSource.new_from_directory(path,
            Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup(AERO_SCHEMA, false);
        return schema ? new Gio.Settings({settings_schema: schema}) : null;
    } catch {
        return null;
    }
}

export class AeroLink {
    /** @param {Function} onChanged */
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._settings = null;
        this._sync();
        Main.extensionManager.connectObject('extension-state-changed', (_m, extension) => {
            if (extension.uuid === AERO_UUID)
                this._sync(true);
        }, this);
    }

    /** As opções do Aero Blur, se ele está ativo agora; senão null. */
    get settings() {
        return this._settings;
    }

    _sync(notify = false) {
        const extension = Main.extensionManager.lookup(AERO_UUID);
        const active = extension?.state === ExtensionState.ACTIVE;
        const before = this._settings;
        if (active && !this._settings) {
            this._settings = aeroSettingsAt(extension.path);
            this._settings?.connectObject('changed', () => this._onChanged(), this);
        } else if (!active && this._settings) {
            this._settings.disconnectObject(this);
            this._settings = null;
        }
        if (notify && before !== this._settings)
            this._onChanged();
    }

    destroy() {
        Main.extensionManager.disconnectObject(this);
        this._settings?.disconnectObject(this);
        this._settings = null;
    }
}
