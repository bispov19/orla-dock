// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// thumbnails.js — as miniaturas dos arquivos das pilhas (leque, grade,
// lista e o ícone da pilha na dock), nítidas, com cantos arredondados e uma
// sombra leve.
//
// De onde vêm:
//   1. a miniatura do sistema (~/.cache/thumbnails, a mesma do Arquivos), que
//      o Gio informa na leitura da pasta (thumbnail::path, até 512 px);
//   2. se o arquivo ainda não tem (nunca foi aberto no Arquivos), ela é
//      GERADA pelo GNOME (GnomeDesktop: o gerador roda em outro processo) e
//      guardada lá, para todos os apps.
//
// Depois, cada uma é "assada" UMA vez num PNG de 192 px (4× o leque, 2× em
// telas HiDPI): a imagem decodificada e reduzida numa thread (GdkPixbuf,
// assíncrono), cantos arredondados, contorno fino e sombra desenhados com o
// Cairo, e uma margem transparente em volta. A margem é o que deixa as bordas
// lisas mesmo giradas (o ícone da pilha na dock): a borda da imagem fica
// DENTRO da textura, onde o filtro suaviza, e não na borda do retângulo, onde
// ficava serrilhada.
//
// O resultado fica em ~/.cache/orla-dock/thumbnails e na memória, com uma
// chave que inclui a data de modificação do arquivo: mudou o arquivo, muda a
// chave e a miniatura é refeita. Tudo roda uma coisa de cada vez, em baixa
// prioridade, nunca no clique: o St carrega o PNG pronto numa thread, já no
// tamanho de exibição.

import Cairo from 'cairo';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const BAKE = 192;            // lado do PNG assado (px)
const PAD = 12;              // margem transparente (sombra e bordas lisas)
const VERSION = 1;           // mude para refazer todas (mudou o desenho)
const KEEP_ON_DISK = 600;    // quantas ficam no disco depois da limpeza
const PRUNE_ABOVE = 900;

let GnomeDesktop = null;     // carregado na primeira vez que precisar

