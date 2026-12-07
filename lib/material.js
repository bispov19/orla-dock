// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// material.js — de que é feito o vidro: a fonte única para a dock, os menus e
// as prévias (o Shell e as preferências usam este arquivo).
//
// Dois tipos de material:
//   'orla'  o vidro clássico da Orla (lente, tom adaptativo, reflexo), com os
//           parâmetros das chaves blur-* (glassMath.js: glassParams);
//   'aero'  um estilo no formato do Aero Blur (as mesmas chaves e os mesmos
//           valores): o Liquid Glass e todos os estilos que o Aero Blur tem.
//           O shader está em glassMath.js (AERO_*) e é uma adaptação fiel do
//           dele, para que o mesmo estilo saia igual nas duas extensões.
//
// Escolhas (chave blur-material):
//   'follow-aero'          o material do Aero Blur (dock = elemento "dash"
//                          dele; menus = "menus"), ao vivo. Sem o Aero Blur,
//                          vale o vidro clássico.
//   'glass'                o vidro clássico, com os looks da Orla.
//   'liquid'               Liquid Glass nativo (claro, escuro, neutro ou
//                          personalizado).
//   'aero-<look>'          um estilo pronto do Aero Blur (cópia dos valores
//                          dele: funciona sem ele instalado).
//   'aero-preset:<id>'     um estilo que o usuário salvou no Aero Blur.

import {glassParams} from './glassMath.js';

export const AERO_UUID = 'aero-blur@bispov19';
export const AERO_SCHEMA = 'org.gnome.shell.extensions.aero-blur';

/** As chaves de um estilo do Aero Blur e o tipo de cada uma (lib/style.js dele). */
export const STYLE_KEYS = Object.freeze({
    'blur-radius': 'i', 'brightness': 'd', 'contrast': 'd', 'saturation': 'd', 'noise': 'd',
    'tint-color': 's', 'tint-opacity': 'd', 'tint-blend': 's', 'effect-order': 'as', 'opacity': 'd',
    'pixelate': 'i', 'liquid-glass': 'b', 'liquid-intensity': 'd', 'liquid-bezel': 'i', 'liquid-curve': 'd',
    'liquid-thickness': 'd', 'liquid-glare': 'd', 'liquid-glare-angle': 'i', 'liquid-glare-width': 'd',
    'liquid-two-sided': 'b', 'liquid-specular': 'd', 'liquid-edge-shadow': 'd', 'liquid-edge-glow': 'd',
    'liquid-dispersion': 'd', 'liquid-sheen': 'd', 'text-guard': 'd', 'veil': 'd', 'border': 'b',
    'border-color': 's', 'shadow': 'b', 'shadow-softness': 'i', 'shadow-spread': 'i', 'shadow-offset-y': 'i',
    'shadow-color': 's',
});

export const COLOR_EFFECTS = Object.freeze(['brightness', 'contrast', 'saturation', 'tint', 'noise']);
export const TINT_BLENDS = Object.freeze(['normal', 'multiply', 'screen', 'overlay', 'soft-light']);

/** O estilo-base do Aero Blur (lib/looks.js dele), sobre o qual os prontos se aplicam. */
export const AERO_BASE = Object.freeze({
    'blur-radius': 30, 'brightness': 1.0, 'contrast': 1.0, 'saturation': 1.0, 'noise': 0,
    'tint-color': 'rgb(255,255,255)', 'tint-opacity': 0, 'tint-blend': 'normal',
    'effect-order': ['brightness', 'contrast', 'saturation', 'tint', 'noise'],
    'opacity': 1.0, 'pixelate': 0,
    'liquid-glass': false, 'liquid-intensity': 0.6, 'liquid-bezel': 24, 'liquid-curve': 2.0,
    'liquid-thickness': 0.08, 'liquid-glare': 0.6, 'liquid-glare-angle': -60,
    'liquid-glare-width': 1.0, 'liquid-two-sided': true, 'liquid-specular': 0.5,
    'liquid-edge-shadow': 0.2, 'liquid-edge-glow': 0.3, 'liquid-dispersion': 0.3, 'liquid-sheen': 0.15,
    'border': false, 'border-color': 'rgba(255,255,255,0.22)',
    'shadow': true, 'shadow-softness': 24, 'shadow-spread': 0, 'shadow-offset-y': 4,
    'shadow-color': 'rgba(0,0,0,0.2)', 'text-guard': 0.8, 'veil': 0.3,
});

