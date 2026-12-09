// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// stacks.js — "Stacks" do macOS: uma pasta na dock que, ao clicar, abre
// os arquivos em GRADE, LEQUE ou LISTA.
//
// Arquivos e pastas são acessados com o Gio (a biblioteca de E/S do GLib):
//   - Gio.File representa um caminho/URI (file:///…, trash:///…);
//   - enumerate_children_async lista o conteúdo SEM travar a interface
//     (operações de disco nunca devem rodar de forma síncrona no Shell);
//   - monitor_directory avisa quando algo muda na pasta.
//
// Os arquivos podem ser arrastados para um ícone de app (abre com ele),
// para a lixeira (vai para a lixeira) ou para a janela de um app (o
// arquivo é copiado e a janela vem para a frente: é só colar com Ctrl+V).
// Soltos num lugar vazio, voltam voando para o ícone da pilha.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {SimpleMenu} from './appMenu.js';
import {Thumbnails} from './thumbnails.js';
import {DockItem} from './dockItem.js';
import {copyFiles, isFileManager} from './fileClipboard.js';
import {
    CLOSE_MODE, CLOSE_MS, OPEN_MODE, OPEN_MS, easeOutQuad, fadeOut, slowDown,
} from './popupMotion.js';
import {Position, Timeout, animationsEnabled, later} from './utils.js';

const ATTRIBUTES = [
    'standard::name', 'standard::display-name', 'standard::icon', 'standard::content-type',
    'standard::is-hidden', 'standard::type', 'time::modified', 'time::created',
    'thumbnail::path', 'thumbnail::is-valid',
].join(',');

const MAX_ENTRIES = 200;     // quantos ficam guardados para mostrar
const MAX_SCAN = 5000;       // quantos lemos para achar os mais recentes
const FAN_MAX = 12;
const FAN_STEP = 58;          // distância entre os itens do leque
// Leque: o primeiro item leva FAN_MS para abrir e cada um acima leva
// FAN_STAGGER_MS a mais (vai mais longe). A saída usa os mesmos, invertidos.
const FAN_MS = 220;
const FAN_STAGGER_MS = 18;
// Grade e lista: crescem de 92% até o tamanho cheio (e encolhem ao fechar).
const PANEL_MS = 180;
const PANEL_SCALE = 0.92;
// Miniaturas geradas (as que o sistema ainda não tem): só dos primeiros
// arquivos, os que aparecem no leque e no começo da grade.
const GENERATE_LIMIT = 40;
// Abrir e fechar (leque, grade, lista e o ícone virando o quadrado com a
// seta): as durações e curvas de lib/popupMotion.js.
const DROP_MS = 220;         // arquivo solto: "entra" na janela ou volta para a pilha
const TOAST_MS = 1800;       // quanto tempo o aviso "cole com Ctrl+V" fica na tela
const View = Object.freeze({AUTO: 0, GRID: 1, FAN: 2, LIST: 3});
const Sort = Object.freeze({DATE: 0, NAME: 1});

/**
 * Os "Locais" que podem aparecer na dock: cada um tem a
 * chave do GSettings que o liga, o ícone e a pasta especial do sistema
 * (GLib.UserDirectory respeita o idioma: ~/Downloads, ~/Documentos…).
 */
export const PLACES = [
    {key: 'show-home', icon: 'user-home', dir: null, fallback: ''},
    {key: 'show-downloads', icon: 'folder-download', dir: GLib.UserDirectory.DIRECTORY_DOWNLOAD, fallback: 'Downloads'},
    {key: 'show-documents', icon: 'folder-documents', dir: GLib.UserDirectory.DIRECTORY_DOCUMENTS, fallback: 'Documents'},
    {key: 'show-pictures', icon: 'folder-pictures', dir: GLib.UserDirectory.DIRECTORY_PICTURES, fallback: 'Pictures'},
    {key: 'show-videos', icon: 'folder-videos', dir: GLib.UserDirectory.DIRECTORY_VIDEOS, fallback: 'Videos'},
    {key: 'show-music', icon: 'folder-music', dir: GLib.UserDirectory.DIRECTORY_MUSIC, fallback: 'Music'},
];

/** URI de um local (a pasta pessoal quando `dir` é null). */
export function placeUri(place) {
    const home = GLib.get_home_dir();
    const path = place.dir === null
        ? home
        : GLib.get_user_special_dir(place.dir) ?? GLib.build_filenamev([home, place.fallback]);
    return Gio.File.new_for_path(path).get_uri();
}

export function placeForUri(uri) {
    return PLACES.find(place => placeUri(place) === uri) ?? null;
}

function openUri(uri) {
    const context = global.create_app_launch_context(0, -1);
    Gio.AppInfo.launch_default_for_uri_async(uri, context, null, (_o, res) => {
        try {
            Gio.AppInfo.launch_default_for_uri_finish(res);
        } catch (e) {
            Main.notifyError(_('Could not open'), e.message);
        }
    });
}

/**
 * Ícone de um arquivo: a miniatura pronta (lib/thumbnails.js: nítida,
 * arredondada) ou o ícone do tipo enquanto ela não fica pronta.
 */
function entryIcon(entry, size, thumbnails) {
    const baked = thumbnails?.lookup(entry);
    const gicon = baked ? Gio.FileIcon.new(Gio.File.new_for_path(baked)) : entry.icon;
    return new St.Icon({gicon, icon_size: size, style_class: 'orla-stack-file-icon'});
}