export class Thumbnails {
    constructor() {
        this._dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'orla-dock', 'thumbnails']);
        this._ready = new Map();      // chave → caminho do PNG assado
        this._failed = new Set();     // chaves sem miniatura possível
        this._waiting = new Map();    // chave → [callbacks]
        this._queue = [];
        this._busy = false;
        this._idleId = 0;
        this._factory = null;
        this._cancellable = new Gio.Cancellable();
        this._dirMade = false;
        this._pruneId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 30, () => {
            this._pruneId = 0;
            this._prune();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Vale a pena tentar uma miniatura para este arquivo? */
    static wants(entry) {
        const type = entry.contentType ?? '';
        return Boolean(entry.thumbnail) || type.startsWith('image/') || type.startsWith('video/') ||
            type === 'application/pdf' || type.includes('opendocument') || type.includes('officedocument');
    }

    _key(entry) {
        return GLib.compute_checksum_for_string(GLib.ChecksumType.MD5,
            `${entry.file.get_uri()}|${entry.mtime ?? entry.time}|${BAKE}|${VERSION}`, -1);
    }

    /** O PNG pronto (nítido, arredondado), ou null se ainda não há. */
    lookup(entry) {
        return this._ready.get(this._key(entry)) ?? null;
    }

    /**
     * Prepara a miniatura de `entry` em segundo plano; `callback(path)` é
     * chamado quando ela fica pronta (não é chamado se não houver).
     * `generate`: pode gerar a miniatura do sistema se ela não existir.
     */
    request(entry, callback, {generate = false} = {}) {
        if (!Thumbnails.wants(entry))
            return;
        const key = this._key(entry);
        if (this._ready.has(key)) {
            callback(this._ready.get(key));
            return;
        }
        if (this._failed.has(key))
            return;
        const waiting = this._waiting.get(key);
        if (waiting) {
            waiting.push(callback);
            return;
        }
        this._waiting.set(key, [callback]);
        this._queue.push({entry, key, generate});
        this._pump();
    }

    _pump() {
        if (this._busy || this._idleId || !this._queue.length || this._cancellable.is_cancelled())
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._idleId = 0;
            const job = this._queue.shift();
            if (!job)
                return GLib.SOURCE_REMOVE;
            this._busy = true;
            this._process(job).catch(e => {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.debug(`Orla Dock: miniatura de ${job.entry.name}: ${e.message}`);
                return null;
            }).then(path => {
                this._busy = false;
                if (this._cancellable.is_cancelled())
                    return;
                const callbacks = this._waiting.get(job.key) ?? [];
                this._waiting.delete(job.key);
                if (path) {
                    this._ready.set(job.key, path);
                    callbacks.forEach(cb => cb(path));
                } else {
                    this._failed.add(job.key);
                }
                this._pump();
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    async _process({entry, key, generate}) {
        const out = GLib.build_filenamev([this._dir, `${key}.png`]);
        const outFile = Gio.File.new_for_path(out);
        if (await this._exists(outFile))
            return out;
        let source = entry.thumbnail;
        if (!source && generate)
            source = await this._generate(entry);
        if (!source)
            return null;
        const pixbuf = await this._decode(source);
        if (!pixbuf)
            return null;
        this._ensureDir();
        this._bake(pixbuf, out);
        return out;
    }

    _exists(file) {
        return new Promise(resolve => {
            file.query_info_async('standard::size', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW,
                this._cancellable, (f, res) => {
                    try {
                        resolve(f.query_info_finish(res).get_size() > 0);
                    } catch {
                        resolve(false);
                    }
                });
        });
    }

    async _ensureFactory() {
        if (this._factory)
            return this._factory;
        if (!GnomeDesktop) {
            try {
                ({default: GnomeDesktop} = await import('gi://GnomeDesktop?version=4.0'));
            } catch {
                return null;
            }
        }
        this._factory ??= GnomeDesktop.DesktopThumbnailFactory.new(GnomeDesktop.DesktopThumbnailSize.LARGE);
        return this._factory;
    }

    /** Gera e guarda a miniatura do sistema (o gerador roda em outro processo). */
    async _generate(entry) {
        const factory = await this._ensureFactory();
        const uri = entry.file.get_uri();
        const mtime = entry.mtime ?? entry.time;
        const type = entry.contentType;
        if (!factory || !type || !factory.can_thumbnail(uri, type, mtime) ||
            factory.has_valid_failed_thumbnail(uri, mtime))
            return null;
        const existing = factory.lookup(uri, mtime);
        if (existing)
            return existing;
        try {
            const pixbuf = await new Promise((resolve, reject) => {
                factory.generate_thumbnail_async(uri, type, this._cancellable, (f, res) => {
                    try {
                        resolve(f.generate_thumbnail_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            await new Promise((resolve, reject) => {
                factory.save_thumbnail_async(pixbuf, uri, mtime, this._cancellable, (f, res) => {
                    try {
                        resolve(f.save_thumbnail_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            // Não dá (arquivo corrompido…): anota, como o Arquivos faz, para
            // ninguém tentar de novo.
            factory.create_failed_thumbnail_async(uri, mtime, this._cancellable, (f, res) => {
                try {
                    f.create_failed_thumbnail_finish(res);
                } catch {}
            });
            return null;
        }
        return factory.lookup(uri, mtime);
    }

    /** Lê e reduz a imagem numa thread (não trava a interface). */
    _decode(path) {
        const inner = BAKE - 2 * PAD;
        return new Promise((resolve, reject) => {
            Gio.File.new_for_path(path).read_async(GLib.PRIORITY_LOW, this._cancellable, (f, res) => {
                let stream;
                try {
                    stream = f.read_finish(res);
                } catch (e) {
                    reject(e);
                    return;
                }
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, inner, inner, true,
                    this._cancellable, (_s, r) => {
                        try {
                            resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(r));
                        } catch (e) {
                            reject(e);
                        } finally {
                            stream.close_async(GLib.PRIORITY_LOW, null, null);
                        }
                    });
            });
        });
    }

    _ensureDir() {
        if (!this._dirMade) {
            GLib.mkdir_with_parents(this._dir, 0o700);
            this._dirMade = true;
        }
    }

    /**
     * Cantos arredondados, contorno fino e sombra, numa imagem já reduzida
     * (~1 ms: 192 px). O PNG é escrito num nome temporário e renomeado:
     * ninguém lê um arquivo pela metade.
     */
    _bake(pixbuf, out) {
        const tmp = `${out}.${GLib.random_int()}.tmp`;
        // O Cairo do GJS não recebe pixels direto: passa por um PNG pequeno.
        pixbuf.savev(tmp, 'png', [], []);
        const image = Cairo.ImageSurface.createFromPNG(tmp);
        const w = image.getWidth(), h = image.getHeight();
        const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, BAKE, BAKE);
        const cr = new Cairo.Context(surface);
        const x = Math.round((BAKE - w) / 2), y = Math.round((BAKE - h) / 2);
        const radius = Math.max(4, Math.round(Math.min(w, h) * 0.07));
        const rounded = (rx, ry, rw, rh, r) => {
            cr.newSubPath();
            cr.arc(rx + rw - r, ry + r, r, -Math.PI / 2, 0);
            cr.arc(rx + rw - r, ry + rh - r, r, 0, Math.PI / 2);
            cr.arc(rx + r, ry + rh - r, r, Math.PI / 2, Math.PI);
            cr.arc(rx + r, ry + r, r, Math.PI, 3 * Math.PI / 2);
            cr.closePath();
        };
        // Sombra leve: camadas cada vez maiores e mais fracas, um pouco abaixo.
        for (let k = 7; k >= 1; k--) {
            rounded(x - k, y - k + 3, w + 2 * k, h + 2 * k, radius + k);
            cr.setSourceRGBA(0, 0, 0, 0.018);
            cr.fill();
        }
        cr.save();
        rounded(x, y, w, h, radius);
        cr.clip();
        cr.setSourceSurface(image, x, y);
        cr.paint();
        cr.restore();
        // Contorno fino: imagens claras não somem no vidro claro.
        rounded(x + 0.5, y + 0.5, w - 1, h - 1, radius - 0.5);
        cr.setLineWidth(1);
        cr.setSourceRGBA(0, 0, 0, 0.16);
        cr.stroke();
        cr.$dispose();
        surface.writeToPNG(tmp);
        surface.finish();
        image.finish();
        Gio.File.new_for_path(tmp).move(Gio.File.new_for_path(out), Gio.FileCopyFlags.OVERWRITE, null, null);
    }

    /** O disco não cresce para sempre: fica com as usadas mais recentemente. */
    _prune() {
        const dir = Gio.File.new_for_path(this._dir);
        dir.enumerate_children_async('standard::name,time::modified', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW, this._cancellable, (d, res) => {
                let enumerator;
                try {
                    enumerator = d.enumerate_children_finish(res);
                } catch {
                    return;
                }
                const all = [];
                const next = () => enumerator.next_files_async(100, GLib.PRIORITY_LOW, this._cancellable, (en, r) => {
                    let infos = [];
                    try {
                        infos = en.next_files_finish(r);
                    } catch {}
                    for (const info of infos)
                        all.push([info.get_name(), info.get_attribute_uint64('time::modified')]);
                    if (infos.length) {
                        next();
                        return;
                    }
                    en.close_async(GLib.PRIORITY_LOW, null, null);
                    if (all.length <= PRUNE_ABOVE)
                        return;
                    const inUse = new Set([...this._ready.values()].map(p => GLib.path_get_basename(p)));
                    all.sort((a, b) => a[1] - b[1]);
                    for (const [name] of all.slice(0, all.length - KEEP_ON_DISK)) {
                        if (!inUse.has(name))
                            d.get_child(name).delete_async(GLib.PRIORITY_LOW, null, null);
                    }
                });
                next();
            });
    }

    destroy() {
        this._cancellable.cancel();
        if (this._idleId)
            GLib.source_remove(this._idleId);
        if (this._pruneId)
            GLib.source_remove(this._pruneId);
        this._idleId = this._pruneId = 0;
        this._queue = [];
        this._waiting.clear();
        this._ready.clear();
        this._failed.clear();
    }
}
