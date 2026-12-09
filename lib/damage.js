// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// damage.js — sabe quando o que fica ATRÁS dos popups pode ter mudado, e onde.
//
// Um contador ("geração") anda sempre que algo que pode estar atrás de um
// popup da dock muda: uma janela desenha um quadro novo, se move, muda de
// tamanho, abre, fecha ou anima; o espaço de trabalho troca; a Visão Geral
// abre ou fecha; os monitores ou o papel de parede mudam; a própria dock se
// redesenha (ampliação, ícone da pilha virando o quadrado com a seta). Cada
// mudança anota o retângulo da tela que mudou, quando se sabe (null = pode
// ser qualquer lugar).
//
// O vidro de um popup guarda a geração do seu desfoque. Enquanto o popup só
// aparece ou some (muda só a opacidade) e nada mudou NA ÁREA DELE, o
// desfoque do quadro anterior vale: abrir um popup custa UM desfoque, não um
// por quadro — mesmo com um vídeo tocando em outro canto da tela ou com o
// ícone da pilha se transformando na dock, ao lado. Só sinais, nenhum
// temporizador. (A mesma ideia do Aero Blur, do mesmo autor.)

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Quantas mudanças ficam anotadas. Mais que isso desde o desfoque guardado
// (um quadro muito movimentado): refaz, por segurança.
const LOG_SIZE = 96;

export class DamageTracker {
    constructor() {
        this.generation = 0;
        this._log = [];
        // Mudança sem lugar conhecido (qualquer canto da tela).
        this.bump = () => this.bumpAt(null);
        // Ao desligar a sessão, o grupo das janelas some antes do disable().
        this._gone = false;
        global.window_group.connectObject(
            'child-added', (_group, actor) => {
                this._watch(actor);
                this.bump();
            },
            'child-removed', this.bump,
            'destroy', () => {
                this._gone = true;
            },
            this);
        for (const actor of global.get_window_actors())
            this._watch(actor);
        global.workspace_manager.connectObject('active-workspace-changed', this.bump, this);
        Main.overview.connectObject('showing', this.bump, 'hiding', this.bump, 'hidden', this.bump, this);
        Main.layoutManager.connectObject('monitors-changed', this.bump, this);
        for (const bg of Main.layoutManager._bgManagers ?? [])
            bg.connectObject?.('changed', this.bump, this);
    }

    /**
     * Algo mudou em `rect` ({x, y, width, height}, no palco) ou, sem rect,
     * em qualquer lugar. `source` diz quem mudou (a dock anota as próprias
     * mudanças; o vidro dela as ignora: elas ficam na frente dele).
     */
    bumpAt(rect, source = null) {
        this.generation++;
        this._log.push({generation: this.generation, rect, source});
        if (this._log.length > LOG_SIZE)
            this._log.shift();
    }

    /**
     * Algo mudou em `rect` depois da geração `since`?
     *
     * @param {number} since
     * @param {object} rect - {x, y, width, height}, no palco
     * @param {object} [ignore] - mudanças desta origem não contam
     */
    changedSince(since, rect, ignore = null) {
        if (since === this.generation)
            return false;
        const log = this._log;
        // A anotação logo depois de `since` já saiu da lista: não dá para saber.
        if (log.length === 0 || log[0].generation > since + 1)
            return true;
        for (let i = log.length - 1; i >= 0 && log[i].generation > since; i--) {
            if (ignore && log[i].source === ignore)
                continue;
            const r = log[i].rect;
            if (!r || (r.x < rect.x + rect.width && rect.x < r.x + r.width &&
                r.y < rect.y + rect.height && rect.y < r.y + r.height))
                return true;
        }
        return false;
    }

    _watch(actor) {
        if (typeof actor.get_meta_window !== 'function')
            return;
        // Um quadro novo da janela: muda só onde ela está.
        const drawn = () => {
            const ext = actor.get_transformed_extents();
            this.bumpAt({x: ext.origin.x, y: ext.origin.y, width: ext.size.width, height: ext.size.height});
        };
        // Lugar, visibilidade e as animações de janela (minimizar, gênio,
        // abrir), que mexem na escala, na translação e na opacidade do ator
        // sem "damaged": o lugar antigo também muda, então vale a tela toda.
        actor.connectObject(
            'damaged', drawn,
            'notify::allocation', this.bump,
            'notify::visible', this.bump,
            'notify::opacity', this.bump,
            'notify::scale-x', this.bump,
            'notify::translation-x', this.bump,
            'notify::translation-y', this.bump,
            this);
    }

    destroy() {
        if (!this._gone) {
            global.window_group.disconnectObject(this);
            for (const actor of global.get_window_actors())
                actor.disconnectObject(this);
        }
        global.workspace_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        for (const bg of Main.layoutManager._bgManagers ?? [])
            bg.disconnectObject?.(this);
        this._log = [];
    }
}
