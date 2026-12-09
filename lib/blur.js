// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// blur.js — desfoque (blur) do fundo da dock com cantos arredondados.
//
// O problema: o efeito nativo Shell.BlurEffect (modo BACKGROUND) desfoca o
// que está atrás do ator, mas sempre num RETÂNGULO. Numa dock arredondada,
// os cantos ficariam "quadrados" e desfocados.
//
// A solução: copiamos o pedaço da tela atrás da dock para uma textura nossa,
// desfocamos e desenhamos o resultado com um shader GLSL que também zera a
// transparência fora do retângulo arredondado. Cada passo é um "paint node"
// (nó de pintura) que desenha numa textura e carimba o resultado no pai:
//
//   tela ← vidro(composição ← gauss V ← gauss H ← redução ← cópia do fundo)
//
// POR QUE não usar o Shell.BlurEffect: ele cria texturas de vídeo novas a
// cada desenho, presas à árvore de nós. Estender a classe em JavaScript faz
// o GJS segurar essa árvore até a próxima coleta de lixo — e, como a memória
// de VÍDEO não conta para o coletor, ela crescia para gigabytes durante a
// ampliação, e a coleta seguinte travava a tela por até meio segundo. Aqui
// as texturas são PERMANENTES: só mudam quando a dock fica maior que elas;
// o que sobra para o coletor são nós pequenos, sem textura própria.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

import {GLSL_CODE, GLSL_DECLARATIONS, NEUTRAL} from './glassMath.js';
import {aeroGlassShader, aeroUniforms} from './aeroGlass.js';
import {QUALITY} from './material.js';

// O shader do vidro (a receita completa, passo a passo, está em
// glassMath.js). Ele roda para cada pixel da dock e, além de mexer na cor,
// RELÊ a textura do fundo desfocado em outros pontos (refração perto da
// borda), por isso o pipeline tem a textura como camada 0.

// Arredonda o tamanho das texturas para cima, em degraus. Elas só crescem:
// uma textura trocada só é liberada na coleta de lixo.
const TEXTURE_STEP = 64;
const roundUp = v => Math.max(TEXTURE_STEP, Math.ceil(v / TEXTURE_STEP) * TEXTURE_STEP);

// Acima deste desvio, o fundo é reduzido antes de desfocar (o mesmo limite
// do Clutter): o resultado é igual aos olhos e custa muito menos.
// (Os limites vêm do perfil de qualidade: material.js, QUALITY.)
const FADE_MS = 160;     // troca de material

// O mesmo filtro gaussiano do Clutter (clutter-blur.c): uma direção por vez,
// lendo dois pixels por amostra. A diferença é o limite da leitura
// (orla_uv_max): a textura pode ser maior que a parte usada.
const GAUSS_DECLARATIONS = `
uniform float orla_sigma;
uniform vec2 orla_step;
uniform vec2 orla_uv_min;
uniform vec2 orla_uv_max;
`;
const GAUSS_CODE = `
vec2 uv = vec2(cogl_tex_coord.st);
vec3 k;
k.x = 1.0 / (sqrt(2.0 * 3.14159265) * orla_sigma);
k.y = exp(-0.5 / (orla_sigma * orla_sigma));
k.z = k.y * k.y;
float total = k.x;
vec4 ret = texture2D(cogl_sampler, clamp(uv, orla_uv_min, orla_uv_max)) * k.x;
k.xy *= k.yz;
int n = int(ceil(1.5 * orla_sigma)) * 2;
for (int i = 1; i <= n; i += 2) {
    float sub = k.x;
    k.xy *= k.yz;
    sub += k.x;
    vec2 offset = orla_step * (float(i) + k.x / sub);
    ret += texture2D(cogl_sampler, clamp(uv + offset, orla_uv_min, orla_uv_max)) * sub;
    ret += texture2D(cogl_sampler, clamp(uv - offset, orla_uv_min, orla_uv_max)) * sub;
    total += 2.0 * sub;
    k.xy *= k.yz;
}
cogl_texel = ret / total;
`;
// Redução: média de 4 leituras suaves (evita cintilar ao reduzir 4×).
const REDUCE_CODE = `
vec2 uv = vec2(cogl_tex_coord.st);
cogl_texel = vec4(0.0);
cogl_texel += texture2D(cogl_sampler, clamp(uv + orla_step * vec2(-1.0, -1.0), orla_uv_min, orla_uv_max));
cogl_texel += texture2D(cogl_sampler, clamp(uv + orla_step * vec2(1.0, -1.0), orla_uv_min, orla_uv_max));
cogl_texel += texture2D(cogl_sampler, clamp(uv + orla_step * vec2(-1.0, 1.0), orla_uv_min, orla_uv_max));
cogl_texel += texture2D(cogl_sampler, clamp(uv + orla_step * vec2(1.0, 1.0), orla_uv_min, orla_uv_max));
cogl_texel *= 0.25;
`;

