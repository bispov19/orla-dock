// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// magnifier.js — o "motor" da ampliação, pensado para ser FLUIDO.
//
// O problema da versão ingênua: aplicar a onda direto em cada evento de
// movimento do mouse. Esses eventos chegam em intervalos irregulares (às
// vezes 3 num quadro, às vezes nenhum), então os ícones andam aos trancos.
//
// A solução (a mesma ideia usada em motores de jogos):
//   1. o mouse só atualiza o ALVO (onde a onda deveria estar);
//   2. um relógio sincronizado com a tela (Clutter.Timeline, que dispara
//      'new-frame' uma vez por quadro do monitor) move os valores ATUAIS
//      uma fração do caminho em direção ao alvo, a cada quadro;
//   3. quando tudo chega no alvo, o relógio para (não gasta CPU à toa).
//
// A fração é independente da taxa de atualização da tela:
//
//     fator = 1 − (1 − suavidade) ^ (dt / 16,7 ms)
//
// Assim, num monitor de 60 Hz ou de 144 Hz a sensação é a mesma.
//
// Dentro ou fora? Enquanto o relógio roda, CADA quadro lê a posição real do
// ponteiro e a dock responde pela geometria (lib/hoverArea.js). Nada depende de
// um evento de saída chegar, nem de tempo: no primeiro quadro com o ponteiro
// fora, o alvo já é 1, a partir do valor atual. O relógio só para com o
// ponteiro fora e tudo exatamente em repouso (docs/MAGNIFICACAO.md).
//
// Estilos de movimento: além do formato da onda
// (magnification.js), alguns estilos giram ou deformam os ícones:
//   Fluido     só a onda;
//   Dominó     os vizinhos tombam para os lados (rotação no plano);
//   Cilindro   os ícones giram em 3D como num tambor;
//   Magnético  os vizinhos são puxados em direção ao cursor;
//   Gelatina   os ícones esticam/achatam conforme a velocidade do mouse;
//   Coverflow  os ícones dos lados viram em 3D, como capas de disco.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import {computeWave, getProfile, smoothstep, waveOffset} from './magnification.js';
import {ZOOM_SPRING, ZOOM_SPRING_OUT} from './popupMotion.js';

const REFERENCE_FRAME_MS = 1000 / 60;
const MAX_STEP_MS = 24;
const EPSILON_SCALE = 0.001;
const EPSILON_PX = 0.15;
const EPSILON_DEG = 0.05;
const VELOCITY_DECAY = 0.85;   // a "inércia" da gelatina some aos poucos

// Canais animados de cada ícone (cada um tem alvo e valor atual):
//   scale  escala no eixo principal     cross  escala no eixo cruzado
//   offset deslocamento no eixo principal
//   rotA   rotação no plano (Dominó)    rotB   rotação 3D (Cilindro, Coverflow)
const CHANNELS = ['scale', 'cross', 'offset', 'rotA', 'rotB'];
const REST = {scale: 1, cross: 1, offset: 0, rotA: 0, rotB: 0};
const EPSILON = {scale: EPSILON_SCALE, cross: EPSILON_SCALE, offset: EPSILON_PX, rotA: EPSILON_DEG, rotB: EPSILON_DEG};