/**
 * Os estilos prontos do Aero Blur, com os mesmos valores (lib/looks.js dele).
 * Os nomes ficam nas preferências (traduzidos).
 */
export const AERO_LOOKS = Object.freeze([
    {id: 'standard', mode: 'dynamic', style: {
        'blur-radius': 15, 'brightness': 0.6, 'tint-color': 'rgb(30,30,33)', 'tint-opacity': 0,
        'shadow-softness': 24, 'shadow-spread': 0, 'shadow-offset-y': 4, 'shadow-color': 'rgba(0,0,0,0.22)',
        'veil': 0.5, 'text-guard': 0.8,
    }},
    {id: 'liquid', mode: 'dynamic', style: {
        'blur-radius': 12, 'brightness': 1.0, 'saturation': 1.15,
        'tint-color': 'rgb(255,255,255)', 'tint-opacity': 0,
        'liquid-glass': true, 'liquid-intensity': 1.0, 'liquid-bezel': 28, 'liquid-curve': 2.4,
        'liquid-thickness': 0.06, 'liquid-glare': 0.8, 'liquid-glare-angle': -60, 'liquid-glare-width': 1.0,
        'liquid-two-sided': true, 'liquid-specular': 0.6, 'liquid-edge-shadow': 0.3, 'liquid-edge-glow': 0.25,
        'liquid-dispersion': 0.35, 'liquid-sheen': 0,
        'border': false,
        'shadow-softness': 30, 'shadow-spread': 0, 'shadow-offset-y': 6,
        'shadow-color': 'rgba(0,0,0,0.2)', 'text-guard': 0.75,
        'veil': 0,
    }},
    {id: 'glass', mode: 'static', style: {
        'blur-radius': 28, 'brightness': 1.05, 'saturation': 1.25,
        'tint-color': 'rgb(255,255,255)', 'tint-opacity': 0.14, 'noise': 0.02,
        'border': true, 'border-color': 'rgba(255,255,255,0.28)', 'text-guard': 0.8,
        'veil': 0.2,
    }},
    {id: 'simple', mode: 'dynamic', style: {
        'blur-radius': 15, 'brightness': 0.85, 'shadow': false, 'text-guard': 0.8,
        'veil': 0.25,
    }},
    {id: 'acrylic', mode: 'static', style: {
        'blur-radius': 45, 'brightness': 0.9, 'saturation': 1.1,
        'tint-color': 'rgb(32,32,40)', 'tint-opacity': 0.45, 'noise': 0.08,
        'border': true, 'border-color': 'rgba(255,255,255,0.12)', 'text-guard': 0.8,
        'veil': 0.3,
    }},
    {id: 'dark', mode: 'static', style: {
        'blur-radius': 40, 'brightness': 0.75, 'tint-color': 'rgb(16,18,26)', 'tint-opacity': 0.25,
        'noise': 0.04, 'shadow-softness': 30, 'shadow-spread': 0, 'shadow-offset-y': 5,
        'shadow-color': 'rgba(0,0,0,0.24)', 'text-guard': 0.8, 'veil': 0.3,
    }},
    {id: 'mist', mode: 'static', style: {
        'blur-radius': 70, 'brightness': 1.1, 'tint-color': 'rgb(235,238,245)', 'tint-opacity': 0.35,
        'tint-blend': 'screen', 'noise': 0.06, 'text-guard': 0.8, 'veil': 0.2,
    }},
]);

/**
 * Liquid Glass nativo: o estilo "Liquid Glass" do Aero Blur (mesma lente,
 * mesmo brilho) em três tons.
 */
const LIQUID = AERO_LOOKS.find(l => l.id === 'liquid').style;
export const LIQUID_PRESETS = Object.freeze({
    neutral: {...LIQUID},
    light: {...LIQUID, 'brightness': 1.08, 'tint-color': 'rgb(255,255,255)', 'tint-opacity': 0.16,
        'liquid-glare': 0.9, 'liquid-edge-shadow': 0.2},
    dark: {...LIQUID, 'brightness': 0.72, 'tint-color': 'rgb(14,16,22)', 'tint-opacity': 0.32,
        'saturation': 1.2, 'liquid-glare': 0.7, 'liquid-edge-shadow': 0.35},
});

