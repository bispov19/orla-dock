// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// Mede a dock quadro a quadro enquanto janelas abrem, maximizam, minimizam,
// restauram e fecham — com a AeroLights ligada ou não (scripts/test-coexist.sh).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import System from 'system';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const ORLA = 'orla-dock@viniciusbispo19';
const AERO = 'aerolights@bispov19';
const FRAME_MS = 1000 / 60;
const ROUNDS = Number(GLib.getenv('CO_ROUNDS') || 5);
const SIZES = (GLib.getenv('CO_SIZES') || '49').split(',').map(Number);
const APPS = (GLib.getenv('CO_APPS') || 'org.gnome.TextEditor.desktop').split(',');
const ICONS = Number(GLib.getenv('CO_ICONS') || 20);

const now = () => GLib.get_monotonic_time() / 1000;
const log = (...a) => console.log('COEX', ...a);
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));
async function waitFor(cond, ms = 6000) {
    for (let t = 0; t < ms; t += 20) {
        if (cond())
            return true;
        await sleep(20);
    }
    return false;
}
const check = (ok, what) => log(ok ? 'PASS' : 'FAIL', what);
const ext = uuid => Main.extensionManager.lookup(uuid);
const on = uuid => ext(uuid)?.state === 1 ? ext(uuid).stateObj : null;
const dock = () => on(ORLA)?._manager?._docks[0] ?? null;

const normals = () => global.get_window_actors().map(a => a.meta_window)
    .filter(w => w.get_window_type() === Meta.WindowType.NORMAL);

/** Efeitos de genie vivos (de qualquer extensão) e clones de janela no palco. */
function leftovers() {
    let genies = 0, clones = 0;
    const walk = actor => {
        for (const e of actor.get_effects?.() ?? []) {
            if (/Genie/.test(e.constructor.name) || /genie/.test(e.get_name?.() ?? ''))
                genies++;
        }
        if (actor instanceof Clutter.Clone && actor.source instanceof Meta.WindowActor)
            clones++;
        for (const c of actor.get_children())
            walk(c);
    };
    walk(global.stage);
    return {genies, clones};
}

