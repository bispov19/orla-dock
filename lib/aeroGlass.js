// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// aeroGlass.js — o shader dos materiais no formato do Aero Blur (Liquid Glass
// e os estilos prontos dele).
//
// É uma adaptação fiel de lib/render/shaders.js do Aero Blur, do mesmo autor:
// as mesmas contas e os mesmos valores, para que um estilo saia igual nas duas
// extensões. O que muda é de onde vem o fundo: aqui a textura é a do vidro da
// dock (do tamanho do "envelope") e o retângulo visível está dentro dela
// (orla_offset, orla_size); orla_sample() lê dentro desse retângulo.
//
// Lê a textura do vidro: o fundo desfocado e, por cima, o que o próprio ator
// desenha (a pele da dock, o conteúdo de um menu).

import {GLSL_DECLARATIONS} from './glassMath.js';

// Cada mistura do tom é uma função da cor de fundo (a) e da do tom (b).
const BLENDS = {
    'normal': 'b',
    'multiply': 'a * b',
    'screen': '1.0 - (1.0 - a) * (1.0 - b)',
    'overlay': 'mix(2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b), step(0.5, a))',
    'soft-light': '(1.0 - 2.0 * b) * a * a + 2.0 * b * a',
};

const STEPS = {
    brightness: 'rgb *= aero_brightness;',
    contrast: 'rgb = (rgb - 0.5) * aero_contrast + 0.5;',
    saturation: 'rgb = mix(vec3(aero_luma(rgb)), rgb, aero_saturation);',
    tint: 'rgb = mix(rgb, aero_blend(rgb, aero_tint.rgb), aero_tint.a);',
    noise: 'rgb += (aero_grain(floor(px)) - 0.5) * aero_noise;',
};

export const AERO_UNIFORMS = ['brightness', 'contrast', 'saturation', 'tint', 'noise', 'opacity', 'pixel',
    'border', 'border_color', 'liquid', 'bezel', 'curve', 'thickness', 'glare', 'glare_dir', 'glare_width',
    'two_sided', 'specular', 'edge_shadow', 'edge_glow', 'dispersion', 'sheen', 'luma_max', 'luma_min',
    'veil', 'veil_on', 'veil_color'];

/**
 * O trecho do shader para uma ordem de efeitos, uma mistura e uma qualidade.
 *
 * @param {string[]} order
 * @param {string} blend
 * @param {object} quality - QUALITY[...] de material.js
 * @returns {{declarations: string, code: string, key: string}}
 */