export class Magnifier {
    constructor(dock) {
        this._dock = dock;
        this._pointer = 0;        // posição do cursor no eixo principal
        this._velocity = 0;       // velocidade do cursor (px/ms), suavizada
        this._lastMotion = 0;
        this._targetZoom = 0;     // 1 = cursor na dock, 0 = fora
        // O quanto a onda amplia AGORA, a caminho de _targetZoom, numa mola
        // criticamente amortecida: entrar e sair da dock começam devagar
        // (velocidade zero), sem o salto do primeiro quadro, e terminam sem
        // passar do ponto. Sair começa no mesmo quadro (sem espera).
        this._zoom = 0;
        this._zoomVelocity = 0;
        this._capacity = 0;
        this._lastTime = 0;
        this._bgStart = null;
        this._bgEnd = null;
        this._target = {};
        this._current = {};
        this._slots = [];         // qual item está em cada posição dos canais
        this._settled = true;     // nada a mover neste quadro

        // Uma Timeline "infinita" ligada ao _root: ela usa o relógio de
        // quadros do monitor onde a dock está.
        this._timeline = new Clutter.Timeline({
            actor: dock.root,
            duration: 1000,
            repeat_count: -1,
        });
        this._timeline.connect('new-frame', () => this._tick());

        // As opções ficam guardadas aqui e só são relidas quando mudam: ler
        // o GSettings dezenas de vezes por segundo, no meio da animação,
        // custava tempo de quadro à toa.
        this._readOptions();
        this._settingsId = dock.settings.connect('changed', (_s, key) => {
            if (key.startsWith('magnification-'))
                this._readOptions();
        });
    }

    destroy() {
        this._dock.settings.disconnect(this._settingsId);
        this._timeline.stop();
        this._timeline = null;
    }

    _readOptions() {
        const s = this._dock.settings;
        const style = s.get_string('magnification-style');
        this._opt = {
            style,
            profile: getProfile(style),
            // "Abrir espaço": os vizinhos se afastam. A força 2 corresponde
            // a afastar exatamente o necessário; valores maiores afastam menos.
            push: s.get_boolean('magnification-make-room') ? 2 / s.get_double('magnification-push') : 0,
            radius: s.get_double('magnification-radius'),
            tilt: s.get_int('magnification-domino-tilt'),
            curve: s.get_int('magnification-cylinder-angle'),
            pull: s.get_int('magnification-magnetic-strength'),
            stretch: s.get_double('magnification-jelly-stretch'),
            squish: s.get_double('magnification-jelly-squish'),
            card: s.get_int('magnification-coverflow-angle'),
            smoothness: s.get_double('magnification-smoothness'),
            rise: s.get_int('magnification-rise'),
        };
    }

    /**
     * Até quanto a onda pode esticar cada ponta do fundo (px). É o maior
     * deslocamento possível de um ponto: (fator − 1) × alcance × a integral
     * inteira da curva — o cursor longe da ponta, a onda toda de um lado.
     * A dock usa isso para dar ao vidro um tamanho fixo durante a ampliação.
     */
    get backgroundReach() {
        const g = this._dock.geometry;
        const o = this._opt;
        if (!g || o.push <= 0 || g.maxScale <= 1)
            return 0;
        const range = g.iconSize * o.radius;
        return o.push * waveOffset(range * 2, 0, g.maxScale - 1, range, o.profile) + 1;
    }

    _ensureCapacity(n) {
        if (this._capacity >= n)
            return;
        const size = Math.max(n, this._capacity * 2, 16);
        for (const channel of CHANNELS) {
            for (const store of [this._target, this._current]) {
                const old = store[channel];
                const arr = new Float64Array(size).fill(REST[channel]);
                if (old)
                    arr.set(old.subarray(0, Math.min(old.length, size)));
                store[channel] = arr;
            }
        }
        this._capacity = size;
    }

    /** O cursor se moveu sobre a dock (posição no eixo principal). */
    pointerMoved(main) {
        const now = GLib.get_monotonic_time();
        if (this._lastMotion) {
            const dt = Math.min(60, Math.max(8, (now - this._lastMotion) / 1000));
            const instant = (main - this._pointer) / dt;
            this._velocity += (instant - this._velocity) * 0.4;
        }
        this._lastMotion = now;
        this._pointer = main;
        this._targetZoom = 1;
        this._settled = false;
        this._start();
    }

    /** Recomeça o relógio, de onde cada ícone está (autorreparo). */
    repair() {
        this._timeline.stop();
        this._settled = false;
        this._start();
    }

    /** Confere o ponteiro já no próximo quadro. */
    wake() {
        this._start();
    }

