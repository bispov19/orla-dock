// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// surfaceGlass.js — o vidro dos menus e popups que saem da dock (rótulo,
// menus de clique direito, pilhas, prévias de janelas).
//
// Cada superfície ganha UM efeito (o mesmo da dock, lib/blur.js) e a classe
// aero-blur-skip: o Aero Blur não põe o dele por cima. O material vem de
// material.js (surfaceMaterial): "Seguir a dock" ou um próprio. O efeito
// desenha já no primeiro quadro (não há quadro sem vidro) e acompanha a
// opacidade e a escala das animações de abrir e fechar.
//
// O conteúdo (o nome do app, os itens do menu, as miniaturas) é desenhado por
// cima do vidro pronto, nunca dentro dele: a lente e as cores do material só
// valem para o fundo, e o texto sai nítido com qualquer material.
//
// O fundo do CSS fica mais leve com o vidro (o vidro e o véu de leitura dão a
// legibilidade); sem vidro, volta ao do tema.

import Shell from 'gi://Shell';
import St from 'gi://St';

import {RoundedBlurEffect} from './blur.js';
import {surfaceMaterial} from './material.js';

const SKIP = 'aero-blur-skip';

export class SurfaceGlass {
    /**
     * @param {object} manager - DockManager (settings, aeroSettings, dark)
     */
    constructor(manager) {
        this._manager = manager;
        this._attached = new Map();      // ator → {surface, effect, id}
    }

    /**
     * Põe o vidro de `surface` em `actor` (uma vez; chamar de novo só
     * atualiza). Destruir o ator tira tudo.
     *
     * @param {St.Widget} actor
     * @param {string} surface - material.js: SURFACES
     * @param {object} [options] - {radius, css}: o raio e o fundo do tema
     */
    attach(actor, surface, options = {}) {
        let entry = this._attached.get(actor);
        if (!entry) {
            const effect = new RoundedBlurEffect({
                mode: Shell.BlurMode.BACKGROUND, contentOnTop: true, damage: this._manager.damage,
            });
            entry = {surface, effect, options};
            entry.id = actor.connect('destroy', () => this._attached.delete(actor));
            actor.add_effect_with_name('orla-surface-glass', effect);
            this._attached.set(actor, entry);
        }
        entry.surface = surface;
        entry.options = options;
        this._apply(actor, entry);
    }

    /** Os atores com vidro agora. */
    actors() {
        return this._attached.keys();
    }

    /** As opções ou o Aero Blur mudaram: refaz todas as que existem. */
    refresh() {
        for (const [actor, entry] of this._attached)
            this._apply(actor, entry);
    }

    _apply(actor, entry) {
        const m = this._manager;
        const on = m.settings.get_boolean('blur-enabled');
        entry.effect.enabled = on;
        if (!on) {
            // Sem o vidro da Orla, a superfície volta a ser do Aero Blur (se
            // ele estiver ativo, põe o dele): nunca fica sem nenhum.
            actor.remove_style_class_name(SKIP);
            actor.set_style(entry.options.css ?? null);
            return;
        }
        // Quem troca as classes do ator (o tema) apagaria esta: sempre de novo.
        actor.add_style_class_name(SKIP);
        const material = surfaceMaterial(m.settings, m.aeroSettings, entry.surface);
        entry.effect.setQuality(m.settings.get_string('blur-quality'));
        entry.effect.setMaterial(material, {veilOn: true, auto: true, light: !m.darkMode});
        entry.effect.cornerRadius = entry.options.radius ?? radiusOf(actor) ?? 12;
        // O tema só diz o raio com o ator na tela: confere quando ele aparece.
        if (entry.options.radius === undefined && !actor.get_stage() && !entry.mappedId) {
            entry.mappedId = actor.connect('notify::mapped', () => {
                if (!actor.mapped)
                    return;
                actor.disconnect(entry.mappedId);
                entry.mappedId = 0;
                entry.effect.cornerRadius = radiusOf(actor) ?? 12;
            });
        }
        // Com o vidro, o fundo do tema fica leve: no material do Aero Blur, o
        // véu de leitura faz esse papel; no clássico, sobra um pouco de cor.
        const css = entry.options.css ?? '';
        const alpha = material.type === 'aero' ? 0 : 0.32;
        actor.set_style(`${css} ${backgroundAlpha(css, alpha)}`);
    }

    destroy() {
        for (const [actor, entry] of this._attached) {
            actor.disconnect(entry.id);
            if (entry.mappedId)
                actor.disconnect(entry.mappedId);
            actor.remove_effect(entry.effect);
            actor.remove_style_class_name(SKIP);
            actor.set_style(entry.options.css ?? null);
        }
        this._attached.clear();
    }
}

/** O raio dos cantos que o tema dá ao ator (px lógicos). */
function radiusOf(actor) {
    if (!actor.get_stage())
        return null;
    return actor.get_theme_node().get_border_radius(St.Corner.TOPLEFT);
}

/** O mesmo fundo do CSS, com outra opacidade. */
function backgroundAlpha(css, alpha) {
    const m = /background-color:\s*rgba?\(([^)]*)\)/.exec(css ?? '');
    if (!m)
        return `background-color: rgba(0, 0, 0, ${alpha});`;
    const [r, g, b] = m[1].split(',').map(v => v.trim());
    return `background-color: rgba(${r}, ${g}, ${b}, ${alpha});`;
}