export function aeroGlassShader(order, blend, quality) {
    const key = `${order.join(',')}|${blend}|${quality.dispersion ? 1 : 0}${quality.cheapVeil ? 1 : 0}`;
    const declarations = `${GLSL_DECLARATIONS}
uniform float aero_brightness;
uniform float aero_contrast;
uniform float aero_saturation;
uniform vec4 aero_tint;
uniform float aero_noise;
uniform float aero_opacity;
uniform float aero_pixel;
uniform float aero_border;
uniform vec4 aero_border_color;
uniform float aero_liquid;
uniform float aero_bezel;
uniform float aero_curve;
uniform float aero_thickness;
uniform float aero_glare;
uniform vec2 aero_glare_dir;
uniform float aero_glare_width;
uniform float aero_two_sided;
uniform float aero_specular;
uniform float aero_edge_shadow;
uniform float aero_edge_glow;
uniform float aero_dispersion;
uniform float aero_sheen;
uniform float aero_luma_max;
uniform float aero_luma_min;
uniform float aero_veil;
uniform float aero_veil_on;
uniform vec3 aero_veil_color;

float aero_shape(vec2 px)
{
    return orla_sdf(px - orla_size * 0.5, orla_size * 0.5, orla_radius);
}

float aero_grain(vec2 p)
{
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

float aero_luma(vec3 c)
{
    return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 aero_blend(vec3 a, vec3 b)
{
    return ${BLENDS[blend] ?? BLENDS.normal};
}

// O fundo num ponto (0..1 dentro do retângulo visível).
vec4 aero_at(vec2 uv)
{
    return orla_sample(clamp(uv, vec2(0.0), vec2(1.0)) * orla_size);
}
`;

    const dispersion = quality.dispersion ? `
if (aero_liquid > 0.0 && aero_dispersion > 0.0) {
    vec2 spread = normal * pow(edge, aero_curve) * aero_dispersion * aero_bezel * 0.12 / orla_size;
    color.r = aero_at(sample_uv + spread).r;
    color.b = aero_at(sample_uv - spread).b;
}` : '';

    // O véu mede o brilho do que está atrás em 9 pontos (no Aero Blur, sempre;
    // aqui a qualidade econômica usa só o valor do estilo).
    const veil = quality.cheapVeil ? `
if (aero_veil_on > 0.5)
    rgb = mix(rgb, aero_veil_color, clamp(aero_veil, 0.0, 1.0));` : `
if (aero_veil_on > 0.5) {
    float average = 0.0;
    for (int i = 0; i < 3; i++) {
        for (int j = 0; j < 3; j++) {
            vec4 probe = aero_at(vec2(0.17 + 0.33 * float(i), 0.17 + 0.33 * float(j)));
            average += aero_luma(probe.rgb / max(probe.a, 0.0001));
        }
    }
    average = average / 9.0 * aero_brightness;
    average = mix(average, aero_luma(aero_tint.rgb), aero_tint.a);
    float veil_luma = aero_luma(aero_veil_color);
    float needed = 0.0;
    if (veil_luma < 0.5 && average > aero_luma_max)
        needed = (average - aero_luma_max) / max(average - veil_luma, 0.0001);
    else if (veil_luma >= 0.5 && average < aero_luma_min)
        needed = (aero_luma_min - average) / max(veil_luma - average, 0.0001);
    rgb = mix(rgb, aero_veil_color, clamp(max(aero_veil, needed), 0.0, 1.0));
}`;

    const code = `
vec2 px = cogl_tex_coord_in[0].xy / orla_tex_scale * orla_full - orla_offset;
vec2 uv = px / orla_size;
float dist = aero_shape(px);
float inside = clamp(0.5 - dist, 0.0, 1.0);
float depth = max(-dist, 0.0);

vec2 sample_uv = uv;
if (aero_pixel > 1.0)
    sample_uv = (floor(px / aero_pixel) + 0.5) * aero_pixel / orla_size;

// Liquid Glass: a borda funciona como uma lente (puxa as amostras para dentro)
// e pega luz de uma direção (e, se pedido, da oposta).
vec2 normal = vec2(0.0);
float edge = 0.0;
float facing = 0.0;
if (aero_liquid > 0.0) {
    vec2 dx = vec2(1.0, 0.0);
    vec2 dy = vec2(0.0, 1.0);
    normal = vec2(aero_shape(px + dx) - aero_shape(px - dx), aero_shape(px + dy) - aero_shape(px - dy));
    normal /= max(length(normal), 0.0001);
    edge = clamp(1.0 - depth / max(aero_bezel, 1.0), 0.0, 1.0);
    float bend = pow(edge, aero_curve);
    sample_uv -= normal * bend * aero_liquid * aero_bezel * 0.5 / orla_size;
    sample_uv = 0.5 + (sample_uv - 0.5) * (1.0 - aero_thickness * (1.0 - edge));
    float lit = dot(normal, aero_glare_dir);
    facing = aero_two_sided > 0.5 ? abs(lit) : max(lit, 0.0);
}

vec4 color = aero_at(sample_uv);
${dispersion}
float alpha = max(color.a, 0.0001);
vec3 rgb = color.rgb / alpha;

${order.map(step => STEPS[step] ?? '').join('\n')}
${veil}

float rim = 0.0;
float shine = 0.0;
if (aero_liquid > 0.0) {
    rim = pow(clamp(1.0 - depth / max(3.0 * aero_glare_width * orla_scale, 1.0), 0.0, 1.0), 1.5);
    shine = pow(clamp(1.0 - depth / max(1.5 * aero_glare_width * orla_scale, 1.0), 0.0, 1.0), 2.0);
    float inner = pow(clamp(1.0 - depth / max(aero_bezel * 0.5, 1.0), 0.0, 1.0), 2.0);
    float glow = aero_edge_glow * edge * (max(max(rgb.r, rgb.g), rgb.b) - min(min(rgb.r, rgb.g), rgb.b));
    rgb = mix(vec3(aero_luma(rgb)), rgb, 1.0 + glow);
    rgb *= 1.0 - aero_edge_shadow * inner * (1.0 - facing) * 0.5;
    float toward = dot((uv - 0.5) * 2.0, -aero_glare_dir);
    rgb += (1.0 - rgb) * aero_sheen * 0.12 * smoothstep(0.2, 1.0, toward);
}

float luma = aero_luma(rgb);
if (luma > aero_luma_max)
    rgb *= aero_luma_max / max(luma, 0.0001);
if (luma < aero_luma_min)
    rgb = mix(rgb, vec3(1.0), (aero_luma_min - luma) / max(1.0 - luma, 0.0001));

if (aero_liquid > 0.0) {
    rgb = mix(rgb, vec3(1.0), clamp(aero_glare * 0.7 * rim * pow(facing, 1.5), 0.0, 1.0));
    rgb = mix(rgb, vec3(1.0), clamp(aero_specular * shine * pow(facing, 6.0), 0.0, 1.0));
}

if (aero_border > 0.0) {
    float ring = clamp(0.5 - dist, 0.0, 1.0) - clamp(0.5 - (dist + aero_border), 0.0, 1.0);
    rgb = mix(rgb, aero_border_color.rgb, ring * aero_border_color.a);
}

float dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
rgb += (dither - 0.5) / 255.0;
rgb = clamp(rgb, vec3(0.0), vec3(1.0));
cogl_color_out = vec4(rgb * color.a, color.a) * inside * aero_opacity * orla_fade;
`;
    return {declarations, code, key};
}

