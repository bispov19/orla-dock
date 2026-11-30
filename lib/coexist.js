// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// coexist.js — o que a Orla conta às outras extensões (docs/COEXISTENCIA.md).
//
//   const orla = Main.extensionManager.lookup('orla-dock@viniciusbispo19')?.stateObj;
//   orla?.coexist?.version              contrato atual: 1
//   orla?.coexist?.ownsMinimize         a Orla anima minimizar/restaurar
//   orla?.coexist?.animating            a dock ou um Gênio está animando AGORA
//   window._orlaAnimating               esta Meta.Window está num Gênio
//   actor._orlaOwned                    ator criado pela Orla: não mexer
//
// É só leitura e sem sinais: quem quiser esperar confere antes de cada quadro
// (Meta.LaterType.BEFORE_REDRAW), só enquanto a animação dura.

export class Coexistence {
    constructor() {
        this.version = 1;
        this._manager = null;
    }

    attach(manager) {
        this._manager = manager;
    }

    detach() {
        this._manager = null;
    }

    get ownsMinimize() {
        return this._manager !== null;
    }

    get animating() {
        const m = this._manager;
        return Boolean(m) && (m.minimizeEffects.busy || m.docks.some(dock => dock.animating));
    }
}