    /**
     * Quanto o ícone ampliado em `main` passa da face de dentro do fundo (px;
     * 0 = nenhum ali). A dock usa para saber se o ponteiro ainda está nela.
     */
    protrusionAt(main) {
        const d = this._dock;
        const g = d.geometry;
        const c = this._current;
        if (!g || !c.scale)
            return 0;
        // Do lado da borda até a base do ícone.
        const base = g.axis.edgeAtEnd ? g.thickness - g.iconCross - g.iconSize : g.iconCross;
        let most = 0;
        for (let i = 0; i < d.waveCount; i++) {
            if (c.scale[i] <= 1.001)
                continue;
            const center = d.waveStarts[i] + d.waveLengths[i] / 2 + c.offset[i];
            if (Math.abs(main - center) > g.iconSize * c.scale[i] / 2)
                continue;
            most = Math.max(most, base + g.iconSize * c.cross[i] + this._lift(c.scale[i]) - g.thickness);
        }
        return most;
    }

    /** Elevação suave, proporcional ao quanto o ícone está ampliado. */
    _lift(scale) {
        return this._opt.rise * smoothstep(0, 1, (scale - 1) / Math.max(0.001, this._dock.geometry.maxScale - 1));
    }

    /** O cursor saiu da dock: volta tudo ao normal, suavemente, de onde está. */
    leave() {
        this._targetZoom = 0;
        this._lastMotion = 0;
        this._settled = false;
        this._start();
    }

    /** Zera na hora, sem animação (a dock não está na tela). */
    reset() {
        this._targetZoom = 0;
        this._zoom = 0;
        this._zoomVelocity = 0;
        this._velocity = 0;
        this._lastMotion = 0;
        for (const channel of CHANNELS)
            this._current[channel]?.fill(REST[channel]);
        this._bgStart = this._bgEnd = null;
        this._settled = true;
        this._timeline.stop();
        this._apply();
    }

    /** Algo ainda está se movendo? */
    get moving() {
        return !this._settled;
    }

    /** O relógio está rodando? (parado = custo zero) */
    get running() {
        return Boolean(this._timeline?.is_playing());
    }

    /** A maior escala agora (1 = tudo em repouso). */
    get peak() {
        let most = 1;
        for (let i = 0; i < this._dock.waveCount && this._current.scale; i++)
            most = Math.max(most, this._current.scale[i]);
        return most;
    }

    /** Só reposiciona o fundo (a dock está mudando de tamanho). */
    refreshBackground() {
        const d = this._dock;
        d.placeBackground(d.baseStart + (this._bgStart ?? 0), d.baseEnd + (this._bgEnd ?? 0));
    }

    get active() {
        return this._targetZoom > 0;
    }

    /** O layout mudou (item entrou/saiu, tamanho mudou): reaplica. */
    layoutChanged() {
        this._ensureCapacity(this._dock.waveCount + 1);
        this._remap();
        if (this._timeline.is_playing()) {
            // O próximo quadro recalcula o alvo com o ponteiro de agora, de onde
            // cada ícone está; o fundo já segue o layout.
            this._settled = false;
            this._apply();
            return;
        }
        // Parado = já tinha chegado no alvo. Recalcula o alvo para o novo
        // layout e "encaixa" direto nele.
        const count = this._dock.waveCount;
        this._computeTargets();
        for (const channel of CHANNELS)
            this._current[channel].set(this._target[channel].subarray(0, count));
        this._backgroundTarget();
        this._bgStart = this._bgStartTarget;
        this._bgEnd = this._bgEndTarget;
        this._apply();
    }

    /**
     * Um item entrou, saiu ou mudou de lugar: cada um leva consigo a própria
     * ampliação (os canais são por posição, e a posição de todos mudou).
     */
    _remap() {
        const order = this._dock.orderedItems;
        const count = this._dock.waveCount;
        const slots = this._slots;
        let same = slots.length === count;
        for (let i = 0; same && i < order.length; i++)
            same = order[i].waveIndex === undefined || slots[order[i].waveIndex] === order[i];
        if (same)
            return;
        const before = new Map(slots.map((item, i) => [item, i]));
        const next = new Array(count);
        for (const item of order) {
            if (item.waveIndex !== undefined)
                next[item.waveIndex] = item;
        }
        for (const channel of CHANNELS) {
            const old = this._current[channel].slice();
            for (let i = 0; i < count; i++)
                this._current[channel][i] = before.has(next[i]) ? old[before.get(next[i])] : REST[channel];
        }
        this._slots = next;
    }

