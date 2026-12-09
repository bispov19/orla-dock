// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// tooltip.js — o rótulo com o nome do app acima do ícone.
//
// Ele nunca "teletransporta":
//   - aparece com fade e subindo alguns pixels a partir da dock;
//   - passando de um ícone para o vizinho, DESLIZA até o novo (o centro
//     desliza: um nome mais longo ou mais curto não faz o rótulo pular);
//   - entre sair de um ícone e entrar no vizinho, espera um instante antes
//     de sumir (o Clutter avisa "saiu" antes de "entrou", e o rótulo
//     piscava a cada troca);
//   - com a ampliação, acompanha o ícone a cada quadro (Dock chama follow()).
//
// Só mexe em posição, translação e opacidade: nada de relayout.

import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    CLOSE_MODE, OPEN_MODE, TOOLTIP_GLIDE_MS, TOOLTIP_GRACE_MS, TOOLTIP_MS, TOOLTIP_RISE_PX,
    easeOutQuad, slowDown,
} from './popupMotion.js';
import {Position, Timeout, animationsEnabled} from './utils.js';

export class DockTooltip {
    /**
     * @param {object} dock - a Dock (outsidePosition, axis)
     */
    constructor(dock) {
        this._dock = dock;
        this.actor = new St.Label({style_class: 'orla-tooltip', visible: false});
        Main.layoutManager.addTopChrome(this.actor);
        this.item = null;
        this._shown = false;
        this._center = null;      // [x, y] do centro, como está na tela
        this._glide = null;       // {timeline, from}
        this._grace = new Timeout();
    }

    /** Mostra o nome de `item` (ou desliza até ele, se já estava à mostra). */
    show(item) {
        this._grace.cancel();
        const label = this.actor;
        // Ainda sumindo (saiu e voltou): continua de onde está, sem pular.
        const fading = !this._shown && label.visible && label.opacity > 0 && this._center;
        const switching = this._center && (fading || (this._shown && this.item !== item));
        if (this._shown && this.item === item)
            return;
        this.item = item;
        if (label.text !== item.labelText) {
            label.text = item.labelText;
            // Mesmo centro com o texto novo: a largura muda sem o rótulo pular.
            if (switching)
                this._place(this._center);
        }
        if (switching) {
            if (fading) {
                this._shown = true;
                this._appear();
            }
            this._startGlide();
            return;
        }
        this._shown = true;
        this._stopGlide();
        label.show();
        this._place();
        label.opacity = 0;
        const [tx, ty] = this._rise();
        label.set_translation(tx, ty, 0);
        this._appear();
    }

    /** Fade e "subida" até o lugar (de onde estiver). */
    _appear() {
        const label = this.actor;
        label.remove_all_transitions();
        if (!animationsEnabled()) {
            label.opacity = 255;
            label.set_translation(0, 0, 0);
            return;
        }
        label.ease({
            opacity: 255,
            translation_x: 0,
            translation_y: 0,
            duration: TOOLTIP_MS,
            mode: OPEN_MODE,
        });
    }

    /** O ponteiro saiu de `item`: some, a não ser que entre logo no vizinho. */
    release(item) {
        if (this.item !== item || !this._shown)
            return;
        this._grace.start(TOOLTIP_GRACE_MS, () => this.hide());
    }

    /** Some agora (saiu da dock, abriu um menu…), com um fade curto. */
    hide({animate = true} = {}) {
        this._grace.cancel();
        this._stopGlide();
        this.item = null;
        const label = this.actor;
        if (!this._shown && !label.visible)
            return;
        this._shown = false;
        label.remove_all_transitions();
        if (!animate || !animationsEnabled() || label.opacity === 0) {
            label.hide();
            label.opacity = 0;
            return;
        }
        const [tx, ty] = this._rise();
        label.ease({
            opacity: 0,
            translation_x: tx / 2,
            translation_y: ty / 2,
            duration: TOOLTIP_MS,
            mode: CLOSE_MODE,
            onComplete: () => label.hide(),
        });
    }

    /** O ícone se moveu (ampliação, layout): o rótulo vai junto, neste quadro. */
    follow() {
        if (this._shown && this.item && !this._glide)
            this._place();
    }

    /** O deslocamento de "subir a partir da dock" (para fora da borda). */
    _rise() {
        switch (this._dock.axis.position) {
        case Position.BOTTOM: return [0, TOOLTIP_RISE_PX];
        case Position.TOP: return [0, -TOOLTIP_RISE_PX];
        case Position.LEFT: return [-TOOLTIP_RISE_PX, 0];
        default: return [TOOLTIP_RISE_PX, 0];
        }
    }

    /** Onde o centro do rótulo deve ficar, agora. */
    _targetCenter() {
        const label = this.actor;
        const [x, y] = this._dock.outsidePosition(label, this.item);
        const [, , w, h] = label.get_preferred_size();
        return [x + w / 2, y + h / 2];
    }

    /** Põe o rótulo com o centro em `center` (o alvo, se não for dado). */
    _place(center = this._targetCenter()) {
        const label = this.actor;
        const [, , w, h] = label.get_preferred_size();
        this._center = center;
        label.set_position(Math.round(center[0] - w / 2), Math.round(center[1] - h / 2));
    }

    /**
     * Desliza do lugar atual até o ícone novo. O alvo é relido a cada quadro
     * (o ícone pode estar se movendo com a ampliação).
     */
    _startGlide() {
        const from = this._center;
        this._stopGlide();
        const ms = Math.round(TOOLTIP_GLIDE_MS * slowDown());
        if (!animationsEnabled() || ms < 1) {
            this._place();
            return;
        }
        const timeline = new Clutter.Timeline({actor: this.actor, duration: ms});
        const step = () => {
            if (!this.item)
                return;
            const p = easeOutQuad(timeline.get_progress());
            const [tx, ty] = this._targetCenter();
            this._place([from[0] + (tx - from[0]) * p, from[1] + (ty - from[1]) * p]);
        };
        timeline.connect('new-frame', step);
        timeline.connect('completed', () => {
            this._glide = null;
            if (this.item)
                this._place();
        });
        this._glide = timeline;
        timeline.start();
    }

    _stopGlide() {
        this._glide?.stop();
        this._glide = null;
    }

    destroy() {
        this._grace.cancel();
        this._stopGlide();
        this.actor.destroy();
    }
}
