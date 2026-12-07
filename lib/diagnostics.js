// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// diagnostics.js — o que está DE FATO na tela em volta da dock (modo debug).
//
// Uma captura de tela comum pinta tudo de novo para tirar a foto: um resto de
// pintura (pixels que ficaram de um quadro antigo porque aquela área não foi
// redesenhada) nunca aparece nela. Aqui copiamos o framebuffer do monitor do
// jeito que ele está, logo depois de um quadro, e guardamos com a lista dos
// atores daquela região. Só com debug-layout ligado; nada roda sem ele.
//
//   ~/.cache/orla-dock/diagnostico/tela-N.png   (as 12 últimas)
//   ~/.cache/orla-dock/diagnostico/tela-N.json

import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

const KEEP = 12;
const EVERY_US = 2 * GLib.USEC_PER_SEC;

export class DockDiagnostics {
    constructor(dock) {
        this._dock = dock;
        this._dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'orla-dock', 'diagnostico']);
        GLib.mkdir_with_parents(this._dir, 0o700);
        this._n = 0;
        this._last = 0;
        this._busy = false;
        this._id = global.stage.connect('after-paint', () => this._afterPaint());
    }

    destroy() {
        global.stage.disconnect(this._id);
        this._id = 0;
    }

    _afterPaint() {
        const now = GLib.get_monotonic_time();
        const d = this._dock;
        // Só parada: é aí que o resto de pintura incomoda.
        if (this._busy || now - this._last < EVERY_US || d.animating || !d.root.mapped)
            return;
        this._last = now;
        const layoutOf = v => {
            const r = new Mtk.Rectangle();
            v.get_layout(r);
            return r;
        };
        const view = global.stage.peek_stage_views().find(v => {
            const r = layoutOf(v);
            const [x, y] = d.root.get_transformed_position();
            return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
        }) ?? global.stage.peek_stage_views()[0];
        if (!view)
            return;
        const fb = view.get_framebuffer();
        const layout = layoutOf(view);
        const scale = view.get_scale();
        const [rx, ry] = d.root.get_transformed_position();
        const [rw, rh] = d.root.get_transformed_size();
        // A faixa da dock e um pouco acima (os ícones ampliados), dentro do monitor.
        const above = d.geometry ? d.geometry.iconSize * 2 : 120;
        const x = Math.max(0, Math.round((rx - layout.x) * scale));
        const y = Math.max(0, Math.round((ry - above - layout.y) * scale));
        const w = Math.min(fb.get_width() - x, Math.round(rw * scale));
        const h = Math.min(fb.get_height() - y, Math.round((rh + above) * scale));
        if (w < 1 || h < 1)
            return;
        this._busy = true;
        try {
            const cogl = global.stage.context.get_backend().get_cogl_context();
            const texture = Cogl.Texture2D.new_with_size(cogl, w, h);
            const copy = Cogl.Offscreen.new_with_texture(texture);
            copy.allocate();
            fb.blit(copy, x, y, 0, 0, w, h);
            this._save(texture, w, h, {x: rx, y: ry - above, width: rw, height: rh + above});
        } catch (e) {
            console.warn(`Orla Dock: diagnóstico: ${e.message}`);
            this._busy = false;
        }
    }

    _save(texture, w, h, area) {
        const n = this._n++ % KEEP;
        const base = GLib.build_filenamev([this._dir, `tela-${n}`]);
        const stream = Gio.File.new_for_path(`${base}.png`).replace(null, false, Gio.FileCreateFlags.NONE, null);
        Shell.Screenshot.composite_to_stream(texture, 0, 0, w, h, 1, null, 0, 0, 1, stream, (_o, res) => {
            try {
                Shell.Screenshot.composite_to_stream_finish(res);
            } catch (e) {
                console.warn(`Orla Dock: diagnóstico: ${e.message}`);
            }
            stream.close(null);
            this._busy = false;
        });
        const json = JSON.stringify({quando: GLib.DateTime.new_now_local().format('%F %T'), area,
            atores: actorsIn(area)}, null, 1);
        Gio.File.new_for_path(`${base}.json`).replace_contents_async(new GLib.Bytes(new TextEncoder().encode(json)),
            null, false, Gio.FileCreateFlags.NONE, null, () => {});
    }
}

/** Todo ator visível na área: nome, classe, lugar, tamanho e opacidade. */
function actorsIn(area) {
    const out = [];
    const walk = (actor, depth) => {
        if (!actor.visible)
            return;
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        if (x < area.x + area.width && x + w > area.x && y < area.y + area.height && y + h > area.y &&
            actor.get_paint_opacity() > 0) {
            out.push({d: depth, nome: actor.name || actor.style_class || actor.constructor.name,
                x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), op: actor.get_paint_opacity()});
        }
        for (const child of actor.get_children())
            walk(child, depth + 1);
    };
    walk(global.stage, 0);
    return out;
}