    _start() {
        this._ensureCapacity(this._dock.waveCount + 1);
        if (!this._timeline.is_playing()) {
            this._lastTime = 0;     // o primeiro quadro anda um quadro, nem mais nem menos
            this._timeline.start();
        }
    }

    _computeTargets() {
        const d = this._dock;
        const g = d.geometry;
        const o = this._opt;
        const count = d.waveCount;
        const t = this._target;
        this._style = o.style;
        this._profile = o.profile;
        this._push = o.push;
        const amplitude = (g.maxScale - 1) * this._zoom;
        const range = g.iconSize * o.radius;
        this._amplitude = amplitude;
        this._range = range;
        computeWave(d.waveStarts, d.waveLengths, count, this._pointer,
            amplitude, range, t.scale, t.offset, this._profile);

        const zoom = this._zoom;
        const style = this._style;
        const {tilt, curve, pull, stretch, squish, card} = o;
        const velocity = Math.max(-1, Math.min(1, this._velocity * 0.5));

        for (let i = 0; i < count; i++) {
            t.offset[i] *= this._push;
            t.cross[i] = t.scale[i];
            t.rotA[i] = 0;
            t.rotB[i] = 0;
            if (zoom <= 0 || amplitude <= 0)
                continue;
            // delta > 0: o ícone está ANTES do cursor (à esquerda/acima).
            const center = d.waveStarts[i] + d.waveLengths[i] / 2;
            const delta = this._pointer - center;
            const ratio = Math.abs(delta) / range;
            if (ratio >= 1)
                continue;
            const side = delta > 0 ? 1 : -1;

            switch (style) {
            case 'domino':
                t.rotA[i] = side * Math.sin(ratio * Math.PI) * tilt;
                break;
            case 'cylinder':
                t.rotB[i] = -Math.sin(Math.max(-1, Math.min(1, delta / range)) * Math.PI / 2) * curve;
                break;
            case 'coverflow':
                if (Math.abs(delta) > 2)
                    t.rotB[i] = side * smoothstep(0, 0.85, ratio) * card;
                break;
            case 'magnetic':
                t.offset[i] += side * Math.sin(ratio * Math.PI) * (1 - ratio) * pull;
                break;
            case 'jelly': {
                // Mistura da posição (60%) com a velocidade do mouse (40%).
                const bell = (Math.cos(ratio * Math.PI) + 1) / 2;
                const drive = (Math.sin(delta / range * Math.PI) * 0.6 + velocity * 0.4) * bell;
                const grow = drive >= 0 ? drive * stretch : -Math.abs(drive) * squish;
                const flat = drive >= 0 ? drive * squish : -Math.abs(drive) * stretch;
                const base = t.scale[i];
                t.scale[i] = Math.max(0.35, base * (1 + grow));
                t.cross[i] = Math.max(0.35, base * (1 - flat));
                t.offset[i] += drive * stretch * 24;
                break;
            }
            }
        }
    }

    /**
     * Quanto a onda empurra cada ponta do fundo. É o DESLOCAMENTO que é
     * suavizado, não a posição: se o layout muda no meio da ampliação (um
     * app novo entra na dock), o fundo acompanha os itens no mesmo quadro.
     */
    _backgroundTarget() {
        const d = this._dock;
        this._bgStartTarget = this._backgroundOffset(d.baseStart);
        this._bgEndTarget = this._backgroundOffset(d.baseEnd);
    }

    _backgroundOffset(u) {
        return this._push * waveOffset(u, this._pointer, this._amplitude, this._range, this._profile);
    }