/** Um alvo de desenho: textura + framebuffer + o pipeline que lê a textura. */
class Surface {
    constructor(context, width, height, setup) {
        this.width = width;
        this.height = height;
        const texture = Cogl.Texture2D.new_with_size(context, width, height);
        this.framebuffer = Cogl.Offscreen.new_with_texture(texture);
        this.pipeline = Cogl.Pipeline.new(context);
        this.pipeline.set_layer_texture(0, texture);
        this.pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        this.pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        this._context = context;
        this._byPipeline = new Map();
        this._programs = new Map();
        setup(this.pipeline);
    }

    uniform(name, ...values) {
        this.uniformOn(this.pipeline, `orla_${name}`, values);
    }

    /** Um uniform num dos pipelines desta textura (o nome inteiro). */
    uniformOn(pipeline, name, values) {
        let locations = this._byPipeline.get(pipeline);
        if (!locations)
            this._byPipeline.set(pipeline, locations = {});
        locations[name] ??= pipeline.get_uniform_location(name);
        pipeline.set_uniform_float(locations[name], values.length, 1, values);
    }

    /**
     * Outro programa lendo esta mesma textura (o vidro dos materiais do Aero
     * Blur). Criado uma vez por textura; o trecho de shader é compartilhado.
     */
    program(key, snippet) {
        let pipeline = this._programs.get(key);
        if (!pipeline) {
            pipeline = Cogl.Pipeline.new(this._context);
            pipeline.set_layer_texture(0, this.framebuffer.get_texture());
            pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
            pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
            pipeline.add_snippet(snippet);
            this._programs.set(key, pipeline);
        }
        return pipeline;
    }

    /** Camada que desenha nesta superfície e a carimba em (0,0)–(w,h) do pai. */
    layer(usedW, usedH, w, h) {
        const node = Clutter.LayerNode.new_to_framebuffer(this.framebuffer, this.pipeline);
        node.add_texture_rectangle(new Clutter.ActorBox({x1: 0, y1: 0, x2: w, y2: h}),
            0, 0, usedW / this.width, usedH / this.height);
        return node;
    }
}

// O Cogl reconhece um shader já compilado pelo OBJETO do trecho: criar o
// mesmo trecho de novo (outra dock, textura maior) recompilaria tudo.
const snippets = new Map();

function snippetFor(code, create) {
    if (!snippets.has(code))
        snippets.set(code, create());
    return snippets.get(code);
}

/** Solta os trechos de shader guardados (ao desativar a extensão). */
export function releaseBlurShaders() {
    snippets.clear();
}

const lookup = code => pipeline => {
    pipeline.add_layer_snippet(0, snippetFor(code, () => {
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.TEXTURE_LOOKUP, GAUSS_DECLARATIONS, null);
        snippet.set_replace(code);
        return snippet;
    }));
    // Cada passo cobre a área inteira do seguinte: substitui, não mistura.
    pipeline.set_blend('RGBA = ADD (SRC_COLOR, 0)');
};