/** Os looks do vidro clássico (eram fixos na aba Desfoque). */
export const ORLA_LOOKS = Object.freeze([
    {id: 'orla', values: {
        'blur-intensity': 34, 'blur-vibrancy': 1.45, 'blur-brightness': 0.1, 'blur-tint-opacity': 0.3,
        'blur-adaptive': 0.85, 'blur-refraction': 0.5, 'blur-dispersion': 0.3, 'blur-sheen': 0.35,
        'blur-border-glow': 0.55, 'blur-grain': 0.3,
    }},
    {id: 'lens', values: {
        'blur-intensity': 8, 'blur-vibrancy': 1.2, 'blur-brightness': 0.2, 'blur-tint-opacity': 0.1,
        'blur-adaptive': 0.6, 'blur-refraction': 1, 'blur-dispersion': 0.7, 'blur-sheen': 0.5,
        'blur-border-glow': 0.7, 'blur-grain': 0.2,
    }},
    {id: 'mist', values: {
        'blur-intensity': 60, 'blur-vibrancy': 1.1, 'blur-brightness': 0.55, 'blur-tint-opacity': 0.15,
        'blur-adaptive': 0.9, 'blur-refraction': 0.2, 'blur-dispersion': 0, 'blur-sheen': 0.2,
        'blur-border-glow': 0.3, 'blur-grain': 0.5,
    }},
    {id: 'night', values: {
        'blur-intensity': 40, 'blur-vibrancy': 0.9, 'blur-brightness': 0, 'blur-tint-opacity': 0.45,
        'blur-adaptive': 1, 'blur-refraction': 0.4, 'blur-dispersion': 0.2, 'blur-sheen': 0.15,
        'blur-border-glow': 0.4, 'blur-grain': 0.4,
    }},
    {id: 'silk', values: {
        'blur-intensity': 28, 'blur-vibrancy': 1.6, 'blur-brightness': 0.9, 'blur-tint-opacity': 0.2,
        'blur-adaptive': 0.8, 'blur-refraction': 0.4, 'blur-dispersion': 0.15, 'blur-sheen': 0.45,
        'blur-border-glow': 0.5, 'blur-grain': 0.25,
    }},
]);

/** As superfícies que saem da dock e podem ter vidro próprio. */
export const SURFACES = Object.freeze([
    {id: 'start-menu', aero: 'menus'},
    {id: 'menus', aero: 'menus'},
    {id: 'stacks', aero: 'menus'},
    {id: 'previews', aero: 'switchers'},
    {id: 'tooltips', aero: 'menus'},
]);

/** Perfil de desempenho: o quanto o desfoque e a lente trabalham. */
export const QUALITY = Object.freeze({
    high: {maxSigma: 6, maxDownscale: 4, dispersion: true},
    balanced: {maxSigma: 6, maxDownscale: 4, dispersion: true, cheapVeil: true},
    economy: {maxSigma: 4, maxDownscale: 8, dispersion: false, cheapVeil: true},
});

/** Só as chaves conhecidas, com o tipo certo. */
export function cleanStyle(style) {
    const clean = {};
    for (const [key, type] of Object.entries(STYLE_KEYS)) {
        const value = style?.[key];
        if (type === 'b' && typeof value === 'boolean')
            clean[key] = value;
        else if (type === 'as' && Array.isArray(value))
            clean[key] = value.filter(v => typeof v === 'string');
        else if (type === 's' && typeof value === 'string')
            clean[key] = value;
        else if ((type === 'i' || type === 'd') && Number.isFinite(value))
            clean[key] = type === 'i' ? Math.round(value) : value;
    }
    return clean;
}

/** Um estilo completo e válido (o base, com o que vier por cima). */
export function fullStyle(...layers) {
    const style = {...AERO_BASE};
    for (const layer of layers)
        Object.assign(style, cleanStyle(layer));
    const order = (style['effect-order'] ?? []).filter(e => COLOR_EFFECTS.includes(e));
    for (const effect of COLOR_EFFECTS) {
        if (!order.includes(effect))
            order.push(effect);
    }
    style['effect-order'] = [...new Set(order)];
    if (!TINT_BLENDS.includes(style['tint-blend']))
        style['tint-blend'] = 'normal';
    return style;
}

function parseJson(text, fallback) {
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' ? value : fallback;
    } catch {
        return fallback;
    }
}

/**
 * O estilo que um elemento do Aero Blur usa (a mesma conta do resolveStyle
 * dele: valores globais, o preset do elemento, os ajustes próprios).
 *
 * @param {Gio.Settings} aero - as opções do Aero Blur
 * @param {string} element
 * @returns {object}
 */