    _tick() {
        const d = this._dock;
        if (!d.geometry)
            return;
        const now = GLib.get_monotonic_time();
        // Depois de uma travada, anda no máximo isto: atrasa, mas não pula.
        const dt = this._lastTime ? Math.min(MAX_STEP_MS, (now - this._lastTime) / 1000) : REFERENCE_FRAME_MS;
        this._lastTime = now;
        d.followPointer();
        // Ponteiro parado sobre a dock: só confere onde ele está.
        if (this._settled) {
            this._stopIfDone();
            return;
        }

        const smoothness = this._opt.smoothness;
        const factor = 1 - Math.pow(1 - smoothness, dt / REFERENCE_FRAME_MS);

        let moving = this._stepZoom(dt);
        this._computeTargets();
        // Sem movimento novo, a velocidade (Gelatina) vai a zero aos poucos.
        this._velocity *= Math.pow(VELOCITY_DECAY, dt / REFERENCE_FRAME_MS);
        moving ||= Math.abs(this._velocity) > 0.01 && this._style === 'jelly';

        const count = d.waveCount;
        for (const channel of CHANNELS) {
            const target = this._target[channel];
            const current = this._current[channel];
            const eps = EPSILON[channel];
            for (let i = 0; i < count; i++) {
                const diff = target[i] - current[i];
                if (Math.abs(diff) > eps) {
                    current[i] += diff * factor;
                    moving = true;
                } else {
                    current[i] = target[i];
                }
            }
        }

        // As pontas do fundo também são suavizadas.
        this._backgroundTarget();
        const start = this._bgStartTarget, end = this._bgEndTarget;
        if (this._bgStart === null) {
            this._bgStart = start;
            this._bgEnd = end;
        } else {
            this._bgStart += (start - this._bgStart) * factor;
            this._bgEnd += (end - this._bgEnd) * factor;
            if (Math.abs(start - this._bgStart) > EPSILON_PX || Math.abs(end - this._bgEnd) > EPSILON_PX) {
                moving = true;
            } else {
                this._bgStart = start;
                this._bgEnd = end;
            }
        }

        this._apply();
        this._settled = !moving;
        this._stopIfDone();
    }

    /**
     * Um passo da mola do zoom (solução exata da mola criticamente
     * amortecida: estável com qualquer intervalo entre quadros). Devolve se
     * ainda se move.
     */
    _stepZoom(dt) {
        const target = this._targetZoom;
        const e = this._zoom - target;
        const v = this._zoomVelocity;
        if (Math.abs(e) < 0.0005 && Math.abs(v) < 0.005) {
            this._zoom = target;
            this._zoomVelocity = 0;
            return false;
        }
        const w = target < this._zoom ? ZOOM_SPRING_OUT : ZOOM_SPRING;
        const t = dt / 1000;
        const decay = Math.exp(-w * t);
        const c = v + w * e;
        this._zoom = target + (e + c * t) * decay;
        this._zoomVelocity = (v - w * c * t) * decay;
        return true;
    }

    /**
     * Parada limpa: ponteiro fora e tudo exatamente em repouso. (Uma barra que
     * não amplia também para com ele em cima: não há o que acompanhar.)
     */
    _stopIfDone() {
        if (!this._settled || this._dock.hovered && this._dock.magnifies)
            return;
        this._timeline.stop();
        this._dock.magnifierStopped();
    }

    /** Escreve os valores atuais nos atores (escala, translação, rotação). */
    _apply() {
        const d = this._dock;
        const g = d.geometry;
        if (!g || !this._current.scale)
            return;
        const c = this._current;
        for (const item of d.orderedItems) {
            const i = item.waveIndex;
            if (i === undefined || i >= this._capacity)
                continue;
            item.setWave(c.scale[i], c.offset[i], this._lift(c.scale[i]), c.cross[i], c.rotA[i], c.rotB[i]);
        }
        this.refreshBackground();
        d.queueGlassRedraw(true);
    }
}