class Probe {
    constructor() {
        this.frames = [];
        this.events = [];
        this.counts = {relayout: 0, layoutItems: 0, samples: 0, sampleMs: 0, sampleMax: 0, samplesInAnim: 0, surfaces: 0,
            paintForeign: 0, deforms: 0, texturaErrada: 0};
        this.jumps = [];
        this.double = 0;
        this._undo = [];
        this._inFrame = {relayout: 0, layoutItems: 0};
        const d = dock();
        const wrap = (o, n, before, after) => {
            const own = Object.hasOwn(o, n), orig = o[n];
            o[n] = function (...args) {
                before?.(this, args);
                try {
                    return orig.apply(this, args);
                } finally {
                    after?.(this, args);
                }
            };
            this._undo.push(() => own ? (o[n] = orig) : delete o[n]);
        };
        if (d) {
            wrap(d, 'relayout', () => {
                this.counts.relayout++;
                this._inFrame.relayout++;
            });
            wrap(d, '_layoutItems', () => {
                this.counts.layoutItems++;
                this._inFrame.layoutItems++;
            });
            const fx = d._blurEffect;
            wrap(fx, '_ensureSurfaces', self => (this._s = self._surfaces), self => {
                if (self._surfaces !== this._s)
                    this.counts.surfaces++;
            });
            wrap(fx, '_readTarget', null, () => {
                if (!global.stage.peek_stage_views().some(v => v.get_framebuffer() === fx._target.framebuffer))
                    this.counts.paintForeign++;
            });
        }
        const sampler = on(AERO)?._manager?.sampler;
        if (sampler) {
            let t = 0;
            wrap(sampler, 'read', () => (t = now()), () => {
                const ms = now() - t;       // a parte síncrona
                this.counts.samples++;
                this.counts.sampleMs += ms;
                this.counts.sampleMax = Math.max(this.counts.sampleMax, ms);
                if (global.get_window_actors().some(a => a.get_effects().some(e => e instanceof Clutter.DeformEffect) ||
                    a.get_transition('scale-x') || a.get_transition('opacity')))
                    this.counts.samplesInAnim++;
            });
        }
        this._ids = [
            global.stage.connect('before-update', () => (this._start = now())),
            global.stage.connect('after-paint', () => this._frame()),
        ];
        this._last = now();
        this.stalls = [];
        this._tick = GLib.timeout_add(GLib.PRIORITY_HIGH, 2, () => {
            const t = now();
            if (t - this._last > FRAME_MS)
                this.stalls.push(+(t - this._last).toFixed(1));
            this._last = t;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _frame() {
        const d = dock();
        const t = now();
        const f = {t, work: this._start ? t - this._start : 0};
        this._start = 0;
        if (d?._skin?.get_stage()) {
            const [x, y] = d._skin.get_transformed_position();
            const [w, h] = d._skin.get_transformed_size();
            Object.assign(f, {x, y, w, h});
            const p = this.frames.at(-1);
            // Largura: animada, nunca de uma vez. Altura e borda: nunca mudam
            // sem motivo (o deslize até a borda é no eixo y, contínuo).
            if (p && p.w !== undefined && t - p.t < 400) {
                const dw = Math.abs(w - p.w), dh = Math.abs(h - p.h), dy = Math.abs(y - p.y);
                if (dw > (this.hover ? 60 : 24) || dh > 1 || dy > 8)
                    this.jumps.push({dw: Math.round(dw), dh: Math.round(dh), dy: Math.round(dy), step: this.step});
            }
            if (this._inFrame.relayout > 1 || this._inFrame.layoutItems > 1)
                this.double++;
        }
        this._inFrame = {relayout: 0, layoutItems: 0};
        // O genie desenha a janela numa textura: ela tem que cobrir a janela,
        // e nada além (senão a imagem sai torta, deslocada ou com sobra).
        for (const a of global.get_window_actors()) {
            const e = a.get_effects().find(x => x instanceof Clutter.DeformEffect);
            if (!e)
                continue;
            this.counts.deforms++;
            const tex = e.get_texture?.();
            const b = a.meta_window.get_buffer_rect();
            const k = Math.ceil(a.get_resource_scale());
            if (tex && (Math.abs(tex.get_width() / k - b.width) > 8 || Math.abs(tex.get_height() / k - b.height) > 8))
                this.counts.texturaErrada++;
            const info = {textura: tex ? [tex.get_width(), tex.get_height()] : null, ator: [a.width, a.height], buffer: [b.width, b.height],
                filhos: a.get_children().map(c => `${c.name ?? '-'}:${c.has_allocation() ? 1 : 0}`).join(' ')};
            const key = JSON.stringify(info);
            this.deform ??= new Map();
            this.deform.set(key, (this.deform.get(key) ?? 0) + 1);
        }
        this.frames.push(f);
    }

    stop() {
        GLib.source_remove(this._tick);
        this._ids.forEach(id => global.stage.disconnect(id));
        this._undo.reverse().forEach(u => u());
        const work = this.frames.map(f => f.work).sort((a, b) => a - b);
        const gaps = this.frames.slice(1).map((f, i) => f.t - this.frames[i].t).filter(g => g < 120);
        const pct = p => work.length ? +work[Math.min(work.length - 1, Math.floor(work.length * p))].toFixed(2) : 0;
        const c = this.counts;
        return {
            quadros: work.length, media: +(work.reduce((a, b) => a + b, 0) / Math.max(1, work.length)).toFixed(2),
            p95: pct(0.95), p99: pct(0.99), max: pct(1), acima16: work.filter(w => w > FRAME_MS).length,
            atrasados: gaps.filter(g => g > FRAME_MS * 1.6).length,
            travadas: this.stalls.length, piorTravada: Math.max(0, ...this.stalls),
            saltos: this.jumps.length, duplos: this.double, ...c,
            sampleMs: +c.sampleMs.toFixed(1), sampleMax: +c.sampleMax.toFixed(1),
        };
    }
}

async function openApp(id) {
    const before = new Set(normals());
    const app = Shell.AppSystem.get_default().lookup_app(id);
    if (!app)
        return null;
    app.open_new_window(-1);
    await waitFor(() => normals().some(w => !before.has(w)), 10000);
    const win = normals().find(w => !before.has(w)) ?? null;
    if (win)
        await waitFor(() => win.get_frame_rect().width > 100);
    return win;
}

/** O estado que tem que valer depois que tudo assenta. */
function settled(win, what) {
    const problems = [];
    const left = leftovers();
    if (left.genies)
        problems.push(`${left.genies} genie(s) vivo(s)`);
    const d = dock();
    if (d) {
        const thumbs = d.getItems().filter(i => i.key.startsWith('win:')).length;
        if (left.clones > thumbs + 1)
            problems.push(`${left.clones} clones para ${thumbs} miniaturas`);
        problems.push(...(d.fitProblems?.() ?? []));
        if (d._reshape)
            problems.push('transição pendurada');
        for (const item of d.getItems()) {
            if (item.waveScale !== undefined && Math.abs(item.waveScale - 1) > 0.01)
                problems.push(`ampliação presa em ${item.key} (${item.waveScale.toFixed(2)})`);
            if (item.growth !== 1 || item.opacity !== 255 || Math.abs(item.scale_x - 1) > 0.01)
                problems.push(`item ${item.key}: growth ${item.growth} opacity ${item.opacity} scale ${item.scale_x}`);
        }
    }
    const actor = win?.get_compositor_private();
    if (actor && !win.minimized) {
        const r = win.get_buffer_rect();
        if (actor.opacity !== 255 || Math.abs(actor.scale_x - 1) > 0.001 || Math.abs(actor.x - r.x) > 1 || Math.abs(actor.y - r.y) > 1 ||
            actor.translation_x || actor.translation_y)
            problems.push(`janela: opacity ${actor.opacity} scale ${actor.scale_x} pos ${actor.x},${actor.y} vs ${r.x},${r.y}`);
        if (Math.abs(actor.width - r.width) > 1 || Math.abs(actor.height - r.height) > 1)
            problems.push(`ator ${actor.width}x${actor.height} ≠ buffer ${r.width}x${r.height}`);
        const content = actor.get_children().find(c => !c.name?.startsWith('aerolights'));
        if (content && content.opacity !== 255)
            problems.push(`conteúdo invisível (${content.opacity})`);
    }
    if (problems.length)
        log('PROBLEMA', JSON.stringify({what, problems}));
    return problems.length;
}

const displayConfig = (method, args) => new Promise((resolve, reject) => Gio.DBus.session.call(
    'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig', 'org.gnome.Mutter.DisplayConfig', method, args,
    null, Gio.DBusCallFlags.NONE, -1, null, (bus, res) => {
        try {
            resolve(bus.call_finish(res));
        } catch (e) {
            reject(e);
        }
    }));

async function setScale(wanted) {
    const [serial, [[[connector], modes]]] = (await displayConfig('GetCurrentState', null)).recursiveUnpack();
    const mode = modes.find(m => m[6]['is-current']) ?? modes[0];
    const scale = mode[5].reduce((a, b) => Math.abs(b - wanted) < Math.abs(a - wanted) ? b : a);
    await displayConfig('ApplyMonitorsConfig', new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
        [serial, 1, [[0, 0, scale, 0, true, [[connector, mode[0], {}]]]], {}]));
    await sleep(2500);
}

let pointer = null;
const movePointer = (x, y) => pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
/** Põe o ponteiro sobre um ícone da dock (a lupa abre) e tira depois. */
async function overDock(at, action) {
    const d = dock();
    if (!d)
        return action();
    const [x, y] = d._skin.get_transformed_position();
    const [w, h] = d._skin.get_transformed_size();
    movePointer(x + w * at, y + h / 2);
    await sleep(30);
    movePointer(x + w * at + 2, y + h / 2);
    await sleep(350);
    await action();
    await sleep(500);
    movePointer(global.stage.width / 2, 300);
    await sleep(600);
}

async function run() {
    await sleep(3000);
    Main.overview.hide();
    await sleep(1000);
    const tag = GLib.getenv('CO_TAG') || '?';
    if (GLib.getenv('CO_MODE') === 'cycle') {
        pointer = global.stage.context.get_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        movePointer(global.stage.width / 2, 300);
        await runCycles();
        log('DONE');
        return;
    }
    if (GLib.getenv('CO_SCALE'))
        await setScale(Number(GLib.getenv('CO_SCALE')));
    pointer = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    movePointer(global.stage.width / 2, 300);
    const settings = on(ORLA)?.getSettings();
    const apps = Shell.AppSystem.get_default().get_installed().filter(i => i.should_show()).map(i => i.get_id())
        .filter(id => Shell.AppSystem.get_default().lookup_app(id));
    global.settings.set_strv('favorite-apps', apps.slice(0, ICONS));
    log('INFO', JSON.stringify({tag, orla: ext(ORLA)?.state, aero: ext(AERO)?.state,
        genieAero: on(AERO) ? on(AERO).getSettings().get_boolean('genie-enabled') && !on(AERO).getSettings().get_boolean('buttons-only') : null,
        palco: [global.stage.width, global.stage.height]}));
    let bad = 0;
    for (const size of SIZES) {
        settings?.set_int('icon-size', size);
        await sleep(1500);
        const per = {};
        const totals = {};
        for (let round = 1; round <= ROUNDS; round++) {
            for (const id of APPS) {
                let win = null;
                const step = async (name, action, wait) => {
                    const probe = new Probe();
                    probe.step = name;
                    probe.hover = name.startsWith('lupa');
                    await action();
                    await sleep(wait);
                    const r = probe.stop();
                    if (probe.deform && round === 1)
                        log('DEFORM', JSON.stringify({tag, name, casos: [...probe.deform].slice(0, 5)}));
                    if (r.saltos)
                        log('SALTO', JSON.stringify({tag, size, round, name, jumps: probe.jumps.slice(0, 6)}));
                    (per[name] ??= []).push(r);
                    bad += settled(win && normals().includes(win) ? win : null, `${tag} ${size} ${id} ${round} ${name}`);
                };
                await step('abrir', async () => (win = await openApp(id)), 1200);
                if (!win) {
                    log('PROBLEMA', JSON.stringify({what: `não abriu ${id}`}));
                    bad++;
                    continue;
                }
                win.activate(global.get_current_time());
                await step('maximizar', () => win.maximize(), 900);
                await step('restaurar-tam', () => win.unmaximize(), 900);
                await step('minimizar', () => win.minimize(), 1100);
                await step('restaurar', () => Main.activateWindow(win), 1100);
                await step('min+rest rápido', async () => {
                    win.minimize();
                    await sleep(120);
                    Main.activateWindow(win);
                }, 1200);
                // Com a lupa aberta: o ícone que some e aparece reposiciona tudo.
                await step('lupa: minimizar', () => overDock(0.8, () => win.minimize()), 700);
                await step('lupa: restaurar', () => overDock(0.8, () => Main.activateWindow(win)), 700);
                await step('fechar', () => win.delete(global.get_current_time()), 1200);
            }
        }
        for (const [name, list] of Object.entries(per)) {
            const sum = k => +list.reduce((a, r) => a + r[k], 0).toFixed(1);
            const max = k => Math.max(...list.map(r => r[k]));
            totals[name] = {quadros: sum('quadros'), media: +(sum('media') / list.length).toFixed(2), p99: max('p99'), max: max('max'),
                acima16: sum('acima16'), atrasados: sum('atrasados'), travadas: sum('travadas'), piorTravada: max('piorTravada'),
                saltos: sum('saltos'), duplos: sum('duplos'), relayout: sum('relayout'), layoutItems: sum('layoutItems'),
                leituras: sum('samples'), leiturasNaAnim: sum('samplesInAnim'), leituraMs: sum('sampleMs'), leituraMax: max('sampleMax'),
                texturas: sum('surfaces'), pintFora: sum('paintForeign'), texturaErrada: sum('texturaErrada')};
            log('RES', JSON.stringify({tag, size, name, ...totals[name]}));
            // O contrato (docs/COEXISTENCIA.md), em números.
            const t = totals[name];
            const broken = [];
            if (t.saltos)
                broken.push(`${t.saltos} salto(s) da dock`);
            if (t.duplos)
                broken.push(`${t.duplos} layout(s) repetido(s) no mesmo quadro`);
            if (t.pintFora)
                broken.push(`vidro pintado ${t.pintFora}× fora do quadro`);
            if (t.texturaErrada)
                broken.push(`${t.texturaErrada} quadro(s) de genie com a textura maior que a janela`);
            if (t.leiturasNaAnim && name !== 'abrir')
                broken.push(`${t.leiturasNaAnim} leitura(s) da AeroLights no meio de animação`);
            if (Math.max(...list.map(r => r.p95)) > FRAME_MS)
                broken.push(`p95 de ${Math.max(...list.map(r => r.p95))} ms`);
            check(broken.length === 0, `${tag}, ícone ${size}, ${name}${broken.length ? `: ${broken.join('; ')}` : ''}`);
        }
    }
    log('FIM', JSON.stringify({tag, problemas: bad}));
    log('DONE');
}

/** Atores de cada extensão que ainda estão no palco. */
function owned() {
    let orla = 0, aero = 0;
    const walk = actor => {
        if (actor.name === 'orlaDock')
            orla++;
        if (actor.name?.startsWith('aerolights'))
            aero++;
        for (const c of actor.get_children())
            walk(c);
    };
    walk(global.stage);
    const effects = global.get_window_actors().flatMap(a => a.get_effects())
        .filter(e => /orla|aerolights/i.test(`${e.constructor.name} ${e.get_name?.()}`)).length;
    return {orla, aero, effects};
}

/** Liga e desliga as duas, em qualquer ordem, inclusive no meio do genie. */
async function runCycles() {
    const win = await openApp(APPS[0]);
    if (!win) {
        log('FAIL', 'não abriu a janela');
        return;
    }
    await sleep(1000);
    const em = Main.extensionManager;
    const rss = () => Math.round(Number(new TextDecoder().decode(
        GLib.file_get_contents('/proc/self/statm')[1]).split(' ')[1]) * 4 / 1024);
    const memory = [];
    let bad = 0;
    for (let i = 0; i < Number(GLib.getenv('CO_CYCLES') || 30); i++) {
        const order = [[ORLA, AERO], [AERO, ORLA]][i % 2];
        // Um terço no meio de um genie, um terço no meio de uma maximização.
        if (i % 3 === 0) {
            if (win.minimized)
                win.unminimize();
            else
                win.minimize();
            await sleep(120);
        } else if (i % 3 === 1) {
            if (win.is_maximized())
                win.unmaximize();
            else
                win.maximize();
            await sleep(60);
        }
        em.disableExtension(order[0]);
        if (i % 4 === 0)
            await sleep(150);
        em.disableExtension(order[1]);
        await sleep(700);
        const gone = owned();
        if (gone.orla || gone.aero || gone.effects) {
            bad++;
            log('PROBLEMA', JSON.stringify({what: `ciclo ${i}: sobrou depois de desligar as duas`, ...gone}));
        }
        const back = [order, [...order].reverse()][(i >> 1) % 2];
        em.enableExtension(back[0]);
        em.enableExtension(back[1]);
        await sleep(1300);
        if (win.minimized && i % 5 === 4)
            win.unminimize();
        await sleep(win.minimized ? 100 : 700);
        bad += settled(win, `ciclo ${i}`);
        if (em.lookup(ORLA)?.state !== 1 || em.lookup(AERO)?.state !== 1) {
            bad++;
            log('PROBLEMA', JSON.stringify({what: `ciclo ${i}: estado ${em.lookup(ORLA)?.state} ${em.lookup(AERO)?.state}`}));
        }
        if (i % 10 === 9) {
            System.gc();
            await sleep(300);
            memory.push(rss());
        }
    }
    check(bad === 0, `ligar e desligar as duas, 30 vezes, em ordens variadas (memória ${memory.join(' → ')} MB)`);
    if (win.minimized)
        win.unminimize();
    await sleep(1200);

    // Só uma de cada vez.
    for (const [off, name] of [[AERO, 'só Orla'], [ORLA, 'só AeroLights']]) {
        em.disableExtension(off);
        await sleep(1200);
        win.minimize();
        await sleep(1000);
        Main.activateWindow(win);
        await sleep(1200);
        check(settled(win, name) === 0, `${name}: minimizar e restaurar`);
        em.enableExtension(off);
        await sleep(1500);
    }

    // Bloquear e desbloquear (no meio de um genie).
    win.minimize();
    await sleep(100);
    Main.sessionMode.pushMode('unlock-dialog');
    await sleep(1000);
    Main.sessionMode.popMode('unlock-dialog');
    await sleep(1800);
    Main.activateWindow(win);
    await sleep(1500);
    check(settled(win, 'bloqueio') === 0, 'bloquear e desbloquear no meio do genie');

    // Escalas.
    for (const scale of [1, 1.25, 1.3333, 2]) {
        await setScale(scale);
        win.minimize();
        await sleep(1000);
        Main.activateWindow(win);
        await sleep(1200);
        check(settled(win, `escala ${scale}`) === 0, `escala ${scale}: minimizar e restaurar`);
    }
    await setScale(1);

    // Uma travada de 130 ms no meio da dock crescendo: anda devagar, não pula.
    const probe = new Probe();
    probe.step = 'travada';
    win.minimize();
    await sleep(25);
    const end = now() + 130;
    while (now() < end)
        ;
    await sleep(1000);
    const r = probe.stop();
    check(r.saltos === 0, `travada de 130 ms no meio da animação: a dock não pula (${JSON.stringify(probe.jumps)})`);
    Main.activateWindow(win);
    await sleep(1200);

    // O ponteiro sai da dock sem o aviso de saída chegar.
    const d = dock();
    const [x, y] = d._skin.get_transformed_position();
    const [w, h] = d._skin.get_transformed_size();
    const real = d._scheduleLeaveCheck;
    movePointer(x + w / 2, y + h / 2);
    await sleep(40);
    movePointer(x + w / 2 + 2, y + h / 2);
    await sleep(600);
    const grown = Math.max(...d.getItems().map(i => i.waveScale ?? 1));
    // Engole só o primeiro aviso (o 'leave-event'), como numa travada.
    let eaten = 0;
    d._scheduleLeaveCheck = function () {
        if (eaten++ === 0)
            return;
        real.call(this);
    };
    movePointer(global.stage.width / 2, 300);
    await sleep(60);
    movePointer(global.stage.width / 2 + 5, 302);
    await sleep(900);
    delete d._scheduleLeaveCheck;
    check(grown > 1.2 && d.getItems().every(i => Math.abs((i.waveScale ?? 1) - 1) < 0.01),
        `aviso de saída perdido: a ampliação volta a 1 (chegou a ${grown.toFixed(2)})`);

    // O genie da AeroLights nunca roda com a Orla ativa, mesmo ligado.
    const aero = on(AERO).getSettings();
    aero.set_boolean('genie-enabled', true);
    const names = new Set();
    const id = global.stage.connect('after-paint', () => {
        for (const a of global.get_window_actors())
            a.get_effects().filter(e => e instanceof Clutter.DeformEffect).forEach(e => names.add(e.get_name()));
    });
    win.minimize();
    await sleep(1000);
    Main.activateWindow(win);
    await sleep(1200);
    global.stage.disconnect(id);
    check(![...names].includes('aerolights-genie') && names.size === 1, `um só dono do genie (${[...names]})`);
    aero.reset('genie-enabled');
    win.delete(global.get_current_time());
    await sleep(800);
}

let started = false;
export default class extends Extension {
    enable() {
        if (started)
            return;
        started = true;
        const start = () => run().catch(e => log('PROBLEMA', `erro: ${e}\n${e.stack}`)).finally(() =>
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                global.context.terminate();
                return GLib.SOURCE_REMOVE;
            }));
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connect('startup-complete', start);
        else
            start();
    }

    disable() {
    }
}