export function aeroElementStyle(aero, element) {
    const style = {};
    for (const key of Object.keys(STYLE_KEYS)) {
        try {
            style[key] = aero.get_value(key).deepUnpack();
        } catch {
        }
    }
    const presets = readAeroPresets(aero);
    let preset = aero.get_string(`${element}-preset`);
    if (!preset && aero.get_boolean('follow-scheme'))
        preset = aero.get_string('dark-preset');
    const found = presets.find(p => p.id === preset);
    if (found)
        Object.assign(style, found.style);
    if (aero.get_boolean(`${element}-custom`)) {
        const dict = aero.get_value(`${element}-style`).deepUnpack();
        for (const [key, variant] of Object.entries(dict)) {
            if (STYLE_KEYS[key])
                style[key] = variant.deepUnpack();
        }
    }
    return fullStyle(style);
}

/** Os estilos salvos no Aero Blur: [{id, name, style}]. */
export function readAeroPresets(aero) {
    if (!aero)
        return [];
    const list = parseJson(aero.get_string('presets'), []);
    return Array.isArray(list)
        ? list.filter(p => p && typeof p.id === 'string' && typeof p.name === 'string')
            .map(p => ({id: p.id, name: p.name, style: cleanStyle(p.style)}))
        : [];
}

/** As opções de cada superfície: {<id>: {follow, material, style}}. */
export function readSurfaces(settings) {
    return parseJson(settings.get_string('blur-surfaces'), {});
}

/**
 * O material de uma escolha.
 *
 * @param {object} options
 * @param {Gio.Settings} options.settings - as opções da Orla
 * @param {Gio.Settings|null} options.aero - as do Aero Blur, se ele está ativo
 * @param {string} options.material - a escolha (ver o topo do arquivo)
 * @param {object} [options.custom] - ajustes por cima (Personalizada)
 * @param {string} [options.element] - o elemento do Aero Blur a seguir
 * @returns {{type: string, params?: object, style?: object, id: string}}
 */
export function materialFor({settings, aero, material, custom = null, element = 'dash'}) {
    if (material === 'follow-aero') {
        if (aero)
            return {type: 'aero', id: 'follow-aero', style: aeroElementStyle(aero, element)};
        material = 'glass';
    }
    if (material === 'liquid') {
        const preset = settings.get_string('blur-liquid-preset');
        const base = LIQUID_PRESETS[preset] ?? LIQUID_PRESETS.neutral;
        const own = preset === 'custom' ? parseJson(settings.get_string('blur-liquid-style'), {}) : {};
        return {type: 'aero', id: 'liquid', style: fullStyle(LIQUID_PRESETS.neutral, base, own, custom ?? {})};
    }
    const look = /^aero-(.+)$/.exec(material ?? '');
    if (look && !material.startsWith('aero-preset:')) {
        const found = AERO_LOOKS.find(l => l.id === look[1]);
        if (found)
            return {type: 'aero', id: material, style: fullStyle(found.style, custom ?? {})};
    }
    if (material?.startsWith('aero-preset:')) {
        const found = readAeroPresets(aero).find(p => p.id === material.slice('aero-preset:'.length));
        if (found)
            return {type: 'aero', id: material, style: fullStyle(found.style, custom ?? {})};
    }
    return {type: 'orla', id: 'glass', params: glassParams(settings)};
}

/** O material da dock. */
export function dockMaterial(settings, aero) {
    return materialFor({settings, aero, material: settings.get_string('blur-material'), element: 'dash'});
}

/**
 * O material de uma superfície (menu, pilha, prévia, rótulo). "Seguir a dock"
 * é o padrão; seguindo o Aero Blur, uma superfície com texto usa o elemento de
 * menus dele (com o véu de leitura), e não o da dock.
 */
export function surfaceMaterial(settings, aero, surface) {
    const info = SURFACES.find(s => s.id === surface);
    const own = readSurfaces(settings)[surface];
    if (!own || own.follow !== false) {
        const dock = settings.get_string('blur-material');
        return materialFor({settings, aero, material: dock, element: info?.aero ?? 'menus'});
    }
    return materialFor({settings, aero, material: own.material ?? 'glass', custom: own.style ?? null,
        element: info?.aero ?? 'menus'});
}

/** O mesmo material? (para não refazer nada à toa) */
export function sameMaterial(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Parece com "claro" ou "escuro"? Usado para o véu de leitura e para escolher
 * a cor do texto das superfícies sobre o vidro.
 */
export function styleIsLight(style) {
    const m = /(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(style['tint-color'] ?? '');
    const tint = m ? (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 : 0.5;
    const light = style.brightness * (1 - style['tint-opacity']) * 0.6 + tint * style['tint-opacity'];
    return light > 0.62;
}