/** "rgb(r,g,b)", "rgba(r,g,b,a)", "#rrggbb" → [r, g, b, a] de 0 a 1. */
export function parseColor(text) {
    const value = String(text ?? '').trim();
    let m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
    if (m) {
        const n = parseInt(m[1], 16);
        return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255, m[2] ? parseInt(m[2], 16) / 255 : 1];
    }
    m = /^rgba?\(([^)]*)\)$/i.exec(value);
    if (m) {
        const [r, g, b, a = 1] = m[1].split(',').map(Number);
        const c = (v, max) => Math.min(max, Math.max(0, Number.isFinite(v) ? v : 0));
        return [c(r, 255) / 255, c(g, 255) / 255, c(b, 255) / 255, c(a, 1)];
    }
    return [0, 0, 0, 0];
}

/**
 * Os valores dos uniforms de um estilo.
 *
 * @param {object} style - completo (material.js: fullStyle)
 * @param {number} scale - pixels por unidade
 * @param {object} reading - {veilOn, light, guard}: para superfícies com texto
 * @returns {Array<[string, number[]]>}
 */
export function aeroUniforms(style, scale, reading = {}) {
    const tint = parseColor(style['tint-color']);
    const border = parseColor(style['border-color']);
    const angle = (style['liquid-glare-angle'] ?? -60) * Math.PI / 180;
    const guard = Math.min(1, Math.max(0, style['text-guard'] ?? 0.8));
    const light = Boolean(reading.light);
    const veilOn = Boolean(reading.veilOn);
    return [
        ['brightness', [style.brightness]],
        ['contrast', [style.contrast ?? 1]],
        ['saturation', [style.saturation ?? 1]],
        ['tint', [tint[0], tint[1], tint[2], style['tint-opacity']]],
        ['noise', [style.noise]],
        ['opacity', [style.opacity ?? 1]],
        ['pixel', [Math.max(0, style.pixelate) * scale]],
        ['border', [style.border ? Math.max(1, Math.round(scale)) : 0]],
        ['border_color', border],
        ['liquid', [style['liquid-glass'] ? style['liquid-intensity'] : 0]],
        ['bezel', [Math.max(1, style['liquid-bezel'] ?? 24) * scale]],
        ['curve', [style['liquid-curve'] ?? 2]],
        ['thickness', [style['liquid-thickness'] ?? 0]],
        ['glare', [style['liquid-glare'] ?? 0.6]],
        ['glare_dir', [Math.cos(angle), Math.sin(angle)]],
        ['glare_width', [style['liquid-glare-width'] ?? 1]],
        ['two_sided', [style['liquid-two-sided'] ? 1 : 0]],
        ['specular', [style['liquid-specular'] ?? 0]],
        ['edge_shadow', [style['liquid-edge-shadow'] ?? 0]],
        ['edge_glow', [style['liquid-edge-glow'] ?? 0]],
        ['dispersion', [style['liquid-dispersion'] ?? 0]],
        ['sheen', [style['liquid-sheen'] ?? 0]],
        ['luma_max', [veilOn && !light ? 1 - 0.65 * guard : 1]],
        ['luma_min', [veilOn && light ? 0.65 * guard : 0]],
        ['veil', [veilOn ? Math.max(0, style.veil ?? 0) : 0]],
        ['veil_on', [veilOn ? 1 : 0]],
        ['veil_color', light ? [1, 1, 1] : [30 / 255, 30 / 255, 33 / 255]],
    ];
}

/**
 * Os passos de cor de um estilo (brilho, contraste, vibração, tom) como uma
 * operação só, cor' = A·cor + b, na ordem do estilo. O tom é aproximado pela
 * mistura "normal" (a prévia das preferências usa isto).
 */
export function aeroColorTransform(style) {
    const L = [0.2126, 0.7152, 0.0722];
    let A = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    let b = [0, 0, 0];
    const apply = (P, p) => {
        A = P.map(row => [0, 1, 2].map(j => row.reduce((acc, v, k) => acc + v * A[k][j], 0)));
        b = P.map((row, i) => row.reduce((acc, v, k) => acc + v * b[k], 0) + p[i]);
    };
    const I = (i, j) => (i === j ? 1 : 0);
    const tint = parseColor(style['tint-color']);
    for (const step of style['effect-order']) {
        if (step === 'brightness') {
            const k = style.brightness;
            apply([0, 1, 2].map(i => [0, 1, 2].map(j => I(i, j) * k)), [0, 0, 0]);
        } else if (step === 'contrast') {
            const c = style.contrast ?? 1;
            apply([0, 1, 2].map(i => [0, 1, 2].map(j => I(i, j) * c)), [0.5 * (1 - c), 0.5 * (1 - c), 0.5 * (1 - c)]);
        } else if (step === 'saturation') {
            const sat = style.saturation ?? 1;
            apply([0, 1, 2].map(i => [0, 1, 2].map(j => I(i, j) * sat + (1 - sat) * L[j])), [0, 0, 0]);
        } else if (step === 'tint') {
            const a = style['tint-opacity'];
            apply([0, 1, 2].map(i => [0, 1, 2].map(j => I(i, j) * (1 - a))), [tint[0] * a, tint[1] * a, tint[2] * a]);
        }
    }
    return {A, b};
}