export const StackItem = GObject.registerClass(
class OrlaStackItem extends DockItem {
    _init(dock, uri) {
        super._init(dock);
        this.uri = uri;
        this.folder = Gio.File.new_for_uri(uri);
        this.key = `stack:${uri}`;
        // Um dos "Locais" (Downloads, Documentos…) ou uma pasta qualquer.
        this._place = placeForUri(uri);
        this._name = this.folder.get_basename();
        this._entries = [];
        // Sobe sempre que a lista de arquivos muda (o popup monta de novo).
        this.entriesVersion = 0;
        // O popup é criado uma vez e reaproveitado (StackPopup).
        this._popup = null;
        this._prepare = new Timeout();
        // Ícones à espera da miniatura (entrada → ícones): trocam quando ela
        // fica pronta, sem montar nada de novo.
        this._thumbWaiters = new Map();
        this._destroyed = false;
        // Animações e avisos de arquivos soltos (somem no disable()).
        this._dropEffects = new Set();
        // O "quadrado com a seta para baixo" que o macOS mostra no lugar do
        // ícone enquanto a pilha está aberta (criado na primeira abertura).
        this._openTile = null;
        this._cancellable = new Gio.Cancellable();
        this._reload = new Timeout();

        this._queryName();
        try {
            this._monitor = this.folder.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitor.connect('changed', () => this._reload.start(400, () => this._load()));
        } catch {
            this._monitor = null;
        }

        this.connect('clicked', () => this.togglePopup());
        this.connect('button-press-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_SECONDARY)
                return Clutter.EVENT_PROPAGATE;
            this.closePopup();
            this.dock.openMenu(this, this._createMenu());
            return Clutter.EVENT_STOP;
        });
        dock.settings.connectObject(
            'changed::stack-sort', () => this._load(),
            // Estilo do ícone do Downloads: troca na hora.
            'changed::downloads-icon-style', () => this.refreshIcon(),
            this);
        this._load();
    }

    /** É o Downloads com o estilo "pasta com seta de download"? */
    get _downloadsArrow() {
        return this._place?.key === 'show-downloads' &&
            this.dock.settings.get_string('downloads-icon-style') === 'arrow';
    }

    get labelText() {
        return this._name;
    }

    get popupOpen() {
        return this._popup?.isOpen ?? false;
    }

    _ensurePopup() {
        if (!this._popup) {
            this._popup = new StackPopup(this);
            this._popup.connect('closed', () => {
                // Volta ao ícone no mesmo ritmo em que o leque/painel se recolhe.
                this._setOpenLook(false, this._popup.exitDuration);
                this.dock.onPopupClosed();
            });
        }
        return this._popup;
    }

    /**
     * Monta o conteúdo do popup com calma, antes de ser preciso (a pasta
     * mudou, ou o popup acabou de fechar): a próxima abertura só mostra.
     */
    schedulePrepare() {
        this._prepare.start(PREPARE_DELAY_MS, () => {
            if (!this.popupOpen)
                this._ensurePopup().prepare();
        });
    }

    get entries() {
        return this._entries;
    }


    _queryName() {
        this.folder.query_info_async('standard::display-name', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, this._cancellable, (file, res) => {
                try {
                    // A pasta pessoal se chama como o usuário; mostramos "Pasta pessoal".
                    this._name = this._place?.dir === null
                        ? _('Home')
                        : file.query_info_finish(res).get_display_name();
                } catch {}
            });
    }

    /** Lista a pasta de forma assíncrona e ordena. */
    _load() {
        this.folder.enumerate_children_async(ATTRIBUTES, Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, this._cancellable, (folder, res) => {
                let enumerator;
                try {
                    enumerator = folder.enumerate_children_finish(res);
                } catch {
                    this._setEntries([]);
                    return;
                }
                const entries = [];
                const next = () => {
                    enumerator.next_files_async(50, GLib.PRIORITY_DEFAULT, this._cancellable, (en, r) => {
                        let infos;
                        try {
                            infos = en.next_files_finish(r);
                        } catch {
                            infos = [];
                        }
                        for (const info of infos) {
                            if (info.get_is_hidden())
                                continue;
                            const created = info.get_attribute_uint64('time::created');
                            const modified = info.get_attribute_uint64('time::modified');
                            // Uma miniatura velha (o arquivo mudou) não vale.
                            const valid = !info.has_attribute('thumbnail::is-valid') ||
                                info.get_attribute_boolean('thumbnail::is-valid');
                            entries.push({
                                file: folder.get_child(info.get_name()),
                                name: info.get_display_name(),
                                icon: info.get_icon(),
                                contentType: info.get_content_type(),
                                thumbnail: valid ? info.get_attribute_byte_string('thumbnail::path') : null,
                                mtime: modified,
                                time: Math.max(created, modified),
                            });
                        }
                        if (infos.length > 0 && entries.length < MAX_SCAN) {
                            next();
                        } else {
                            en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            this._setEntries(entries);
                        }
                    });
                };
                next();
            });
    }

    _setEntries(entries) {
        if (this._cancellable.is_cancelled())
            return;
        if (this.dock.settings.get_enum('stack-sort') === Sort.NAME)
            entries.sort((a, b) => a.name.localeCompare(b.name));
        else
            entries.sort((a, b) => b.time - a.time);
        // Lemos a pasta inteira (até MAX_SCAN) para os "mais recentes" serem
        // de verdade, mesmo em pastas grandes.
        this._entries = entries.slice(0, MAX_ENTRIES);
        this.entriesVersion++;
        this._thumbWaiters.clear();
        this._requestThumbnails();
        this.refreshIcon();
        this.schedulePrepare();
    }

    /** As miniaturas, em segundo plano, na ordem em que aparecem. */
    _requestThumbnails() {
        const thumbnails = this.dock.manager.thumbnails;
        this._entries.forEach((entry, i) => {
            thumbnails?.request(entry, path => this._onThumbnail(entry, path),
                {generate: i < GENERATE_LIMIT});
        });
    }

    /** Uma miniatura ficou pronta: os ícones que a esperavam trocam. */
    _onThumbnail(entry, path) {
        if (this._destroyed)
            return;
        const icons = this._thumbWaiters.get(entry);
        this._thumbWaiters.delete(entry);
        const gicon = Gio.FileIcon.new(Gio.File.new_for_path(path));
        // O St só troca quando a nova textura carregou: sem piscar.
        for (const icon of icons ?? [])
            icon.gicon = gicon;
    }

    /** O ícone de um arquivo; troca sozinho quando a miniatura ficar pronta. */
    iconFor(entry, size) {
        const thumbnails = this.dock.manager.thumbnails;
        const icon = entryIcon(entry, size, thumbnails);
        if (!thumbnails?.lookup(entry) && Thumbnails.wants(entry)) {
            let icons = this._thumbWaiters.get(entry);
            if (!icons)
                this._thumbWaiters.set(entry, icons = new Set());
            icons.add(icon);
            icon.connect('destroy', () => icons.delete(icon));
        }
        return icon;
    }

    /** O ícone na dock: uma "pilha" com os 3 arquivos mais recentes. */
    createIcon(size) {
        // Downloads, estilo novo: a nossa pasta com seta (SVG da extensão,
        // vetorial: nítido em qualquer tamanho, inclusive ampliado).
        if (this._downloadsArrow) {
            const file = Gio.File.new_for_path(
                GLib.build_filenamev([this.dock.manager.extensionPath, 'icons', 'downloads-folder.svg']));
            return new St.Icon({gicon: new Gio.FileIcon({file}), icon_size: size});
        }
        // Estilo "pasta com arquivos": os três mais recentes empilhados.
        const top = this._entries.slice(0, 3);
        if (top.length === 0) {
            return new St.Icon({
                icon_name: this._place?.icon ?? 'folder',
                icon_size: size,
            });
        }
        const stack = new Clutter.Actor({width: size, height: size});
        const iconSize = Math.round(size * 0.78);
        const angles = [-8, 6, 0];
        top.reverse().forEach((entry, i) => {
            const icon = this.iconFor(entry, iconSize);
            icon.set_position(Math.round((size - iconSize) / 2), Math.round((size - iconSize) / 2 + (2 - i) * -2));
            icon.set_pivot_point(0.5, 0.9);
            icon.rotation_angle_z = angles[i + (3 - top.length)] ?? 0;
            stack.add_child(icon);
        });
        return stack;
    }

    /** Recria o ícone; com a pilha aberta, ele continua escondido. */
    refreshIcon() {
        super.refreshIcon();
        if (this.popupOpen && this._icon) {
            this._icon.opacity = 0;
            if (this._openTile)
                this._iconBin.set_child_above_sibling(this._openTile, null);
        }
    }

    onBinSizeChanged(binSize) {
        if (this._openTile)
            this._layoutOpenTile(binSize);
    }

    /**
     * O quadrado translúcido com a seta, como no macOS. Fica DENTRO do
     * _iconBin, por cima do ícone: assim acompanha a ampliação, o quique e
     * o reflexo sem nenhum código a mais.
     */
    _ensureOpenTile() {
        if (this._openTile)
            return this._openTile;
        const tile = this._openTile = new St.Bin({
            style_class: 'orla-stack-open-tile',
            opacity: 0,
            child: new St.Icon({icon_name: 'pan-down-symbolic', style_class: 'orla-stack-open-chevron'}),
        });
        // A cada quadro da transição o vidro dinâmico precisa redesenhar.
        tile.connect('notify::opacity', () => this.dock.queueGlassRedraw());
        this._iconBin.add_child(tile);
        this._layoutOpenTile(this._binSize ?? 48);
        return tile;
    }

    _layoutOpenTile(binSize) {
        const tile = this._openTile;
        const side = Math.round(binSize * 0.86);
        const offset = Math.round((binSize - side) / 2);
        tile.set_size(side, side);
        tile.set_position(offset, offset);
        tile.set_pivot_point(0.5, 0.5);
        tile.style = `border-radius: ${Math.round(side * 0.24)}px;`;
        tile.child.icon_size = Math.round(side * 0.56);
    }

    /**
     * Troca, com uma transição suave, o ícone pelo quadrado com a seta
     * (`open`) ou volta ao ícone normal. `duration` acompanha o leque/painel
     * para os dois chegarem juntos.
     */
    _setOpenLook(open, closeMs = CLOSE_MS) {
        const tile = this._ensureOpenTile();
        tile.remove_style_class_name(this.dock.look.dark ? 'orla-light' : 'orla-dark');
        tile.add_style_class_name(this.dock.look.dark ? 'orla-dark' : 'orla-light');
        this._iconBin.set_child_above_sibling(tile, null);
        const icon = this._icon;
        icon?.set_pivot_point(0.5, 0.5);
        const shown = {opacity: 255, scale_x: 1, scale_y: 1};
        const hidden = {opacity: 0, scale_x: 0.82, scale_y: 0.82};
        const [iconTo, tileTo] = open ? [hidden, shown] : [shown, hidden];
        for (const actor of [icon, tile].filter(Boolean))
            actor.remove_all_transitions();
        if (!animationsEnabled()) {
            icon?.set(iconTo);
            tile.set(tileTo);
            return;
        }
        // Abrindo: desacelera no fim (EASE_OUT); fechando: o espelho (EASE_IN
        // no que sai, EASE_OUT no que volta) — sem "pulo" se trocar no meio.
        const duration = open ? OPEN_MS : closeMs;
        icon?.ease({...iconTo, duration, mode: open ? CLOSE_MODE : OPEN_MODE});
        tile.ease({...tileTo, duration, mode: open ? OPEN_MODE : CLOSE_MODE});
    }

    _createMenu() {
        const settings = this.dock.settings;
        const view = settings.get_enum('stack-view');
        const sort = settings.get_enum('stack-sort');
        // Escolhas exclusivas (uma entre várias): ornamento de rádio.
        const check = cond => cond ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT;
        const setView = v => () => settings.set_enum('stack-view', v);
        return new SimpleMenu(this, [
            {label: _('Open in Files'), callback: () => openUri(this.uri)},
            null,
            {label: _('Automatic'), callback: setView(View.AUTO), ornament: check(view === View.AUTO)},
            {label: _('Grid'), callback: setView(View.GRID), ornament: check(view === View.GRID)},
            {label: _('Fan'), callback: setView(View.FAN), ornament: check(view === View.FAN)},
            {label: _('List'), callback: setView(View.LIST), ornament: check(view === View.LIST)},
            null,
            {label: _('Sort by Date'), callback: () => settings.set_enum('stack-sort', Sort.DATE), ornament: check(sort === Sort.DATE)},
            {label: _('Sort by Name'), callback: () => settings.set_enum('stack-sort', Sort.NAME), ornament: check(sort === Sort.NAME)},
            null,
            {label: _('Remove from Dock'), callback: () => this._removeFromDock()},
        ]);
    }

    _removeFromDock() {
        const settings = this.dock.settings;
        if (this._place) {
            settings.set_boolean(this._place.key, false);
        } else {
            settings.set_strv('stack-folders',
                settings.get_strv('stack-folders').filter(u => u !== this.uri));
        }
    }

    // ---------- Popup ----------

    togglePopup() {
        if (this.popupOpen)
            this.closePopup();
        else
            this.openPopup();
    }

    openPopup() {
        this.dock.hidePreviews();
        this.dock.resetZoom();
        this._prepare.cancel();
        this._ensurePopup().open();
        this._setOpenLook(true);
        this.dock.onPopupClosed();  // reavalia o auto-ocultar (agora "ocupada")
    }

    closePopup() {
        this._popup?.close();
    }

    // ---------- Arquivo do leque solto fora da dock ----------

    _trackEffect(actor) {
        this._dropEffects.add(actor);
        actor.connect('destroy', () => this._dropEffects.delete(actor));
        Main.uiGroup.add_child(actor);
    }

    /**
     * Uma cópia do ícone arrastado, no mesmo lugar. O dnd.js anima o ator
     * dele de volta para o leque se ninguém aceitar o arquivo; destruindo o
     * ator, essa animação não acontece e quem anima somos nós, com a cópia.
     */
    _ghostOf(dropActor) {
        const [x, y] = dropActor.get_transformed_position();
        const [width, height] = dropActor.get_transformed_size();
        const ghost = new St.Icon({
            gicon: dropActor.gicon,
            icon_size: dropActor.icon_size,
            style_class: dropActor.style_class,
            x, y, width, height,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._trackEffect(ghost);
        dropActor.destroy();
        return ghost;
    }

    /** Solto sobre uma janela: copia o arquivo e traz a janela para a frente. */
    dropFileOnWindow(file, win, dropActor) {
        copyFiles([file], {fileManager: isFileManager(win)});
        Main.activateWindow(win);
        const ghost = this._ghostOf(dropActor);
        const [x, y] = [ghost.x + ghost.width / 2, ghost.y];
        ghost.ease({
            scale_x: 0.4, scale_y: 0.4, opacity: 0,
            duration: animationsEnabled() ? DROP_MS : 0,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => ghost.destroy(),
        });
        this._showToast(x, y, _('File copied — paste it with Ctrl+V'));
    }

    /**
     * Solto num lugar vazio: o arquivo volta voando para o ícone da pilha,
     * como no macOS. Devolve false se não der (aí o dnd.js faz o normal).
     */
    flyFileBack(dropActor) {
        const rect = this.dock.getItemIconRect(this);
        if (!rect || !animationsEnabled())
            return false;
        const ghost = this._ghostOf(dropActor);
        const scale = rect.width / Math.max(1, ghost.width);
        // Pivô no centro: o centro da cópia vai até o centro do ícone.
        ghost.ease({
            x: rect.x + rect.width / 2 - ghost.width / 2,
            y: rect.y + rect.height / 2 - ghost.height / 2,
            scale_x: scale, scale_y: scale,
            duration: DROP_MS + 60,
            mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            onStopped: () => ghost.destroy(),
        });
        // Some só no finzinho, quando já está chegando no ícone.
        ghost.ease_property('opacity', 0, {
            delay: DROP_MS - 40,
            duration: 100,
            mode: Clutter.AnimationMode.LINEAR,
        });
        return true;
    }

    /** Aviso pequeno perto de onde o arquivo foi solto. */
    _showToast(x, y, text) {
        const toast = new St.BoxLayout({
            style_class: `orla-tooltip orla-drop-toast${this.dock.look.dark ? '' : ' orla-light'}`,
            opacity: 0,
        });
        toast.add_child(new St.Icon({icon_name: 'edit-paste-symbolic', style_class: 'orla-drop-toast-icon'}));
        toast.add_child(new St.Label({text, y_align: Clutter.ActorAlign.CENTER}));
        this._trackEffect(toast);
        // Acima do ponto, sem sair do monitor.
        const [, , width, height] = toast.get_preferred_size();
        const point = new Mtk.Rectangle({x: Math.round(x), y: Math.round(y), width: 1, height: 1});
        const monitor = Main.layoutManager.monitors[global.display.get_monitor_index_for_rect(point)] ??
            Main.layoutManager.primaryMonitor;
        const left = Math.min(Math.max(x - width / 2, monitor.x + 8), monitor.x + monitor.width - width - 8);
        const top = Math.max(y - height - 12, monitor.y + 8);
        toast.set_position(Math.round(left), Math.round(top));
        // Aparece, espera e some. As animações ficam presas ao ator: se ele
        // for destruído antes (disable()), nada fica pendente.
        toast.ease({
            opacity: 255,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => toast.ease({
                opacity: 0,
                delay: TOAST_MS,
                duration: 300,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onStopped: () => toast.destroy(),
            }),
        });
    }

    destroy() {
        this._destroyed = true;
        this._thumbWaiters.clear();
        this._cancellable.cancel();
        this._reload.cancel();
        this._monitor?.cancel();
        this.dock.settings.disconnectObject(this);
        this._prepare.cancel();
        this._popup?.close(false);
        this._popup?.destroy();
        this._popup = null;
        for (const actor of [...this._dropEffects])
            actor.destroy();
        super.destroy();
    }
});

// ---------- Menu de contexto de um arquivo (botão direito) ----------

const FILE_MANAGER = 'org.freedesktop.FileManager1';

/** Pede ao Arquivos (pelo D-Bus) para mostrar o arquivo ou as propriedades. */
function fileManagerCall(method, uri) {
    Gio.DBus.session.call(FILE_MANAGER, '/org/freedesktop/FileManager1', FILE_MANAGER, method,
        new GLib.Variant('(ass)', [[uri], '']),
        null, Gio.DBusCallFlags.NONE, -1, null, null);
}

/**
 * Apps que abrem este tipo de arquivo (os recomendados primeiro). O tipo
 * já veio na leitura da pasta; sem ele, é deduzido pelo nome (sem ler o
 * disco).
 */
function appsForFile(entry) {
    const type = entry.contentType || Gio.content_type_guess(entry.name ?? entry.file.get_basename(), null)[0];
    if (!type)
        return [];
    const seen = new Set();
    return [...Gio.AppInfo.get_recommended_for_type(type), ...Gio.AppInfo.get_all_for_type(type)]
        .filter(app => app.should_show() && !seen.has(app.get_id()) && seen.add(app.get_id()));
}

/**
 * Menu de contexto de um arquivo da stack (leque, grade ou lista). Fica
 * na frente do leque, com o visual padrão do GNOME; enquanto está aberto,
 * é ele quem recebe os cliques, então o leque não fecha. As ações rodam
 * depois que o menu termina de fechar (ver `later`).
 */
class StackFileMenu extends PopupMenu.PopupMenu {
    constructor(button, popup) {
        super(button, 0.5, St.Side.LEFT);
        this.actor.add_style_class_name('orla-menu');
        const file = button.file;
        const uri = file.get_uri();
        // `close`: a ação abre outra coisa, então o leque sai junto.
        const add = (label, fn, close = true) => this.addAction(label, () => later(() => {
            fn();
            if (close)
                popup.close();
        }));

        add(_('Open'), () => openUri(uri));
        const apps = appsForFile(button._entry ?? {file});
        if (apps.length) {
            const openWith = new PopupMenu.PopupSubMenuMenuItem(_('Open With'));
            for (const app of apps) {
                openWith.menu.addAction(app.get_name(), () => later(() => {
                    try {
                        app.launch([file], global.create_app_launch_context(0, -1));
                    } catch (e) {
                        logError(e, 'Orla Dock: não foi possível abrir o arquivo');
                    }
                    popup.close();
                }), app.get_icon());
            }
            this.addMenuItem(openWith);
        }
        add(_('Show in Folder'), () => fileManagerCall('ShowItems', uri));
        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        add(_('Copy'), () => copyFiles([file]), false);
        add(_('Move to Trash'), () => file.trash_async(GLib.PRIORITY_DEFAULT, null, null));
        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        add(_('Properties'), () => fileManagerCall('ShowItemProperties', uri));
    }
}

/**
 * A janela embaixo de um ator da tela (o que estava sob o cursor ao
 * soltar), ou null se não for uma janela (painel, dock, fundo de tela).
 */
function windowAt(actor) {
    for (let a = actor; a; a = a.get_parent()) {
        if (a instanceof Meta.WindowActor) {
            const win = a.meta_window;
            return win && !win.minimized && win.get_window_type() !== Meta.WindowType.DESKTOP
                ? win : null;
        }
    }
    return null;
}

/** Um arquivo dentro do popup: clicável e arrastável. */
const StackFileButton = GObject.registerClass(
class OrlaStackFileButton extends St.Button {
    _init(popup, entry, {iconSize, layout}) {
        super._init({style_class: `orla-stack-file orla-stack-${layout}`, can_focus: true});
        this._delegate = this;
        this._popup = popup;
        this.file = entry.file;
        this._entry = entry;
        this._iconSize = iconSize;

        const vertical = layout === 'grid';
        const box = new St.BoxLayout({
            orientation: vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
            style_class: 'orla-stack-file-box',
        });
        const label = new St.Label({
            text: entry.name,
            style_class: 'orla-stack-file-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_align: vertical ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        const icon = popup.item.iconFor(entry, iconSize);
        if (vertical) {
            icon.x_align = Clutter.ActorAlign.CENTER;
        } else if (layout === 'list') {
            // Na lista, a linha ocupa toda a largura e o conteúdo fica à esquerda.
            this.x_expand = true;
            box.x_align = Clutter.ActorAlign.START;
            box.x_expand = true;
        }

        if (layout === 'fan') {
            // No leque, o nome fica à esquerda do ícone, numa "pílula".
            label.add_style_class_name('orla-fan-label');
            label.x_expand = true;
            label.x_align = Clutter.ActorAlign.END;
            box.add_child(label);
            box.add_child(icon);
        } else {
            box.add_child(icon);
            box.add_child(label);
        }
        this.set_child(box);

        this.connect('clicked', () => {
            openUri(this.file.get_uri());
            popup.close();
        });
        // Botão direito: o St.Button só "clica" com o esquerdo, então o
        // direito era ignorado. Abrimos o menu do arquivo e PARAMOS o evento
        // aqui (senão ele subiria até o leque).
        this.connect('button-press-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_SECONDARY)
                return Clutter.EVENT_PROPAGATE;
            popup.openFileMenu(this);
            return Clutter.EVENT_STOP;
        });

        // O arraste só começa depois de o mouse andar alguns pixels (o
        // limiar do GNOME), então um clique simples continua abrindo.
        const draggable = DND.makeDraggable(this);
        draggable.connect('drag-begin', () => popup.onFileDragBegin());
        draggable.connect('drag-cancelled', () => popup.onFileDragCancelled(this));
        draggable.connect('drag-end', () => popup.onFileDragEnd());
    }

    getDragActor() {
        return entryIcon(this._entry, this._iconSize, this._popup.item.dock.manager.thumbnails);
    }

    getDragActorSource() {
        return this;
    }
});

// Montagem antecipada do conteúdo (fora da animação), aos poucos.
const PREPARE_DELAY_MS = 1500;
const PREPARE_CHUNK = 24;       // arquivos por vez


/**
 * O popup de uma stack. É criado UMA vez por pilha e reaproveitado: o
 * conteúdo de cada visão (grade, lista, leque) é montado antes de ser
 * preciso, aos poucos e fora de qualquer animação, e só é montado de novo
 * quando os arquivos da pasta mudam. Abrir é só mostrar o que já está
 * pronto, no lugar e no tamanho finais (lib/popupMotion.js): a animação
 * começa no mesmo quadro do clique e o vidro é desfocado uma vez.
 *
 * Usa Main.pushModal para fechar ao clicar fora ou apertar Esc.
 */
const StackPopup = GObject.registerClass({
    Signals: {'closed': {}},
}, class OrlaStackPopup extends St.Widget {
    _init(item) {
        super._init({reactive: true, style_class: 'orla-stack-popup-root'});
        this._item = item;
        this._dock = item.dock;
        this._grab = null;
        this._open = false;
        this._dropMonitor = null;
        this._view = View.GRID;
        this._content = null;           // o que está à mostra
        this._built = new Map();        // visão → {key, actor, ...}
        this._fanItems = [];            // o leque à mostra: {button, dx, dy}
        this._fanProgress = 0;          // 0 = recolhido no ícone, 1 = aberto
        this._fanLength = FAN_MS;       // quanto dura a abertura inteira (ms)
        this._fanTimeline = null;
        this._prepareId = 0;
        this._closing = false;
        Main.layoutManager.addTopChrome(this);
        // Fechado, ele continua na tela, mas invisível e fora do alcance do
        // mouse ("dormindo"): mostrar e esconder mil atores (200 arquivos)
        // custava mais de 10 ms a cada abertura. Com opacidade 0 o Clutter
        // nem o pinta.
        this._sleep();
        this.connect('destroy', () => this._onDestroy());
        this._closeOnOutside(this);
    }

    /**
     * Clique fora do conteúdo ou Esc fecham (o popup prende o mouse e o
     * teclado com o pushModal: os cliques fora chegam a ele).
     */
    _closeOnOutside(actor) {
        actor.connect('button-press-event', (_a, event) => {
            if (!this._isInsideContent(event)) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    get isOpen() {
        return this._open;
    }

    get item() {
        return this._item;
    }

    /** Quanto dura a saída que está começando (o ícone da dock volta junto). */
    get exitDuration() {
        if (this._view === View.FAN)
            return Math.max(CLOSE_MS, Math.round(this._fanLength * this._fanProgress));
        return PANEL_MS;
    }

    /** A visão que a pilha usa agora (leque só saindo da dock inferior). */
    _resolveView() {
        let view = this._dock.settings.get_enum('stack-view');
        const count = this._item.entries.length;
        const bottom = this._dock.axis.position === Position.BOTTOM;
        if (view === View.AUTO)
            view = bottom && count > 0 && count <= FAN_MAX ? View.FAN : View.GRID;
        if (view === View.FAN && !bottom)
            view = View.GRID;
        return view;
    }

    /** Quantos arquivos o leque mostra (cabe entre a dock e o topo). */
    _fanCount() {
        const ext = this._item._iconBin.get_transformed_extents();
        const room = ext.origin.y - this._dock.monitor.y - this._dock.topInset - FAN_STEP;
        const fits = Math.max(1, Math.floor(room / FAN_STEP) - 1);
        return Math.min(FAN_MAX, fits, this._item.entries.length);
    }

    /** O que, se mudar, pede o conteúdo montado de novo. */
    _keyFor(view) {
        const look = this._dock.look;
        const extra = view === View.FAN ? this._fanCount() : this._dock.monitor.height;
        return `${this._item.entriesVersion}|${this._item.labelText}|${look.dark}|${look.popupCss}|${extra}`;
    }

    /**
     * O conteúdo de uma visão, montado ou reaproveitado (escondido). Com
     * `lazy`, os arquivos entram aos poucos (prepare()); sem, na hora.
     */
    _ensure(view, {lazy = false} = {}) {
        const key = this._keyFor(view);
        let built = this._built.get(view);
        if (!built || built.key !== key) {
            if (built && built.actor === this._content)
                this._content = null;
            built?.actor.destroy();
            built = view === View.FAN ? this._buildFan() : this._buildPanel(view === View.LIST ? 'list' : 'grid');
            built.key = key;
            built.actor.hide();
            this.add_child(built.actor);
            this._built.set(view, built);
        }
        if (!lazy)
            this._fill(built, Infinity);
        return built;
    }

    /** Põe até `count` arquivos que ainda faltam no conteúdo. */
    _fill(built, count) {
        while (built.pending?.length && count-- > 0)
            built.add(built.pending.shift());
    }

    /**
     * Monta, sem mostrar e aos poucos, a visão que a próxima abertura vai
     * usar, e calcula o layout dela uma vez: abrir não mede nem posiciona
     * nada no primeiro quadro.
     */
    prepare() {
        if (this._open || this._prepareId)
            return;
        const built = this._ensure(this._resolveView(), {lazy: true});
        this._prepareId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            if (this._open) {
                this._prepareId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._fill(built, PREPARE_CHUNK);
            if (built.pending?.length)
                return GLib.SOURCE_CONTINUE;
            this._prepareId = 0;
            this._warmLayout(built);
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Deixa o conteúdo preparado à mostra (o popup está dormindo, invisível):
     * o Clutter mede e posiciona tudo uma vez, fora da abertura.
     */
    _warmLayout(built) {
        if (this._open || this._closing)
            return;
        this._showOnly(built.actor);
    }

    /** Só este conteúdo à mostra (as outras visões ficam escondidas). */
    _showOnly(actor) {
        if (this._content && this._content !== actor)
            this._content.hide();
        this._content = actor;
        actor.show();
    }

    _cancelPrepare() {
        if (this._prepareId)
            GLib.source_remove(this._prepareId);
        this._prepareId = 0;
    }

    /**
     * Dormindo: na tela, invisível, sem pegar o mouse. (Só o "pick" é
     * desligado, e não o `reactive`: mudar o reactive de um ator com mil
     * filhos custava 4–5 ms a cada abertura.)
     */
    _sleep() {
        this.remove_all_transitions();
        this.opacity = 0;
        Shell.util_set_hidden_from_pick(this, true);
    }

    /** Acordado: aberto (o conteúdo faz a própria animação). */
    _wake() {
        this.remove_all_transitions();
        this.opacity = 255;
        Shell.util_set_hidden_from_pick(this, false);
    }

    open() {
        if (this._open)
            return;
        this._cancelPrepare();
        this._open = true;
        const dark = this._dock.look.dark;
        this.remove_style_class_name(dark ? 'orla-light' : 'orla-dark');
        this.add_style_class_name(dark ? 'orla-dark' : 'orla-light');

        const view = this._view = this._resolveView();
        const built = this._ensure(view);
        // Estava fechando esta mesma visão: continua de onde está.
        const same = this._closing && this._content === built.actor;
        this._closing = false;
        this._showOnly(built.actor);
        this._wake();

        this._grab = Main.pushModal(this);
        if (view === View.FAN)
            this._openFan(built, same);
        else
            this._openPanel(built, same);
    }

    // ---------- Grade e lista ----------

    /** Grade ou lista: um painel com título, rolagem e rodapé. */
    _buildPanel(layout) {
        const entries = this._item.entries;
        const panel = new St.BoxLayout({
            style_class: `orla-stack-panel orla-stack-panel-${layout}`,
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            style: this._dock.look.popupCss,
        });
        this._dock.manager.surfaceGlass.attach(panel, 'stacks', {css: this._dock.look.popupCss});
        panel.add_child(new St.Label({text: this._item.labelText, style_class: 'orla-stack-title'}));

        const scroll = new St.ScrollView({
            style_class: 'orla-stack-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });
        let body, add;
        if (entries.length === 0) {
            body = new St.BoxLayout();
            body.add_child(new St.Label({text: _('This folder is empty'), style_class: 'orla-stack-empty'}));
            add = () => {};
        } else if (layout === 'grid') {
            const columns = Math.max(3, Math.min(6, Math.ceil(Math.sqrt(entries.length))));
            const grid = new Clutter.GridLayout({column_homogeneous: true, row_homogeneous: true});
            // Dentro de um St.ScrollView o filho precisa ser "rolável"
            // (St.Scrollable): St.Viewport é o contêiner genérico que é.
            body = new St.Viewport({layout_manager: grid, style_class: 'orla-stack-grid'});
            let i = 0;
            add = entry => {
                grid.attach(new StackFileButton(this, entry, {iconSize: 56, layout}),
                    i % columns, Math.floor(i / columns), 1, 1);
                i++;
            };
        } else {
            body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'orla-stack-list'});
            add = entry => body.add_child(new StackFileButton(this, entry, {iconSize: 24, layout}));
        }
        scroll.set_child(body);
        panel.add_child(scroll);
        panel.add_child(this._footerButton());
        // Limita a altura a 60% do monitor.
        scroll.style = `max-height: ${Math.round(this._dock.monitor.height * 0.6)}px;`;
        return {actor: panel, scroll, add, pending: [...entries]};
    }

    /**
     * Grade e lista saem da dock como no macOS: crescem de PANEL_SCALE até o
     * tamanho cheio a partir do ícone da pilha (o pivô fica na borda do lado
     * da dock, na direção do ícone), aparecendo junto. Fechar é o inverso.
     * O conteúdo já está montado e medido: só escala e opacidade mudam.
     */
    _openPanel(built, resuming) {
        const panel = built.actor;
        panel.remove_all_transitions();
        if (!resuming) {
            // Do começo da lista, no lugar e no tamanho finais.
            built.scroll.vadjustment.value = 0;
            this._dock.placeOutside(panel, this._item, 12);
            this._panelPivot(panel);
            panel.opacity = 0;
            panel.set_scale(PANEL_SCALE, PANEL_SCALE);
        }
        if (!animationsEnabled()) {
            panel.opacity = 255;
            panel.set_scale(1, 1);
            return;
        }
        panel.ease({
            opacity: 255, scale_x: 1, scale_y: 1,
            duration: PANEL_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _closePanel(onDone) {
        const panel = this._content;
        panel.remove_all_transitions();
        panel.ease({
            opacity: 0, scale_x: PANEL_SCALE, scale_y: PANEL_SCALE,
            duration: PANEL_MS,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: finished => {
                if (finished)
                    onDone();
            },
        });
    }

    /** O pivô da escala: o ponto da borda do painel mais perto do ícone. */
    _panelPivot(panel) {
        const ext = this._item._iconBin.get_transformed_extents();
        const [x, y] = panel.get_position();
        const [, , w, h] = panel.get_preferred_size();
        const cx = ext.origin.x + ext.size.width / 2, cy = ext.origin.y + ext.size.height / 2;
        const clamp = v => Math.min(1, Math.max(0, v));
        const axis = this._dock.axis;
        if (axis.vertical)
            panel.set_pivot_point(axis.edgeAtEnd ? 1 : 0, clamp((cy - y) / Math.max(1, h)));
        else
            panel.set_pivot_point(clamp((cx - x) / Math.max(1, w)), axis.edgeAtEnd ? 1 : 0);
    }

    // ---------- Leque ----------

    /** Leque: os arquivos (e "Abrir em…") montados, sem lugar ainda. */
    _buildFan() {
        const container = new Clutter.Actor({reactive: false});
        const entries = this._item.entries.slice(0, this._fanCount());
        const buttons = entries.map(e => new StackFileButton(this, e, {iconSize: 48, layout: 'fan'}));
        buttons.push(this._fanMoreButton());
        for (const button of buttons)
            container.add_child(button);
        return {actor: container, buttons};
    }

    /**
     * Põe cada item no lugar FINAL do arco (uma vez, antes da animação) e
     * guarda de quanto ele sai: a animação mexe só na translação.
     */
    _placeFan(built) {
        const ext = this._item._iconBin.get_transformed_extents();
        const originX = ext.origin.x + ext.size.width / 2;
        const originY = ext.origin.y;
        this._fanItems = built.buttons.map((button, i) => {
            const [, , w, h] = button.get_preferred_size();
            // O arco: quanto mais alto, mais desloca para a direita e gira.
            const n = i + 1;
            const x = Math.round(originX - w + 28 + n * n * 0.55);
            const y = Math.round(originY - n * FAN_STEP - h / 2 + 10);
            button.set_position(x, y);
            button.set_pivot_point(1, 0.5);
            // De onde sai: de trás do ícone da pilha. Cada item acima leva
            // um pouco mais (vai mais longe): saem juntos e se abrem em leque.
            return {
                button,
                dx: Math.round(originX - w + 28) - x,
                dy: Math.round(originY - h / 2) - y,
                angle: -n * 0.9,
                duration: FAN_MS + i * FAN_STAGGER_MS,
            };
        });
        this._fanLength = Math.max(...this._fanItems.map(f => f.duration));
    }

    _openFan(built, resuming) {
        if (!resuming) {
            this._placeFan(built);
            this._fanProgress = 0;
            this._applyFan(0);
        }
        this._animateFan(1);
    }

    /**
     * Onde cada item está, para um progresso do leque (0 = atrás do ícone,
     * 1 = aberto). O progresso é o TEMPO da abertura: cada item anda com a
     * própria duração e desacelera ao chegar (EASE_OUT_QUAD), girando até a
     * inclinação dele. Fechar é a abertura de trás para frente: os de cima
     * começam a voltar primeiro (acelerando, o espelho do EASE_OUT) e todos
     * chegam ao ícone juntos.
     */
    _applyFan(progress) {
        this._fanProgress = progress;
        const time = progress * this._fanLength;
        for (const {button, dx, dy, angle, duration} of this._fanItems) {
            const e = easeOutQuad(Math.min(1, time / duration));
            button.set_translation(dx * (1 - e), dy * (1 - e), 0);
            button.rotation_angle_z = angle * e;
            button.opacity = Math.round(255 * e);
        }
    }

    /**
     * Uma linha do tempo só (e não uma transição por item), de onde o leque
     * está até `target`, no ritmo da abertura (fechar leva o mesmo tempo).
     * Abrir e fechar no meio continua do ponto atual, sem pulo.
     */
    _animateFan(target, onDone = null) {
        this._fanTimeline?.stop();
        this._fanTimeline = null;
        const from = this._fanProgress;
        const ms = this._fanLength * Math.abs(target - from) * slowDown();
        if (!animationsEnabled() || ms < 1) {
            this._applyFan(target);
            onDone?.();
            return;
        }
        const timeline = new Clutter.Timeline({actor: this, duration: Math.round(ms)});
        timeline.connect('new-frame', () => {
            this._applyFan(from + (target - from) * timeline.get_progress());
        });
        timeline.connect('completed', () => {
            this._fanTimeline = null;
            this._applyFan(target);
            onDone?.();
        });
        this._fanTimeline = timeline;
        timeline.start();
    }

    // ---------- Comum ----------

    /**
     * O clique caiu num arquivo (ou no painel, na grade e na lista)?
     *
     * No LEQUE só valem os arquivos: o contêiner deles não tem tamanho
     * próprio e vai do canto da tela até o arquivo mais distante — contar
     * com ele fazia quase todo clique em volta do leque parecer "dentro", e
     * ele não fechava.
     */
    _isInsideContent(event) {
        if (!this._content)
            return false;
        const [x, y] = event.get_coords();
        const targets = this._view === View.FAN ? this._content.get_children() : [this._content];
        return targets.some(child => {
            const ext = child.get_transformed_extents();
            return x >= ext.origin.x && x <= ext.origin.x + ext.size.width &&
                y >= ext.origin.y && y <= ext.origin.y + ext.size.height;
        });
    }

    /** Menu de contexto de um arquivo, por cima do leque. */
    openFileMenu(button) {
        if (!this._open)
            return;
        this._dock.openMenu(button, new StackFileMenu(button, this));
    }

    _footerButton() {
        const button = new St.Button({
            style_class: 'orla-stack-open',
            label: _('Open in Files'),
            can_focus: true,
        });
        button.connect('clicked', () => {
            openUri(this._item.uri);
            this.close();
        });
        return button;
    }

    /**
     * O topo do leque, como no macOS: "Abrir em Downloads" (o nome da
     * pasta) e um botão redondo com a seta. Abre a pasta no Arquivos.
     */
    _fanMoreButton() {
        // Translators: %s is a folder name, e.g. "Open in Downloads".
        const text = _('Open in %s').format(this._item.labelText);
        const label = new St.Label({
            text, style_class: 'orla-stack-file-label orla-fan-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.END,
            x_expand: true,
        });
        const round = new St.Bin({
            style_class: 'orla-fan-more-icon',
            child: new St.Icon({icon_name: 'mail-forward-symbolic', fallback_icon_name: 'go-next-symbolic'}),
        });
        const box = new St.BoxLayout({style_class: 'orla-stack-file-box'});
        box.add_child(label);
        box.add_child(round);
        const button = new St.Button({
            style_class: 'orla-stack-file orla-stack-fan orla-fan-more',
            child: box,
            can_focus: true,
        });
        button.connect('clicked', () => {
            openUri(this._item.uri);
            this.close();
        });
        return button;
    }

    // ---------- Arrastar um arquivo para fora ----------

    onFileDragBegin() {
        // Larga o "modal" na hora (o arraste precisa do mouse livre) e o
        // leque some suavemente: o arquivo arrastado ainda pertence a ele
        // até o fim do arraste.
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        // Mesmo transparente, o leque cobre a tela; sem isto ele seria o
        // "alvo" de qualquer soltura (o dnd.js procura o ator embaixo do
        // cursor) e a janela que está por baixo nunca seria encontrada.
        Shell.util_set_hidden_from_pick(this, true);
        fadeOut(this);

        // Anota onde o arquivo foi solto (o dnd.js só conta isso aos
        // "monitores" de arraste).
        this._fileDrop = null;
        this._removeDropMonitor();
        this._dropMonitor = {
            dragDrop: event => {
                this._fileDrop = event;
                return DND.DragDropResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._dropMonitor);
    }

    /**
     * Ninguém aceitou o arquivo (nem um ícone de app nem a lixeira). Se ele
     * caiu numa janela, copiamos para colar lá; senão, volta para a pilha.
     */
    onFileDragCancelled(button) {
        const drop = this._fileDrop;
        if (!drop?.dropActor)
            return;     // cancelado com Esc: o dnd.js devolve ao leque
        const win = windowAt(drop.targetActor);
        if (win)
            this._item.dropFileOnWindow(button.file, win, drop.dropActor);
        else
            this._item.flyFileBack(drop.dropActor);
    }

    onFileDragEnd() {
        this._removeDropMonitor();
        this.close(false);
    }

    _removeDropMonitor() {
        if (!this._dropMonitor)
            return;
        DND.removeDragMonitor(this._dropMonitor);
        this._dropMonitor = null;
    }

    close(animate = true) {
        if (!this._open) {
            // Já estava saindo e pediram para fechar sem animação (ex.: a
            // extensão foi desligada): termina agora.
            if (!animate && this._closing)
                this._finishClose();
            return;
        }
        this._open = false;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        // Enquanto a animação de saída roda, os cliques passam direto.
        Shell.util_set_hidden_from_pick(this, true);
        this._closing = true;
        this.emit('closed');
        if (!animate || !animationsEnabled() || this.opacity === 0 || !this._content) {
            this._finishClose();
            return;
        }
        if (this._view === View.FAN)
            this._animateFan(0, () => this._finishClose());
        else
            this._closePanel(() => this._finishClose());
    }

    /** Fechado: dorme (sem destruir), pronto para a próxima vez. */
    _finishClose() {
        if (this._open)
            return;
        this._closing = false;
        this._fanTimeline?.stop();
        this._fanTimeline = null;
        this._content?.remove_all_transitions();
        this._sleep();
        // Os arquivos mudaram enquanto estava aberto: monta de novo, com calma.
        this._item.schedulePrepare();
    }

    _onDestroy() {
        this._cancelPrepare();
        this._fanTimeline?.stop();
        this._fanTimeline = null;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._removeDropMonitor();
        this._built.clear();
    }
});