export const RoundedBlurEffect = GObject.registerClass(
class OrlaRoundedBlurEffect extends Clutter.Effect {
    _init({radius = 30, cornerRadius = 0, mode = Shell.BlurMode.BACKGROUND, contentOnTop = false,
        damage = null} = {}) {
        super._init();
        this._mode = mode;
        // Superfícies com conteúdo (rótulo, menus, prévias): o que o ator
        // desenha vai POR CIMA do vidro pronto, sem passar pelo shader. Dentro
        // da textura, a lente do Liquid Glass (bezel, espessura, dispersão)
        // entortava o texto: num rótulo baixo, a borda é o rótulo inteiro, e
        // o nome virava listras coloridas. A dock não usa: a pele dela é o
        // próprio material.
        this._contentOnTop = contentOnTop;
        // Popups (damage.js): enquanto o ator só aparece ou some e nada atrás
        // mudou, o desfoque do quadro anterior vale. `_kept` diz de onde e de
        // quando ele é.
        this.damage = damage;
        this._kept = null;
        // A dock: quem anota as mudanças dela (damageOwner), que ficam na
        // frente do vidro dela.
        this.damageOwner = null;
        // A dock: as áreas que ficam NA FRENTE do vidro (ícones, popups). Um
        // redesenho parcial só delas não mudou nada atrás.
        this.frontRects = null;
        // O último vidro desenhado com a cópia do fundo inteira e certa
        // (modo BACKGROUND): é o que vale num redesenho parcial.
        this._ready = false;
        this._fullRedrawId = 0;
        // Contadores (testes e diagnóstico): quadros com a cópia nova e
        // quadros parciais que reaproveitaram o vidro.
        this.stats = {copied: 0, reused: 0};
        this._radius = radius;
        this._brightness = 1.0;
        this._cornerRadius = cornerRadius;
        // Valores "neutros": o vidro mostra só o desfoque.
        this._glass = {...NEUTRAL};
        this._surfaces = null;
        this._target = {layout: new Mtk.Rectangle()};
        this._limits = {};
        // Os parâmetros do shader só são reenviados quando mudam (e não a
        // cada quadro): a dock é redesenhada a cada quadro da Visão Geral.
        this._paramsDirty = true;
        this._lastSize = null;      // [largura, altura, escala] do último envio
        this._lastMask = null;
        this._cached = false;       // modo ACTOR: o resultado ainda vale
        // A máscara: o retângulo visível dentro do ator (null = o ator
        // inteiro). A dock mantém o ator do vidro com tamanho fixo durante
        // a ampliação e move só a máscara.
        this._mask = null;
        // O material: o vidro clássico ('orla') ou um estilo do Aero Blur.
        this._material = {type: 'orla'};
        this._reading = {};
        this._quality = QUALITY.balanced;
        this._program = 'orla';
        this._fade = null;          // {from: programa, start: µs}
        this._fadeTimeline = null;
    }

    /**
     * O material (material.js). Trocar de tipo ou de programa faz uma
     * transição curta entre os dois; mudar só um valor é imediato.
     *
     * @param {object} material - {type:'orla', params} ou {type:'aero', style}
     * @param {object} [reading] - {veilOn, light}: superfície com texto
     */
    setMaterial(material, reading = {}) {
        // O mesmo de antes (um popup reaproveitado, um refresh geral): nada a
        // refazer, e o desfoque guardado continua valendo.
        // (Com `auto`, o claro/escuro vem da cor do texto, na pintura.)
        if (reading.auto && this._reading?.auto)
            reading = {...reading, light: this._reading.light};
        const key = JSON.stringify([material, reading]);
        if (this._materialKey === key)
            return;
        this._materialKey = key;
        const program = this._programKey(material);
        if (program !== this._program && this._surfaces && this.get_actor()?.mapped)
            this._startFade(this._program);
        this._program = program;
        this._material = material;
        this._reading = reading;
        if (material.type === 'orla') {
            this._glass = {...NEUTRAL, ...material.params};
            this._radius = material.params.radius ?? this._radius;
        } else {
            this._radius = material.style['blur-radius'];
        }
        this._invalidate();
    }

    /** Alta, Equilibrada ou Econômica (material.js: QUALITY). */
    setQuality(name) {
        const quality = QUALITY[name] ?? QUALITY.balanced;
        if (quality === this._quality)
            return;
        this._quality = quality;
        this._program = this._programKey(this._material);
        this._invalidate();
    }

    _programKey(material) {
        if (material.type !== 'aero')
            return 'orla';
        return aeroGlassShader(material.style['effect-order'], material.style['tint-blend'], this._quality).key;
    }

    /** O pipeline do vidro para um programa. */
    _pipelineFor(s, program) {
        if (program === 'orla')
            return s.glass.pipeline;
        const style = this._material.type === 'aero' ? this._material.style : null;
        const shader = style ? aeroGlassShader(style['effect-order'], style['tint-blend'], this._quality) : null;
        if (!shader || shader.key !== program)
            return s.glass._programs.get(program) ?? s.glass.pipeline;
        return s.glass.program(program, snippetFor(`aero:${program}`, () =>
            Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, shader.declarations, shader.code)));
    }

    _startFade(from) {
        this._fade = {from, start: GLib.get_monotonic_time()};
        if (!this._fadeTimeline) {
            this._fadeTimeline = new Clutter.Timeline({actor: this.get_actor(), duration: FADE_MS});
            this._fadeTimeline.connect('new-frame', () => this.queue_repaint());
            this._fadeTimeline.connect('completed', () => {
                this._fade = null;
                this.queue_repaint();
            });
        }
        this._fadeTimeline.stop();
        this._fadeTimeline.rewind();
        this._fadeTimeline.start();
    }

    get mode() {
        return this._mode;
    }

    set mode(value) {
        this._mode = value;
        this._invalidate();
    }

    /** Raio do desfoque (o dobro do desvio da gaussiana, como no Shell). */
    get radius() {
        return this._radius;
    }

    set radius(value) {
        if (value === this._radius)
            return;
        this._radius = value;
        this._invalidate();
    }

    get brightness() {
        return this._brightness;
    }

    set brightness(value) {
        if (value === this._brightness)
            return;
        this._brightness = value;
        this._invalidate();
    }

    _invalidate() {
        this._paramsDirty = true;
        this._cached = false;
        this._ready = false;
        this.queue_repaint();
    }

    get mask() {
        return this._mask;
    }

    /** O retângulo visível do vidro, em coordenadas do ator. */
    setMask(x, y, width, height) {
        const m = this._mask;
        if (m && m[0] === x && m[1] === y && m[2] === width && m[3] === height)
            return;
        this._mask = [x, y, width, height];
        this.queue_repaint();
    }

    set cornerRadius(value) {
        if (value === this._cornerRadius)
            return;
        this._cornerRadius = value;
        this._paramsDirty = true;
        this.queue_repaint();
    }

    get cornerRadius() {
        return this._cornerRadius;
    }

    /** Ajustes do vidro (os parâmetros de glassParams, em glassMath.js). */
    setGlass(glass) {
        this._glass = {...this._glass, ...glass};
        this._paramsDirty = true;
        this.queue_repaint();
    }

    /** Cria (ou aumenta) as texturas permanentes da cadeia. */
    _ensureSurfaces(actor, width, height, downscale) {
        const s = this._surfaces;
        if (s && width <= s.width && height <= s.height && s.downscale === downscale)
            return s;
        // O contexto Cogl é a "conexão" com a placa de vídeo.
        const context = actor.get_context().get_backend().get_cogl_context();
        const w = roundUp(Math.max(width, s?.width ?? 0));
        const h = roundUp(Math.max(height, s?.height ?? 0));
        const sw = Math.ceil(w / downscale);
        const sh = Math.ceil(h / downscale);
        this._surfaces = {
            width: w, height: h, downscale,
            source: new Surface(context, w, h, lookup(REDUCE_CODE)),
            reduced: new Surface(context, sw, sh, lookup(GAUSS_CODE)),
            horizontal: new Surface(context, sw, sh, lookup(GAUSS_CODE)),
            vertical: new Surface(context, sw, sh, p => p.set_blend('RGBA = ADD (SRC_COLOR, 0)')),
            glass: new Surface(context, w, h, p => p.add_snippet(snippetFor(GLSL_CODE, () =>
                Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, GLSL_DECLARATIONS, GLSL_CODE)))),
        };
        this._paramsDirty = true;
        this._cached = false;
        return this._surfaces;
    }

    /** Parâmetros que só dependem do tamanho, da escala e das opções. */
    _sendParams(s, width, height, scale, sigma) {
        const d = s.downscale;
        const rw = Math.ceil(width / d);
        const rh = Math.ceil(height / d);
        // Projeção: coordenadas = pixels de cada superfície; na do vidro, as
        // coordenadas lógicas do ator (ele desenha a si mesmo ali dentro).
        for (const x of [s.reduced, s.horizontal, s.vertical])
            x.framebuffer.orthographic(0, 0, x.width, x.height, 0, 1);
        for (const x of [s.source, s.glass])
            x.framebuffer.orthographic(0, 0, x.width / scale, x.height / scale, 0, 1);

        const limits = (x, usedW, usedH) => {
            x.uniform('uv_min', 0.5 / x.width, 0.5 / x.height);
            x.uniform('uv_max', (usedW - 0.5) / x.width, (usedH - 0.5) / x.height);
        };
        s.source.uniform('step', d / 4 / s.source.width, d / 4 / s.source.height);
        limits(s.reduced, rw, rh);
        s.reduced.uniform('sigma', sigma / d);
        s.reduced.uniform('step', 1 / s.reduced.width, 0);
        limits(s.horizontal, rw, rh);
        s.horizontal.uniform('sigma', sigma / d);
        s.horizontal.uniform('step', 0, 1 / s.horizontal.height);

        const b = Math.round(Math.min(1, this._brightness) * 255);
        s.vertical.pipeline.set_color(new Cogl.Color({red: b, green: b, blue: b, alpha: 255}));

        const pipeline = this._pipelineFor(s, this._program);
        const common = [['full', [width, height]], ['tex_scale', [width / s.glass.width, height / s.glass.height]],
            ['scale', [scale]]];
        for (const [name, values] of common)
            s.glass.uniformOn(pipeline, `orla_${name}`, values);
        if (this._program === 'orla') {
            const g = this._glass;
            s.glass.uniform('tint', ...g.tint);
            for (const name of ['target', 'adapt', 'saturation', 'refraction', 'dispersion', 'sheen', 'glow', 'angle', 'grain'])
                s.glass.uniform(name, g[name]);
        } else {
            for (const [name, values] of aeroUniforms(this._material.style, scale, this._reading))
                s.glass.uniformOn(pipeline, `aero_${name}`, values);
        }
    }

    /**
     * Onde estamos desenhando: em que canto do palco este framebuffer começa
     * (cada monitor tem o seu) e quantos pixels ele tem por unidade.
     *
     * A escala tem que ser a do FRAMEBUFFER. O get_resource_scale() do ator
     * é arredondado para cima (1,33 vira 2): com ele, numa tela em escala
     * fracionária, copiávamos um pedaço maior que a dock e o vidro acabava
     * antes do fim dela.
     */
    _readTarget(paintContext) {
        const framebuffer = paintContext.get_framebuffer();
        const t = this._target;
        t.framebuffer = framebuffer;
        t.width = framebuffer.get_width();
        t.height = framebuffer.get_height();
        const view = global.stage.peek_stage_views().find(v => v.get_framebuffer() === framebuffer);
        t.isView = Boolean(view);
        if (view) {
            view.get_layout(t.layout);
            t.x = t.layout.x;
            t.y = t.layout.y;
            t.scale = view.get_scale();
        } else {
            // Captura de tela, gravação de uma área (OneShot), conta-gotas: o
            // GNOME pinta o palco num framebuffer à parte e posiciona o pedaço
            // pedido deslocando o viewport. É dele que vêm a origem e a escala.
            // (Desligar o vidro aqui fazia a dock aparecer nas gravações só com
            // o contorno e as divisórias: a "lista".)
            const width = framebuffer.get_viewport_width();
            if (!(width > 0))
                return null;
            t.scale = width / global.stage.width;
            t.x = -framebuffer.get_viewport_x() / t.scale;
            t.y = -framebuffer.get_viewport_y() / t.scale;
        }
        return t;
    }

    /**
     * O redesenho deste quadro cobre o ator inteiro (na parte dele que está
     * nesta tela)? O GNOME só redesenha o que mudou: fora desse trecho, o
     * framebuffer ainda tem o quadro ANTERIOR, com os ícones e o próprio
     * vidro por cima. Copiar dali punha as cores dos ícones dentro do
     * desfoque, e a lente da borda as juntava numa faixa colorida.
     */
    _clipCovers(paintContext, actor) {
        const clip = paintContext.get_redraw_clip();
        if (!clip)
            return true;
        const t = this._target;
        const [ax, ay] = actor.get_transformed_position();
        const [aw, ah] = actor.get_transformed_size();
        const x1 = Math.max(Math.floor(ax), t.x);
        const y1 = Math.max(Math.floor(ay), t.y);
        const x2 = Math.min(Math.ceil(ax + aw), t.x + t.layout.width);
        const y2 = Math.min(Math.ceil(ay + ah), t.y + t.layout.height);
        if (x2 <= x1 || y2 <= y1)
            return true;
        const rect = new Mtk.Rectangle({x: x1, y: y1, width: x2 - x1, height: y2 - y1});
        return clip.contains_rectangle(rect) === Mtk.RegionOverlap.IN;
    }

    /** O que o ator desenha DENTRO do vidro mudou (o fundo da dock). */
    invalidateKept() {
        this._kept = null;
    }

    /** O retângulo do ator na tela (coordenadas do palco). */
    _stageRect(actor) {
        const ext = actor.get_transformed_extents();
        return {x: ext.origin.x, y: ext.origin.y, width: ext.size.width, height: ext.size.height};
    }

    /** O trecho redesenhado (dentro do ator) é só o que fica na frente dele? */
    _onlyFront(paintContext, actor) {
        const clip = paintContext.get_redraw_clip();
        if (!clip || !this.frontRects)
            return false;
        const region = clip.copy();
        const r = this._stageRect(actor);
        region.intersect_rectangle(new Mtk.Rectangle({
            x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width) + 1, height: Math.ceil(r.height) + 1,
        }));
        for (const f of this.frontRects()) {
            if (region.is_empty())
                break;
            // Para dentro (arredondando): o que sobra conta como "atrás".
            const x = Math.ceil(f.x), y = Math.ceil(f.y);
            region.subtract_rectangle(new Mtk.Rectangle({
                x, y, width: Math.floor(f.x + f.width) - x, height: Math.floor(f.y + f.height) - y,
            }));
        }
        return region.is_empty();
    }

    /** Pede o ator inteiro no próximo quadro (fora da pintura atual). */
    _queueFullRedraw() {
        if (this._fullRedrawId)
            return;
        this._fullRedrawId = GLib.idle_add(GLib.PRIORITY_HIGH, () => {
            this._fullRedrawId = 0;
            this.get_actor()?.queue_redraw();
            return GLib.SOURCE_REMOVE;
        });
    }

    vfunc_set_actor(actor) {
        if (!actor && this._fullRedrawId) {
            GLib.source_remove(this._fullRedrawId);
            this._fullRedrawId = 0;
        }
        this._ready = false;
        // Um ator "redirecionado" (todo St.Label: o St guarda o texto numa
        // textura) se pinta numa textura À PARTE, e só ela vai para a tela.
        // Ali dentro não existe tela atrás: o vidro copiava lixo (pedaços
        // de ícones, listras) e escondia o nome do app. Com o vidro, o ator
        // se pinta direto na tela; sem ele, volta ao que era.
        const old = this.get_actor();
        if (old && this._redirect !== undefined) {
            old.offscreen_redirect = this._redirect;
            this._redirect = undefined;
        }
        if (actor && this._mode === Shell.BlurMode.BACKGROUND && actor.offscreen_redirect) {
            this._redirect = actor.offscreen_redirect;
            actor.offscreen_redirect = 0;
        }
        super.vfunc_set_actor(actor);
    }

    /**
     * O véu de leitura segue a cor de VERDADE do texto da superfície (a da
     * dock vem do tema da dock; a dos menus, do tema do Shell): texto claro
     * pede véu escuro, e vice-versa. Seguir o modo do sistema deixava texto
     * branco sobre vidro claro quando os dois discordavam.
     */
    _syncReading(actor) {
        if (!actor.get_theme_node || !actor.get_stage())
            return;
        const c = actor.get_theme_node().get_foreground_color();
        const light = (0.2126 * c.red + 0.7152 * c.green + 0.0722 * c.blue) / 255 < 0.5;
        if (light !== this._reading.light) {
            this._reading = {...this._reading, light};
            this._materialKey = JSON.stringify([this._material, this._reading]);
            this._paramsDirty = true;
        }
    }

    /** Nó que copia para a textura o pedaço da tela atrás do ator. */
    _backgroundNode(actor, s, width, height) {
        const t = this._target;
        const [ax, ay] = actor.get_transformed_position();
        const x = Math.round((ax - t.x) * t.scale);
        const y = Math.round((ay - t.y) * t.scale);
        // Só existe fundo dentro da tela: o que passa da borda (o envelope
        // pode passar) é preenchido repetindo o último pixel válido.
        const left = Math.min(width - 1, Math.max(0, -x));
        const top = Math.min(height - 1, Math.max(0, -y));
        const right = Math.max(left + 1, Math.min(width, t.width - x));
        const bottom = Math.max(top + 1, Math.min(height, t.height - y));
        this._limitSource(s, left, top, right, bottom);
        const blit = Clutter.BlitNode.new(t.framebuffer);
        blit.add_blit_rectangle(x + left, y + top, left, top, right - left, bottom - top);
        return blit;
    }

    /** A parte da cópia que tem imagem de verdade (em pixels). */
    _limitSource(s, left, top, right, bottom) {
        const l = this._limits;
        if (l.surface === s && l.left === left && l.top === top && l.right === right && l.bottom === bottom)
            return;
        Object.assign(l, {surface: s, left, top, right, bottom});
        s.source.uniform('uv_min', (left + 0.5) / s.source.width, (top + 0.5) / s.source.height);
        s.source.uniform('uv_max', (right - 0.5) / s.source.width, (bottom - 0.5) / s.source.height);
    }

    vfunc_paint_node(node, paintContext, flags) {
        const actor = this.get_actor();
        if (!actor)
            return;
        // Tamanho do ator em pixels. Desfocando a tela, um pixel da textura
        // é um pixel da tela; desfocando o próprio ator (que não é copiado
        // de lugar nenhum), vale a resolução em que ele se desenha.
        const isActor = this._mode === Shell.BlurMode.ACTOR;
        const [width, height] = actor.get_size();
        const target = isActor ? null : this._readTarget(paintContext);
        if (!isActor && !target) {
            // Sem o desfoque, e sem mexer nas texturas do quadro de verdade.
            node.add_child(Clutter.ActorNode.new(actor, -1));
            return;
        }
        let scale = isActor ? actor.get_resource_scale() : target.scale;
        // Um popup abrindo com escala (0,9 → 1): o vidro é feito no tamanho em
        // que ele está NA TELA, senão a cópia do fundo sairia desalinhada.
        if (!isActor && width > 0) {
            const k = actor.get_transformed_size()[0] / width;
            if (k > 0.05 && Math.abs(k - 1) > 0.001)
                scale *= k;
        }
        const pw = Math.ceil(width * scale);
        const ph = Math.ceil(height * scale);
        // `!(x > 0)` também pega NaN (ator ainda sem tamanho/escala).
        if (!(pw > 0) || !(ph > 0))
            return;

        const sigma = this._radius * scale / 2;
        let downscale = 1;
        const {maxSigma, maxDownscale} = this._quality;
        while (sigma / downscale > maxSigma && downscale < maxDownscale)
            downscale *= 2;
        const s = this._ensureSurfaces(actor, pw, ph, downscale);

        if (this._reading.auto)
            this._syncReading(actor);
        const last = this._lastSize;
        const dirty = this._paramsDirty || !last || last[0] !== pw || last[1] !== ph || last[2] !== scale;
        if (dirty) {
            this._paramsDirty = false;
            this._cached = false;
            this._lastSize = [pw, ph, scale];
            this._sendParams(s, pw, ph, scale, sigma);
        }

        // A máscara muda a cada quadro da ampliação: são só 2 vetores e o raio.
        const mask = this._mask;
        const mx = mask ? mask[0] : 0, my = mask ? mask[1] : 0;
        const mw = mask ? mask[2] : width, mh = mask ? mask[3] : height;
        const lm = this._lastMask;
        if (dirty || !lm || lm[0] !== mx || lm[1] !== my || lm[2] !== mw || lm[3] !== mh) {
            this._lastMask = [mx, my, mw, mh];
            const w = Math.max(1, mw * scale), h = Math.max(1, mh * scale);
            const radius = Math.min(this._cornerRadius * scale, w / 2, h / 2);
            for (const program of new Set([this._program, this._fade?.from].filter(Boolean))) {
                const pipeline = this._pipelineFor(s, program);
                s.glass.uniformOn(pipeline, 'orla_size', [w, h]);
                s.glass.uniformOn(pipeline, 'orla_offset', [mx * scale, my * scale]);
                s.glass.uniformOn(pipeline, 'orla_radius', [radius]);
            }
        }

        // Troca de material: o novo aparece enquanto o anterior some.
        const glass = this._pipelineFor(s, this._program);
        const fading = this._fade && this._fade.from !== this._program ? this._pipelineFor(s, this._fade.from) : null;
        const t = fading ? Math.min(1, (GLib.get_monotonic_time() - this._fade.start) / (FADE_MS * 1000)) : 1;
        // E a opacidade do ator na tela (a animação de abrir um popup): o
        // vidro some e aparece junto com o conteúdo.
        const opacity = isActor ? 1 : actor.get_paint_opacity() / 255;
        s.glass.uniformOn(glass, 'orla_fade', [t * opacity]);
        if (fading)
            s.glass.uniformOn(fading, 'orla_fade', [(1 - t) * opacity]);

        // Redesenho parcial em cima do ator: reaproveita o último vidro certo
        // (o fundo atrás não mudou, ou mudou e o quadro seguinte refaz) e
        // pede o ator inteiro no próximo quadro. Sem vidro pronto ainda
        // (acabou de aparecer, mudou de tamanho), desenha e refaz em seguida.
        const partial = !isActor && target.isView && !this._clipCovers(paintContext, actor);
        // Popup aparecendo ou sumindo (só a opacidade muda), no mesmo lugar,
        // e nada atrás mudou: o desfoque do quadro anterior vale. No quadro
        // em que a opacidade chega ao fim, ele é refeito (vidro sempre certo
        // com o popup parado).
        const [ax, ay] = isActor ? [0, 0] : actor.get_transformed_position();
        const kept = this._kept;
        const sameKept = !isActor && this._ready && !dirty && this.damage && kept &&
            kept.framebuffer === target.framebuffer &&
            kept.x === ax && kept.y === ay && kept.width === pw && kept.height === ph &&
            !this.damage.changedSince(kept.generation, kept.rect, this.damageOwner);
        // Só mudou o que fica na frente do vidro (um popup abrindo por cima,
        // um ícone): o trecho redesenhado cabe nessas áreas.
        const onlyFront = sameKept && this._onlyFront(paintContext, actor);
        const fadeKeep = sameKept && (actor.get_paint_opacity() < 255 || onlyFront);
        // Parcial: o ator inteiro no próximo quadro, para refazer com a tela
        // toda certa — a não ser que se saiba que nada mudou atrás: nada
        // anotado (damage.js) e o trecho redesenhado é só o da frente.
        if (partial && !onlyFront)
            this._queueFullRedraw();
        // O vidro pronto: só o retângulo visível vai para a tela.
        const reuse = isActor
            ? this._cached && !(flags & Clutter.EffectPaintFlags.ACTOR_DIRTY)
            : (partial && this._ready && !dirty) || fadeKeep;
        const out = reuse
            ? Clutter.PipelineNode.new(glass)
            : Clutter.LayerNode.new_to_framebuffer(s.glass.framebuffer, glass);
        const tx = scale / s.glass.width, ty = scale / s.glass.height;
        const box = new Clutter.ActorBox({x1: mx, y1: my, x2: mx + mw, y2: my + mh});
        out.add_texture_rectangle(box, mx * tx, my * ty, (mx + mw) * tx, (my + mh) * ty);
        node.add_child(out);
        if (fading) {
            // Lê a mesma textura, que a camada acima acabou de preencher.
            const old = Clutter.PipelineNode.new(fading);
            old.add_texture_rectangle(box, mx * tx, my * ty, (mx + mw) * tx, (my + mh) * ty);
            node.add_child(old);
        }
        if (reuse) {
            if (!isActor) {
                // O conteúdo por cima vem de novo; o de dentro já está no vidro.
                this.stats.reused++;
                if (this._contentOnTop)
                    node.add_child(Clutter.ActorNode.new(actor, -1));
            }
            return;
        }

        // A cadeia do desfoque, de fora para dentro (ver o topo do arquivo).
        const rw = Math.ceil(pw / downscale);
        const rh = Math.ceil(ph / downscale);
        s.glass.framebuffer.clear4f(Cogl.BufferBit.COLOR, 0, 0, 0, 0);
        const vertical = s.vertical.layer(rw, rh, width, height);
        const horizontal = s.horizontal.layer(rw, rh, rw, rh);
        const reduced = s.reduced.layer(rw, rh, rw, rh);
        const source = s.source.layer(pw, ph, rw, rh);
        out.add_child(vertical);
        vertical.add_child(horizontal);
        horizontal.add_child(reduced);
        reduced.add_child(source);
        if (isActor) {
            s.source.framebuffer.clear4f(Cogl.BufferBit.COLOR, 0, 0, 0, 0);
            this._limitSource(s, 0, 0, pw, ph);
            source.add_child(Clutter.ActorNode.new(actor, -1));
            this._cached = true;
        } else {
            source.add_child(this._backgroundNode(actor, s, pw, ph));
            this.stats.copied++;
            this._ready = !partial;
            this._kept = this._ready && this.damage
                ? {framebuffer: target.framebuffer, x: ax, y: ay, width: pw, height: ph,
                    generation: this.damage.generation, rect: this._stageRect(actor)}
                : null;
            const content = Clutter.ActorNode.new(actor, -1);
            if (this._contentOnTop)
                node.add_child(content);
            else
                out.add_child(content);
        }
    }
});
