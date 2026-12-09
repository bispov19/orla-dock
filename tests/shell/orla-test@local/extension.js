// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// tests/shell/orla-test@local/extension.js — testes da Orla Dock que rodam
// DENTRO de um GNOME Shell de teste (sem janela), iniciado pelo
// scripts/test-shell.sh.
//
// Por que uma extensão? O Shell não deixa outro programa mexer nele por
// fora (o Eval do D-Bus fica desligado). Uma extensão roda lá dentro, com
// acesso ao Main, às janelas e à própria Orla.
//
// Cada verificação imprime "ORLATEST PASS …" ou "ORLATEST FAIL …"; o
// script lê essas linhas para dar o resultado. Capturas vão para
// $ORLA_TEST_OUT.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const UUID = 'orla-dock@viniciusbispo19';
const OUT = GLib.getenv('ORLA_TEST_OUT') ?? GLib.get_tmp_dir();
// "quick" pula a parte de percorrer todas as opções (a mais demorada).
const QUICK = GLib.getenv('ORLA_TEST_QUICK') === '1';

const sleep = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});
const log = (...args) => console.log('ORLATEST', ...args);
const check = (ok, what) => log(ok ? 'PASS' : 'FAIL', what);

const orla = () => Main.extensionManager.lookup(UUID);
const manager = () => orla()?.stateObj?._manager ?? null;

/** Quantos atores da Orla estão na tela (para achar sobras ao desativar). */
function orlaActors() {
    let n = 0;
    const walk = actor => {
        if (actor.name === 'orlaDock')
            n++;
        for (const child of actor.get_children())
            walk(child);
    };
    walk(global.stage);
    return n;
}

async function screenshot(name) {
    try {
        const file = Gio.File.new_for_path(`${OUT}/${name}.png`);
        const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
        const shooter = new Shell.Screenshot();
        await new Promise((resolve, reject) => {
            shooter.screenshot(false, stream, (obj, res) => {
                try {
                    obj.screenshot_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        });
        stream.close(null);
    } catch (e) {
        log('INFO', `captura ${name} falhou: ${e.message}`);
    }
}

async function waitForWindow(ms = 8000) {
    for (let t = 0; t < ms; t += 200) {
        const win = global.get_window_actors()
            .map(a => a.meta_window)
            .find(w => w.get_window_type() === Meta.WindowType.NORMAL);
        if (win)
            return win;
        await sleep(200);
    }
    return null;
}

/** Abre um app simples para ter uma janela de verdade. */
async function openWindow() {
    const apps = Shell.AppSystem.get_default();
    const app = ['org.gnome.TextEditor.desktop', 'org.gnome.Calculator.desktop', 'org.gnome.Nautilus.desktop']
        .map(id => apps.lookup_app(id))
        .find(Boolean);
    if (!app)
        return null;
    app.activate();
    const win = await waitForWindow();
    await sleep(1000);
    return win;
}

// ---------- Os testes ----------

async function testStartup() {
    const ext = orla();
    check(ext?.state === 1, `extensão ativa (estado ${ext?.state}${ext?.error ? `, erro: ${ext.error}` : ''})`);
    check(manager()?._docks?.length >= 1, 'uma dock por monitor');
    check(orlaActors() === manager()?._docks?.length, 'um ator de dock por dock');
    await screenshot('01-inicio');
}

/** Com janela maximizada a dock encosta na borda; sem, volta a flutuar. */
async function testHug(win, settings) {
    settings.set_boolean('hug-edge-when-maximized', true);
    for (const pos of ['bottom', 'left', 'right', 'top']) {
        settings.set_string('position', pos);
        Main.overview.hide();
        await sleep(1500);
        const dock = manager()._docks[0];
        win.maximize();
        await sleep(1300);
        const hugged = dock._hugTarget;
        const frame = win.get_frame_rect();
        const dockRect = dock.dockRect;
        await screenshot(`02-maximizada-${pos}`);
        win.unmaximize();
        await sleep(1300);

        check(hugged > 0, `${pos}: encosta na borda com janela maximizada`);
        check(dock._hugTarget === 0, `${pos}: volta a flutuar ao restaurar`);
        // A janela maximizada não pode ficar por baixo da dock.
        const overlaps = {
            bottom: frame.y + frame.height > dockRect.y + dockRect.height - dock._geometry.thickness,
            top: frame.y < dockRect.y + dock._geometry.thickness,
            left: frame.x < dockRect.x + dock._geometry.thickness,
            right: frame.x + frame.width > dockRect.x + dockRect.width - dock._geometry.thickness,
        }[pos];
        check(!overlaps, `${pos}: janela maximizada não fica por baixo da dock`);
    }
    settings.reset('position');
    await sleep(1500);
}

async function testMinimize(win) {
    win.minimize();
    await sleep(1500);
    check(win.minimized, 'minimizar (efeito Gênio) termina');
    await screenshot('03-minimizada');
    win.unminimize();
    await sleep(1200);
    check(!win.minimized, 'restaurar depois de minimizar');
}

/**
 * Muda TODAS as opções do schema: liga/desliga, todos os valores das
 * listas e os extremos dos números. Erros aparecem no log do Shell, que o
 * script confere depois.
 */
async function testAllSettings(settings) {
    const schema = settings.settings_schema;
    let changes = 0;
    for (const key of schema.list_keys().sort()) {
        const info = schema.get_key(key);
        const original = settings.get_value(key);
        const type = info.get_value_type().dup_string();
        const [kind, range] = info.get_range().deep_unpack();
        const values = [];
        if (kind === 'enum') {
            values.push(...range.deep_unpack().map(v => new GLib.Variant('s', v)));
        } else if (kind === 'range') {
            const [lo, hi] = range.deep_unpack();
            values.push(new GLib.Variant(type, lo), new GLib.Variant(type, hi));
        } else if (type === 'b') {
            values.push(new GLib.Variant('b', !original.get_boolean()));
        }
        for (const value of values) {
            settings.set_value(key, value);
            changes++;
            await sleep(120);
        }
        settings.set_value(key, original);
        await sleep(60);
        if (!manager()) {
            check(false, `a dock sumiu depois de mudar "${key}"`);
            return;
        }
    }
    check(true, `${changes} mudanças de opções sem derrubar a dock`);
    await sleep(1500);
    await screenshot('04-depois-das-opcoes');
}

// ---------- Arrastar arquivos do leque ----------

/** Mouse virtual: o mesmo caminho de eventos de um mouse de verdade. */
class VirtualPointer {
    constructor() {
        const seat = global.stage.context.get_backend().get_default_seat();
        this._pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }

    _now() {
        return GLib.get_monotonic_time();
    }

    async moveTo(x, y) {
        this._pointer.notify_absolute_motion(this._now(), x, y);
        await sleep(16);
    }

    /** Move e espera o cursor chegar de fato (o 1º evento às vezes se perde). */
    async moveAndSettle(x, y) {
        for (let i = 0; i < 20; i++) {
            await this.moveTo(x, y);
            const [px, py] = global.get_pointer();
            if (Math.abs(px - x) <= 1 && Math.abs(py - y) <= 1)
                return;
            await sleep(50);
        }
    }

    async click(x, y, button = Clutter.BUTTON_PRIMARY) {
        await this.moveAndSettle(x, y);
        await sleep(150);
        this._pointer.notify_button(this._now(), button, Clutter.ButtonState.PRESSED);
        this._pointer.notify_button(this._now(), button, Clutter.ButtonState.RELEASED);
    }

    async scroll(x, y, direction) {
        await this.moveAndSettle(x, y);
        await sleep(100);
        this._pointer.notify_discrete_scroll(this._now(), direction, Clutter.ScrollSource.WHEEL);
    }

    async drag([x0, y0], [x1, y1]) {
        await this.moveAndSettle(x0, y0);
        await sleep(150);
        this._pointer.notify_button(this._now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
        await sleep(80);
        for (let i = 1; i <= 30; i++)
            await this.moveTo(x0 + (x1 - x0) * i / 30, y0 + (y1 - y0) * i / 30);
        await sleep(150);
        this._pointer.notify_button(this._now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
    }

    async ctrl(keycode) {
        const CTRL = 29;
        this._keyboard.notify_key(this._now(), CTRL, Clutter.KeyState.PRESSED);
        await sleep(40);
        this._keyboard.notify_key(this._now(), keycode, Clutter.KeyState.PRESSED);
        await sleep(40);
        this._keyboard.notify_key(this._now(), keycode, Clutter.KeyState.RELEASED);
        await sleep(40);
        this._keyboard.notify_key(this._now(), CTRL, Clutter.KeyState.RELEASED);
    }
}

function centerOf(actor) {
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return [x + w / 2, y + h / 2];
}

function listDir(path) {
    return [...Gio.File.new_for_path(path).enumerate_children('standard::name', 0, null)]
        .map(info => info.get_name());
}

async function waitWindowTitled(text, ms = 10000) {
    for (let t = 0; t < ms; t += 300) {
        const win = global.get_window_actors().map(a => a.meta_window)
            .find(w => (w.get_title() ?? '').includes(text));
        if (win)
            return win;
        await sleep(300);
    }
    return null;
}

/**
 * Uma pasta temporária vira pilha em leque; arrastamos os arquivos dela
 * para uma janela do Nautilus, para um lugar vazio e para o ícone de um app.
 */
async function testStackDrag(settings) {
    const stackDir = `${OUT}/pilha`;
    const destDir = `${OUT}/destino`;
    GLib.mkdir_with_parents(stackDir, 0o755);
    GLib.mkdir_with_parents(destDir, 0o755);
    for (const n of [1, 2, 3])
        GLib.file_set_contents(`${stackDir}/nota-${n}.txt`, `arquivo ${n}\n`);
    const stackUri = Gio.File.new_for_path(stackDir).get_uri();
    settings.set_strv('stack-folders', [stackUri]);
    settings.set_enum('stack-view', 2);     // leque
    Main.overview.hide();
    await sleep(1500);

    const dock = () => manager()._docks[0];
    const stack = () => dock().getItems().find(i => i.key === `stack:${stackUri}`);
    const mouse = new VirtualPointer();

    const openFan = async () => {
        stack().openPopup();
        await sleep(900);
        return (stack()._popup?._fanItems ?? []).map(f => f.button).filter(b => b.file);
    };

    // 1. Janela do Nautilus: o arquivo vai para a área de transferência.
    GLib.spawn_command_line_async(`nautilus --new-window ${destDir}`);
    const nautilus = await waitWindowTitled('destino');
    if (!nautilus) {
        log('INFO', 'Nautilus não abriu; pulando o arraste para janela');
    } else {
        await sleep(1500);
        let files = await openFan();
        check(files.length === 3, 'o leque mostra os arquivos da pasta');
        const r = nautilus.get_frame_rect();
        await mouse.drag(centerOf(files[0]), [r.x + r.width / 2, r.y + r.height / 2]);
        await sleep(300);
        const types = St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD);
        check(types.includes('x-special/gnome-copied-files'),
            'soltar na janela do Nautilus copia o arquivo (formato do Nautilus)');
        check(global.display.focus_window === nautilus, 'a janela onde o arquivo caiu vem para a frente');
        check(stack()._dropEffects.size > 0, 'aparece o aviso "cole com Ctrl+V"');
        await screenshot('05-arquivo-solto-na-janela');
        await mouse.ctrl(47);   // Ctrl+V
        await sleep(2500);
        check(listDir(destDir).length === 1, 'Ctrl+V no Nautilus cola o arquivo');
        nautilus.minimize();
        await sleep(800);

        // 2. Lugar vazio: volta para a pilha, sem mexer na área de transferência.
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, 'antes');
        files = await openFan();
        await mouse.drag(centerOf(files[1]), [300, 300]);
        await sleep(30);
        const flying = stack()._dropEffects.size > 0;
        await sleep(800);
        const plain = St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD);
        check(flying && stack()._dropEffects.size === 0 && !plain.includes('x-special/gnome-copied-files'),
            'soltar num lugar vazio: o arquivo volta voando para a pilha');
        check(!stack().popupOpen && stack()._popup?.opacity === 0, 'o leque fecha depois do arraste');
    }

    // 3. Clique simples continua abrindo o arquivo.
    let files = await openFan();
    const clicked = files[0].file.get_basename();
    await mouse.click(...centerOf(files[0]));
    const opened = await waitWindowTitled(clicked);
    check(Boolean(opened), 'clique simples abre o arquivo');
    opened?.delete(global.get_current_time());
    await sleep(1000);

    // 4. Ícone de um app na dock: abre o arquivo com ele.
    const editor = dock().getItems().find(i => i.app?.get_id?.() === 'org.gnome.TextEditor.desktop');
    if (editor) {
        files = await openFan();
        const name = files[2].file.get_basename();
        await mouse.drag(centerOf(files[2]), centerOf(editor));
        const viaIcon = await waitWindowTitled(name);
        check(Boolean(viaIcon), 'soltar no ícone de um app abre o arquivo com ele');
        viaIcon?.delete(global.get_current_time());
        await sleep(800);
    } else {
        log('INFO', 'Editor de Texto não está na dock; pulando o arraste para o ícone');
    }

    settings.reset('stack-folders');
    settings.reset('stack-view');
    await sleep(800);
}

// ---------- Modo Painel (barra de tarefas) ----------

function findActor(root, pred) {
    if (pred(root))
        return root;
    for (const child of root.get_children()) {
        const found = findActor(child, pred);
        if (found)
            return found;
    }
    return null;
}

/** Indicadores de mentira, como os de outras extensões. */
function fakeIndicators() {
    const icon = new PanelMenu.Button(0.5, 'Teste ícone');
    icon.add_child(new St.Icon({icon_name: 'weather-clear-symbolic', style_class: 'system-status-icon'}));
    icon.menu.addMenuItem(new PopupMenu.PopupMenuItem('Item do ícone'));
    Main.panel.addToStatusArea('orla-test-icon', icon);
    const text = new PanelMenu.Button(0.5, 'Teste texto');
    text.add_child(new St.Label({text: '23°C', y_align: Clutter.ActorAlign.CENTER}));
    text.menu.addMenuItem(new PopupMenu.PopupMenuItem('Item do texto'));
    Main.panel.addToStatusArea('orla-test-text', text);
    return [icon, text];
}

async function testPanelMode(settings) {
    const [fakeIcon, fakeText] = fakeIndicators();
    const dateMenu = Main.panel.statusArea.dateMenu;
    const originalParent = dateMenu.container.get_parent();
    settings.set_string('bar-style', 'taskbar');
    settings.set_boolean('taskbar-merge-panel', true);
    Main.overview.hide();
    await sleep(2500);
    const dock = manager()._docks[0];

    check(dock.root.contains(dateMenu.container), 'painel: o relógio do GNOME vai para a barra');
    check(!Main.layoutManager.panelBox.visible, 'painel: a barra de cima do GNOME some');
    const quick = Main.panel.statusArea.quickSettings;
    check(dock.root.contains(quick.container), 'painel: as configurações rápidas vão para a barra');
    check(!dateMenu._clockDisplay.visible, 'painel: o texto original do relógio fica escondido');
    const clock = findActor(dock.root, a => a.constructor?.name?.includes('PanelClock') ||
        a.has_style_class_name?.('orla-panel-clock'));
    const time = clock && findActor(clock, a => a.has_style_class_name?.('orla-panel-clock-time'));
    const date = clock && findActor(clock, a => a.has_style_class_name?.('orla-panel-clock-date'));
    const now = GLib.DateTime.new_now_local();
    check(Boolean(time) && time.text.includes(now.format('%M')), `painel: relógio mostra a hora (${time?.text})`);
    check(Boolean(date) && date.visible && date.text.length > 0, `painel: relógio mostra a data (${date?.text})`);

    const ws = findActor(dock.root, a => a.has_style_class_name?.('orla-ws'));
    const dots = ws?.get_children() ?? [];
    const active = global.workspace_manager.get_active_workspace_index();
    check(dots.length === global.workspace_manager.get_n_workspaces() &&
        dots[active]?.has_style_class_name('orla-ws-active'),
    `painel: um ponto por workspace e o atual destacado (${dots.length})`);
    await screenshot('06-modo-painel');

    // Rodinha no indicador: vai para o próximo workspace.
    const wsButton = ws.get_parent();
    const before = global.workspace_manager.get_active_workspace_index();
    const mouse = new VirtualPointer();
    await mouse.moveAndSettle(...centerOf(wsButton));
    mouse._pointer.notify_discrete_scroll(GLib.get_monotonic_time(), Clutter.ScrollDirection.DOWN,
        Clutter.ScrollSource.WHEEL);
    await sleep(800);
    const after = global.workspace_manager.get_active_workspace_index();
    check(after === before + 1 && dots[after]?.has_style_class_name('orla-ws-active'),
        'painel: a rodinha no indicador troca de workspace');
    global.workspace_manager.get_workspace_by_index(before).activate(global.get_current_time());
    await sleep(800);

    // Clique no relógio abre o calendário, preso à barra.
    await mouse.click(...centerOf(dateMenu.container));
    await sleep(600);
    check(dateMenu.menu.isOpen, 'painel: clicar no relógio abre o calendário');
    await screenshot('07-calendario');
    dateMenu.menu.close();
    await sleep(500);

    await mouse.click(...centerOf(quick.container));
    await sleep(600);
    check(quick.menu.isOpen, 'painel: clicar nas configurações rápidas abre o menu');
    quick.menu.close();
    await sleep(500);

    // Notificação: o aviso aparece acima da barra, no canto do relógio.
    Main.notify('Orla', 'Teste de notificação');
    await sleep(1500);
    const bin = Main.messageTray._bannerBin;
    const [, binY] = bin.get_transformed_position();
    const [barX, barY] = dock.backgroundActor.get_transformed_position();
    const [binX] = bin.get_transformed_position();
    const [clockX] = dateMenu.container.get_transformed_position();
    const bottom = binY + bin.height;
    check(bin.height > 0 && bottom <= barY + 1 && bottom > barY - 60 && binX + bin.width >= clockX,
        `painel: o aviso de notificação aparece acima da barra, no canto (fim do aviso em y=${Math.round(bottom)}, barra em y=${Math.round(barY)})`);
    await screenshot('07b-notificacao');
    Main.messageTray._hideNotification?.(false);
    await sleep(800);
    void barX;

    // Bandeja: o ícone fica atrás da seta; o indicador com texto, na barra.
    const panel = dock._panel;
    const tray = panel._tray;
    check(dock.root.contains(fakeText.container) && !dock.root.contains(fakeIcon.container),
        'bandeja: indicador com texto na barra, ícone escondido na bandeja');
    check(tray._arrow.get_parent() !== null && tray._arrow.mapped, 'bandeja: a seta aparece');
    await mouse.click(...centerOf(tray._arrow));
    await sleep(600);
    check(tray.isOpen && tray._popup.contains(fakeIcon.container), 'bandeja: a seta abre a bandeja com o ícone');
    await screenshot('07c-bandeja');
    await mouse.click(...centerOf(fakeIcon.container));
    await sleep(600);
    check(fakeIcon.menu.isOpen, 'bandeja: clicar no ícone abre o menu dele');
    fakeIcon.menu.close();
    await sleep(400);
    check(tray.isOpen, 'bandeja: fechar o menu do ícone mantém a bandeja aberta');
    // Gerenciar: fixar o ícone na barra.
    tray.moveToPanel(tray.classify().tray.find(i => i.name === 'orla-test-icon'), true);
    await sleep(800);
    check(panel.endBox.contains(fakeIcon.container), 'bandeja: "Mostrar na barra" fixa o ícone na barra');
    tray.resetChoices();
    await sleep(800);
    check(!dock.root.contains(fakeIcon.container), 'bandeja: "Restaurar" devolve o ícone à bandeja');
    await mouse.click(200, 200);
    await sleep(500);
    check(!tray.isOpen, 'bandeja: clicar fora fecha a bandeja');

    // Volta para a dock: o relógio volta para o painel do GNOME, como era.
    settings.reset('bar-style');
    settings.reset('taskbar-merge-panel');
    await sleep(2500);
    check(dateMenu.container.get_parent() === originalParent && dateMenu._clockDisplay.visible,
        'painel: ao sair do modo Painel, o relógio volta para o painel do GNOME');
    check(Main.layoutManager.panelBox.visible && Main.panel.contains(quick.container),
        'painel: a barra de cima e as configurações rápidas voltam como eram');
    check(Main.panel.contains(fakeIcon.container) && Main.panel.contains(fakeText.container),
        'bandeja: os indicadores voltam para o painel do GNOME');
    fakeIcon.destroy();
    fakeText.destroy();
}

// ---------- Menu Iniciar ----------

function texts(actor, out = []) {
    if (actor instanceof St.Label && actor.visible)
        out.push(actor.text);
    else if (actor instanceof St.Button && actor.label)
        out.push(actor.label);
    for (const child of actor.get_children())
        texts(child, out);
    return out;
}

const startMenu = () => manager()?._startMenu ?? null;
const pressEsc = async () => {
    const kb = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    kb.notify_key(GLib.get_monotonic_time(), 1, Clutter.KeyState.PRESSED);
    kb.notify_key(GLib.get_monotonic_time(), 1, Clutter.KeyState.RELEASED);
    await sleep(500);
};

async function waitFor(predicate, ms = 3000) {
    for (let t = 0; t < ms; t += 100) {
        if (predicate())
            return true;
        await sleep(100);
    }
    return predicate();
}

async function testStartMenu(settings) {
    settings.set_string('bar-style', 'taskbar');
    settings.set_boolean('start-menu', true);
    Main.overview.hide();
    await sleep(2000);
    const dock = manager()._docks[0];
    const mouse = new VirtualPointer();
    await mouse.click(...centerOf(dock.startButton));
    await sleep(700);
    const menu = startMenu();
    check(Boolean(menu?.isOpen), 'menu iniciar: o botão Iniciar abre o menu');
    if (!menu?.isOpen)
        return;
    const style = menu.style;
    check(style.id === 'modern', `menu iniciar: estilo padrão é o Clássico moderno (${style.id})`);
    check(style._pinned._grid.get_n_children() > 0, 'menu iniciar: mostra os fixados (favoritos do GNOME)');
    await screenshot('11-menu-iniciar');

    style.entry.set_text('2+3*4');
    await sleep(300);
    check(texts(style.results.actor).some(t => t.includes('14')), 'menu iniciar: a busca faz contas (2+3*4 = 14)');
    style.entry.set_text('calc');
    await sleep(600);
    const found = texts(style.results.actor);
    check(found.some(t => /calcul/i.test(t)), `menu iniciar: a busca acha apps (${found.slice(0, 4).join(' | ')})`);
    check(!style._home.visible, 'menu iniciar: durante a busca, os resultados tomam o lugar do início');
    await screenshot('12-menu-busca');
    style.entry.set_text('> echo oi');
    await sleep(300);
    check(Boolean(style.results._commandRun), 'menu iniciar: ">" vira comando');
    style.entry.set_text('');
    await sleep(300);

    style.showAll(true);
    await sleep(500);
    check(style._alpha.letters.length > 0, 'menu iniciar: "Todos os apps" lista os apps por letra');
    await screenshot('13-menu-todos');
    check(style.escape() && style._home.visible, 'menu iniciar: Esc volta de "Todos os apps" para o início');

    // Fixar = favoritos do GNOME (os mesmos da dock).
    const app = menu.data.allApps().find(a => !menu.data.isPinned(a));
    const before = global.settings.get_strv('favorite-apps');
    menu.data.pin(app);
    await sleep(300);
    check(global.settings.get_strv('favorite-apps').includes(app.get_id()),
        'menu iniciar: "Fixar" acrescenta aos favoritos do GNOME');
    menu.data.movePinned(app, 0);
    await sleep(300);
    check(menu.data.pinnedApps()[0]?.get_id() === app.get_id(), 'menu iniciar: reordenar muda a ordem dos favoritos');
    global.settings.set_strv('favorite-apps', before);
    await sleep(300);

    const [px, py] = menu._box.get_transformed_position();
    menu.showContextMenu(menu.appMenu(app), px + 100, py + 200);
    await sleep(300);
    const items = texts(menu._layer);
    check(items.length >= 3 && items.some(t => /Fixar|Pin/.test(t)),
        `menu iniciar: o menu de contexto abre (${items.join(' | ')})`);
    await screenshot('15-menu-contexto');
    menu.hideLayer();

    await pressEsc();
    check(!menu.isOpen, 'menu iniciar: Esc fecha o menu');

    // Cada estilo abre, cabe na tela e busca.
    const monitor = Main.layoutManager.primaryMonitor;
    for (const id of ['classic', 'modern', 'categories', 'alphabetical', 'launchpad']) {
        settings.set_string('start-menu-style', id);
        await sleep(200);
        manager().openStartMenu(dock);
        await sleep(600);
        const m = startMenu();
        check(m.isOpen && m.style.id === id, `estilo ${id}: abre`);
        const [bx, by] = m._box.get_transformed_position();
        const fits = bx >= monitor.x && by >= monitor.y &&
            bx + m._box.width <= monitor.x + monitor.width && by + m._box.height <= monitor.y + monitor.height;
        check(fits, `estilo ${id}: cabe no monitor (${Math.round(bx)},${Math.round(by)} ${m._box.width}x${m._box.height})`);
        await screenshot(`16-estilo-${id}`);
        m.style.entry.set_text('calc');
        await sleep(600);
        check(texts(m.style.results.actor).some(t => /calcul/i.test(t)), `estilo ${id}: a busca funciona`);
        m.style.entry.set_text('');
        if (id === 'categories') {
            const row = m.style._list.get_first_child();
            row.emit('clicked', 0);
            await sleep(400);
            check(m._layer.visible && texts(m._layer).length > 1, 'estilo categories: a categoria abre o submenu');
            await screenshot('17-estilo-categories-submenu');
            m.hideLayer();
        }
        if (id === 'alphabetical') {
            m.style._showLetters(true);
            await sleep(300);
            check(m.style._letters.visible, 'estilo alphabetical: a grade de letras abre');
            await screenshot('17-estilo-alphabetical-letras');
            m.style.escape();
        }
        m.close();
        await sleep(400);
    }

    // Posição e tamanho.
    settings.set_string('start-menu-style', 'modern');
    settings.set_string('start-menu-position', 'center');
    await sleep(200);
    manager().openStartMenu(dock);
    await sleep(500);
    let m = startMenu();
    const [cx, cy] = m._box.get_transformed_position();
    const middle = cx + m._box.width / 2;
    check(Math.abs(middle - (monitor.x + monitor.width / 2)) < 20, `posição centro: centralizado (${Math.round(middle)})`);
    void cy;
    m.close();
    await sleep(400);
    settings.set_string('start-menu-position', 'corner');
    manager().openStartMenu(dock);
    await sleep(500);
    m = startMenu();
    const [kx] = m._box.get_transformed_position();
    check(kx < monitor.x + 40, `posição canto: no canto esquerdo (${Math.round(kx)})`);
    const mediumWidth = m._box.width;
    m.close();
    await sleep(400);
    settings.set_string('start-menu-size', 'large');
    settings.set_boolean('start-menu-animate', false);
    manager().openStartMenu(dock);
    await sleep(200);
    m = startMenu();
    check(m._box.width > mediumWidth, `tamanho grande: mais largo (${mediumWidth} → ${m._box.width})`);
    check(m._frame.opacity === 255 && m._frame.scale_x === 1, 'sem animação: aparece na hora');
    m.close();
    await sleep(300);

    for (const key of ['bar-style', 'start-menu', 'start-menu-style', 'start-menu-position', 'start-menu-size',
        'start-menu-animate'])
        settings.reset(key);
    await sleep(1500);
}

/**
 * "Usar menu iniciar no lugar da App Grid": cada caminho do GNOME que
 * abriria a App Grid abre o menu; um Super sozinho continua abrindo a Visão
 * Geral; desligar devolve as funções originais do GNOME.
 */
async function testAppGridHook(settings) {
    settings.reset('start-menu-replace-grid');
    Main.overview.hide();
    await sleep(1000);
    const controls = Main.overview._overview.controls;
    const adjustment = controls._stateAdjustment;
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const originalShow = Main.overview.show;
    const originalEase = adjustment.ease;
    check(!own(Main.overview, 'show') && !own(adjustment, 'ease'), 'App Grid: desligado, nada do GNOME é trocado');

    // Desligado: showApps abre a App Grid de verdade.
    Main.overview.showApps();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress);
    await sleep(300);
    check(Main.overview.visible && controls.dash.showAppsButton.checked && !startMenu()?.isOpen,
        'App Grid: desligado, a App Grid do GNOME abre');
    Main.overview.hide();
    await waitFor(() => !Main.overview.visible);
    await sleep(500);

    settings.set_boolean('start-menu-replace-grid', true);
    await sleep(300);
    check(own(Main.overview, 'show') && own(adjustment, 'ease'), 'App Grid: ligado, os dois pontos são interceptados');

    // 1) Main.overview.showApps() (o botão de apps da dock, por exemplo).
    Main.overview.showApps();
    await sleep(600);
    check(startMenu()?.isOpen && !Main.overview.visible, 'App Grid: showApps() abre o menu');
    startMenu().close();
    await sleep(400);

    // 2) Super+A com a Visão Geral fechada (o mesmo código do atalho).
    controls._toggleAppsPage();
    await sleep(600);
    check(startMenu()?.isOpen && !Main.overview.visible, 'App Grid: Super+A abre o menu');
    startMenu().close();
    await sleep(400);

    // 3) Um Super: a Visão Geral normal.
    global.display.emit('overlay-key');
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress);
    await sleep(300);
    check(Main.overview.visible && !startMenu()?.isOpen, 'App Grid: um Super ainda abre a Visão Geral');

    // 4) Com a Visão Geral aberta, o botão de grade do dash: fecha e abre o menu.
    controls.dash.showAppsButton.checked = true;
    await waitFor(() => startMenu()?.isOpen, 3000);
    await waitFor(() => !Main.overview.visible, 3000);
    await sleep(200);
    check(startMenu()?.isOpen && !Main.overview.visible && !controls.dash.showAppsButton.checked,
        'App Grid: botão de grade do dash fecha a Visão Geral e abre o menu');
    startMenu().close();
    await sleep(400);

    // 5) Super duas vezes (o 2º com a Visão Geral ainda abrindo).
    global.display.emit('overlay-key');
    await sleep(60);
    global.display.emit('overlay-key');
    const t0 = GLib.get_monotonic_time();
    await waitFor(() => startMenu()?.isOpen, 3000);
    const openedMs = (GLib.get_monotonic_time() - t0) / 1000;
    check(openedMs < 120, `App Grid: Super duas vezes — o menu começa a abrir junto com a saída da Visão Geral (${Math.round(openedMs)} ms)`);
    await waitFor(() => !Main.overview.visible, 3000);
    await sleep(200);
    const entry = startMenu()?.style?.entry;
    check(startMenu()?.isOpen && !Main.overview.visible, 'App Grid: Super duas vezes abre o menu');
    check(Boolean(entry) && global.stage.get_key_focus() === entry.clutter_text,
        'App Grid: depois que a Visão Geral sai, o teclado continua no menu');
    await screenshot('18-menu-duplo-super');
    startMenu().close();
    await sleep(400);

    // Desligar devolve tudo como era.
    settings.set_boolean('start-menu-replace-grid', false);
    await sleep(300);
    check(!own(Main.overview, 'show') && !own(adjustment, 'ease') &&
        Main.overview.show === originalShow && adjustment.ease === originalEase,
    'App Grid: desligar devolve as funções originais do GNOME');
    Main.overview.showApps();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress);
    await sleep(300);
    check(Main.overview.visible && controls.dash.showAppsButton.checked && !startMenu()?.isOpen,
        'App Grid: depois de desligar, a App Grid do GNOME volta');
    Main.overview.hide();
    await waitFor(() => !Main.overview.visible);
    await sleep(500);

    // Fica ligado para o teste de desativar a extensão conferir a limpeza.
    settings.set_boolean('start-menu-replace-grid', true);
    await sleep(300);
}


// ---------- Widget de música (wavebar-music-pill) ----------

const FAKE_PLAYER = `${GLib.get_user_data_dir()}/gnome-shell/extensions/${UUID}/tests/music/fake-player.js`;

/** Liga um player MPRIS de mentira (tests/music/fake-player.js). */
async function startFakePlayer(name, ...extra) {
    const proc = Gio.Subprocess.new(['gjs', '-m', FAKE_PLAYER, '--name', name, ...extra],
        Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
    await sleep(1200);
    return proc;
}

const itemKeys = dock => dock.getItems().map(item => item.key);
const musicItem = () => manager()._docks[0]?.findItem('music');
const current = () => manager().music?.current ?? null;

/** Letra sincronizada de mentira no cache (sem depender da internet). */
async function seedLyrics(track, data = null) {
    const {LyricsClient} = await import(`../${UUID}/lib/music/lyrics.js`);
    const key = LyricsClient.keyFor(track);
    const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'orla-dock', 'music', 'lyrics']);
    GLib.mkdir_with_parents(dir, 0o755);
    const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1);
    // 11 linhas, uma a cada 2 s, e uma pausa instrumental (linha vazia) aos 22 s.
    const lines = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20].map((t, i) => ({time: t * 1e6, text: `Linha ${i + 1}`}));
    lines.push({time: 22e6, text: ''}, {time: 40e6, text: 'Depois da pausa'});
    GLib.file_set_contents(`${dir}/${hash}.json`, JSON.stringify(data ?? {kind: 'synced', lines, time: Math.floor(Date.now() / 1000)}));
}

/** Pula no player "por fora" (como no app do Spotify): sem passar pela Orla. */
function silentSeek(busName, seconds) {
    const player = manager().music.players.find(p => p.busName === busName);
    Gio.DBus.session.call(busName, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player', 'SetPosition',
        new GLib.Variant('(ox)', [player.metadata.trackId, seconds * 1e6]), null, Gio.DBusCallFlags.NONE, -1, null, null);
}

async function testMusic(settings) {
    const K = 'wavebar-music-pill-';
    settings.set_string('bar-style', 'dock');
    settings.set_string('position', 'bottom');
    Main.overview.hide();
    await sleep(1500);
    const dock = () => manager()._docks[0];
    const before = itemKeys(dock());

    // 1) Desligado: nada do widget existe.
    check(!manager().music && !itemKeys(dock()).some(k => k.includes('music')),
        'música: desligado, a dock fica como era (sem widget, separadores ou serviço)');

    // 2) Ligado sem player: oculto; "mostrar mesmo sem player" mostra.
    settings.set_boolean(`${K}enabled`, true);
    await sleep(800);
    check(Boolean(manager().music) && !musicItem(), 'música: ligado sem player, o widget fica oculto');
    settings.set_boolean(`${K}show-without-player`, true);
    await sleep(800);
    check(Boolean(musicItem()), 'música: "mostrar mesmo sem player" mostra o item discreto');
    settings.reset(`${K}show-without-player`);
    await sleep(800);

    // 3) Com um player: aparece entre o botão de apps e o primeiro fixado.
    const a = await startFakePlayer('orla_fake_a', '--title', 'Canção Teste', '--artist', 'Banda Teste',
        '--album', 'Disco', '--length', '200', '--silent-seek');
    await waitFor(() => Boolean(musicItem()), 4000);
    await sleep(800);
    let keys = itemKeys(dock());
    const at = keys.indexOf('music');
    check(at === 0 && keys[1] === 'sep:music-a' && keys[2] === 'show-apps',
        `música: widget no lado esquerdo, ao lado do botão de apps, com divisória (${keys.slice(0, 5).join(', ')})`);
    check(!keys.some((k, i) => k.startsWith('sep:') && keys[i + 1]?.startsWith('sep:')), 'música: sem separador duplicado');
    await screenshot('30-musica-compacto');

    // Separadores ligam/desligam.
    settings.set_boolean(`${K}separators`, false);
    await sleep(700);
    keys = itemKeys(dock());
    check(!keys.some(k => k.startsWith('sep:music')), 'música: separadores desligados somem');
    settings.reset(`${K}separators`);
    await sleep(700);

    // 4) Compacto = um ícone; expandido = mais largo, com o título.
    let item = musicItem();
    let g = dock().geometry;
    check(Math.abs(item.cellLength(g) - g.cellLength) < 1, 'música: compacto tem o tamanho de um ícone');
    settings.set_string(`${K}mode`, 'expanded');
    await sleep(900);
    check(item.cellLength(g) > g.cellLength * 2, `música: expandido fica mais largo (${Math.round(item.cellLength(g))} px)`);
    check(item._title.text === 'Canção Teste' && item._artist.text === 'Banda Teste',
        `música: título em cima e artista embaixo (${item._title.text} / ${item._artist.text})`);
    await screenshot('31-musica-expandido');

    // 5) Botões de controle.
    settings.set_boolean(`${K}controls`, true);
    await sleep(900);
    check(item._controls.visible && item._prev.reactive && item._next.reactive, 'música: botões aparecem no expandido');
    await screenshot('32-musica-botoes');

    // 6) Cliques: esquerdo nada; meio tocar/pausar; direito abre/fecha o card.
    const mouse = new VirtualPointer();
    const [cx, cy] = centerOf(item._details);
    const statusBefore = current()?.status;
    await mouse.click(cx, cy, Clutter.BUTTON_PRIMARY);
    await sleep(700);
    check(current()?.status === statusBefore && !manager()._musicCard?.isOpen, 'música: clique esquerdo não faz nada');
    await mouse.click(cx, cy, Clutter.BUTTON_MIDDLE);
    await sleep(900);
    check(current()?.status === 'Paused', `música: clique do meio pausa (${current()?.status})`);
    await sleep(300);
    check(item._pill.has_style_class_name('wavebar-music-pill-paused'), 'música: pausado fica apagado');
    await mouse.click(cx, cy, Clutter.BUTTON_MIDDLE);
    await sleep(900);
    check(current()?.status === 'Playing', 'música: clique do meio volta a tocar');

    // Botão "próxima" do widget (não abre o card).
    let nextClicked = false;
    const nextId = item._next.connect('clicked', () => {
        nextClicked = true;
    });
    const [nx, ny] = centerOf(item._next);
    await mouse.moveAndSettle(nx, ny);
    await sleep(300);
    const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, nx, ny);
    log('INFO', `sob o ponteiro: ${picked?.constructor?.name} ${picked?.style_class ?? ''} (botão: ${item._next.style_class}, reactive ${item._next.reactive}, mapped ${item._next.mapped})`);
    await mouse.click(nx, ny);
    await sleep(300);
    log('INFO', `botão próxima recebeu o clique: ${nextClicked}`);
    item._next.disconnect(nextId);
    await sleep(1000);
    check(current()?.metadata.title.endsWith(' 2') && !manager()._musicCard?.isOpen,
        `música: botão próxima funciona sem abrir o card (${current()?.metadata.title})`);
    await mouse.click(...centerOf(item._prev));
    await sleep(1000);

    // Rodinha = volume.
    const volume = current()?.volume;
    await mouse.scroll(cx, cy, Clutter.ScrollDirection.UP);
    await sleep(800);
    check(current()?.volume > volume, `música: rodinha aumenta o volume (${volume} → ${current()?.volume})`);

    await mouse.click(cx, cy, Clutter.BUTTON_SECONDARY);
    await sleep(800);
    const card = manager()._musicCard;
    check(Boolean(card?.isOpen), 'música: clique direito abre o card');
    await screenshot('33-musica-card');
    await mouse.click(...centerOf(item), Clutter.BUTTON_SECONDARY);
    await sleep(800);
    check(!card.isOpen, 'música: clique direito de novo fecha o card');

    // 6b) Card: aleatório, repetir e volume.
    await mouse.click(...centerOf(item), Clutter.BUTTON_SECONDARY);
    await sleep(800);
    check(card._shuffle.reactive && card._repeat.reactive, 'card: aleatório e repetir disponíveis');
    await mouse.click(...centerOf(card._shuffle));
    await sleep(700);
    check(current().shuffle === true && card._shuffle.has_style_pseudo_class('checked'),
        'card: aleatório liga (e fica destacado)');
    await mouse.click(...centerOf(card._repeat));
    await sleep(700);
    const loop1 = current().loopStatus;
    await mouse.click(...centerOf(card._repeat));
    await sleep(700);
    const loop2 = current().loopStatus;
    check(loop1 === 'Playlist' && loop2 === 'Track' && card._repeat.child.icon_name.includes('repeat-song'),
        `card: repetir alterna lista → música (${loop1} → ${loop2})`);
    await mouse.click(...centerOf(card._repeat));
    await sleep(700);
    check(current().loopStatus === 'None' && !card._repeat.has_style_pseudo_class('checked'), 'card: repetir desliga');
    const vol = card._volume;
    check(vol.visible && manager().music.volume.mode === 'mpris', `card: barra de volume (modo ${manager().music.volume.mode})`);
    await screenshot('38-card-volume');
    const [bx, by] = vol.bar.get_transformed_position();
    await mouse.click(bx + 8 + (vol.bar.width - 16) * 0.25, by + vol.bar.height / 2);
    await sleep(800);
    check(Math.abs(current().volume - 0.25) < 0.05, `card: clicar na barra muda o volume (${current().volume.toFixed(2)})`);
    current().setVolume(0.8);
    await sleep(800);
    check(Math.abs(vol.bar.value - 0.8) < 0.02 && vol.muteButton.child.icon_name.includes('high'),
        `card: volume mudado por fora aparece na hora (${vol.bar.value.toFixed(2)})`);
    await mouse.click(...centerOf(vol.muteButton));
    await sleep(700);
    check(current().volume < 0.01 && vol.muteButton.child.icon_name.includes('muted'), 'card: o alto-falante silencia');
    await mouse.click(...centerOf(vol.muteButton));
    await sleep(700);
    check(Math.abs(current().volume - 0.8) < 0.02, `card: e volta ao volume de antes (${current().volume.toFixed(2)})`);
    await mouse.click(...centerOf(item), Clutter.BUTTON_SECONDARY);
    await sleep(700);

    // A dock foi recriada (lado mudou): o widget é outro.
    item = musicItem();
    g = dock().geometry;

    // 7) Letra em tempo real (cache semeado: sem internet).
    await seedLyrics({title: 'Canção Teste', artists: ['Banda Teste'], album: 'Disco', length: 200e6});
    current().setPosition(0);
    await sleep(300);
    settings.set_boolean(`${K}lyrics`, true);
    await sleep(1500);
    const line1 = item._lyric.text;
    check(item._lyric.visible && /^Linha \d+$/.test(line1), `música: letra aparece abaixo do título (${line1})`);
    await sleep(2300);
    const line2 = item._lyric.text;
    check(line2 !== line1, `música: a letra avança com a música (${line1} → ${line2})`);
    await screenshot('34-musica-letra');
    current().pause();
    await sleep(800);
    check(item._lyrics._timer === 0, 'música: pausado, nenhum timer de letra');
    current().setPosition(15.2e6);
    await sleep(1200);
    check(item._lyric.text === 'Linha 8', `música: pular na música ressincroniza a letra (${item._lyric.text})`);
    current().play();
    await sleep(600);

    // Pulo feito "no app" (sem Seeked, como no Spotify): a letra se acerta
    // sozinha na próxima releitura da posição (até 2,5 s).
    silentSeek('org.mpris.MediaPlayer2.orla_fake_a', 15.0);
    await sleep(3300);
    const afterJump = Number(/Linha (\d+)/.exec(item._lyric.text)?.[1] ?? 0);
    check(afterJump >= 9 && afterJump <= 11, `letra: pulo sem Seeked (Spotify) é detectado (${item._lyric.text})`);
    current().setPosition(22.4e6);
    await sleep(900);
    check(item._lyric.text === '♪', `letra: pausa instrumental mostra ♪ (${item._lyric.text})`);
    current().pause();
    await sleep(900);
    const frozen = item._lyric.text;
    await sleep(1500);
    check(item._lyric.text === frozen && item._lyric.opacity > 200, 'letra: pausado, a linha congela');
    current().play();
    await sleep(500);
    current().next();
    await sleep(120);
    check(item._lyricText === null, 'letra: ao trocar de música, a anterior some na hora');
    await sleep(2500);
    check(!item._lyric.visible || item._lyric.opacity < 10 || item._lyricText === null,
        `letra: música sem letra mostra o artista (${item._artist.text})`);
    current().previous();
    await sleep(1500);

    // Título com "(with …)" e "feat." é limpo para a busca.
    const {cleanTitle} = await import(`../${UUID}/lib/music/lrc.js`);
    check(cleanTitle('Ice Cream (with Meek Mill, YG & Snoop Dogg)') === 'Ice Cream' &&
        cleanTitle('Free (feat. Bruno Mars) - Radio Edit') === 'Free' && cleanTitle('Song - Remastered 2011') === 'Song',
    'letra: título limpo para a busca ("(with …)", "feat.", "- Remastered")');

    // 7b) Contorno de progresso, cor da capa e anterior/próxima no hover.
    settings.set_boolean(`${K}controls`, false);
    settings.set_boolean(`${K}lyrics`, false);
    await mouse.moveAndSettle(5, 5);
    await sleep(1200);
    const ring = item._ring;
    const frac = current().position / current().metadata.length;
    check(ring.visible && Math.abs(ring.progress - frac) < 0.02,
        `música: o contorno mostra o progresso (${ring.progress.toFixed(3)} ≈ ${frac.toFixed(3)})`);
    const red = ring.color;
    check(red[0] > red[1] + 0.15 && red[0] > red[2] + 0.15,
        `música: o contorno pega a cor da capa (${red.map(v => v.toFixed(2)).join(', ')})`);
    check(item._prev.width < 1 && item._next.width < 1 && item._play.width > 0,
        'música: sem o mouse, só o tocar/pausar');
    const wide = item.cellLength(g);
    await mouse.moveAndSettle(...centerOf(item._details));
    await sleep(500);
    check(item._prev.width > 1 && item._next.opacity > 200, 'música: com o mouse em cima, anterior e próxima aparecem');
    check(Math.abs(item.cellLength(g) - wide) < 1, 'música: os botões entram sem mudar a largura da pílula');
    await screenshot('36-musica-hover');
    await mouse.moveAndSettle(5, 5);
    await sleep(500);
    check(item._prev.width < 1, 'música: ao tirar o mouse, anterior e próxima somem');
    await screenshot('37-musica-contorno');

    current().setPosition(current().metadata.length * 0.5);
    await sleep(700);
    check(Math.abs(ring.progress - 0.5) < 0.03, `música: pular na música leva o contorno até lá (${ring.progress.toFixed(3)})`);
    current().pause();
    await sleep(700);
    check(!item._ringTimer.active, 'música: pausado, o contorno não tem timer');
    current().play();
    await sleep(700);
    check(item._ringTimer.active, 'música: tocando, o timer leve do contorno volta');

    settings.set_boolean(`${K}dynamic-color`, false);
    await sleep(1300);
    const plain = ring.color;
    check(plain.some((v, i) => Math.abs(v - red[i]) > 0.08), 'música: sem a cor dinâmica, volta a cor de destaque da dock');
    settings.reset(`${K}dynamic-color`);
    await sleep(1300);
    settings.set_boolean(`${K}progress`, false);
    await sleep(400);
    check(!ring.visible && !item._ringTimer.active, 'música: contorno desligado some (sem timer)');
    settings.reset(`${K}progress`);
    await sleep(400);

    // 7c) Título longo: parado, do início, com reticências; rola só com o mouse.
    const longP = await startFakePlayer('orla_fake_long', '--long', '--artist', 'Artista Longo');
    await sleep(1500);
    await mouse.moveAndSettle(5, 5);
    await sleep(900);
    check(current()?.busName.endsWith('orla_fake_long') && item._hadj.value === 0 &&
        !item._titleView.visible && item._titleStatic.clutter_text.ellipsize !== 0 && item._titleStatic.text.startsWith('Uma música'),
    `título longo: parado, começa do início, com reticências (${item._titleStatic.text.slice(0, 20)}…)`);
    await screenshot('41-titulo-longo');
    await mouse.moveAndSettle(...centerOf(item._details));
    await sleep(3800);
    log('INFO', `marquee: hover=${item.hover} estado=${item._state} on=${item._marqueeOn} ok=${item._marqueeOk()} ` +
        `largura=${item._title.get_preferred_width(-1)[1]} vista=${item._titleStatic.width} ` +
        `adj=${item._hadj.upper}/${item._hadj.page_size} animando=${item._timeline?.is_playing()} scroll=${item._scrollTitle}`);
    check(item._hadj.value > 5, `título longo: com o mouse em cima, rola (${Math.round(item._hadj.value)} px)`);
    await mouse.moveAndSettle(5, 5);
    await sleep(900);
    check(item._hadj.value < 1 && !item._titleView.visible && item._titleStatic.opacity === 255, 'título longo: ao sair, volta ao início');
    longP.force_exit();
    await sleep(1800);

    // 7d) Posição do widget: no fim, ao lado da Lixeira (o MESMO item desliza).
    settings.set_string(`${K}position`, 'end');
    await sleep(1300);
    keys = itemKeys(dock());
    const endAt = keys.indexOf('music');
    check(keys[endAt - 1] === 'sep:music-a' && keys[endAt - 2] === 'trash' && dock().findItem('music') === item,
        `posição: no fim, com divisória entre a Lixeira e o widget (${keys.slice(-3).join(', ')})`);
    await screenshot('40-musica-fim');
    await mouse.click(...centerOf(item), Clutter.BUTTON_SECONDARY);
    await sleep(900);
    const cardActor = manager()._musicCard._card;
    const barY = dock().backgroundActor.get_transformed_position()[1];
    const [cardX, cardY] = cardActor.get_transformed_position();
    check(cardY + cardActor.height <= barY - 2, `card: inteiro acima da dock (fim ${Math.round(cardY + cardActor.height)} < ${Math.round(barY)})`);
    const mon = dock().monitor;
    const itemCx = centerOf(item)[0] - item.translation_x;
    check(Math.abs(cardX + cardActor.width / 2 - itemCx) < 4 || cardX + cardActor.width >= mon.x + mon.width - 20,
        'card: alinhado ao widget (sem sair da tela)');
    // O card cresce (letra aparece): continua inteiro acima da dock.
    settings.set_boolean(`${K}lyrics`, true);
    await sleep(2200);
    const [, cardY2] = cardActor.get_transformed_position();
    check(cardActor.height > 0 && cardY2 + cardActor.height <= barY - 2,
        `card: ao crescer, continua inteiro acima da dock (fim ${Math.round(cardY2 + cardActor.height)})`);
    await screenshot('42-card-fim');
    await mouse.click(5, 5);
    await sleep(700);
    settings.set_boolean(`${K}lyrics`, false);
    settings.reset(`${K}position`);
    await sleep(1300);
    check(itemKeys(dock()).indexOf('music') === 0, 'posição: de volta ao lado esquerdo');

    // 8) Dois players: o card alterna entre eles.
    const b = await startFakePlayer('orla_fake_b', '--title', 'Outra', '--artist', 'Outro', '--no-prev', '--no-next', '--no-art',
        '--paused', '--length', '0', '--no-volume', '--no-loop');
    await sleep(1000);
    check(manager().music.players.length === 2, 'música: dois players ao mesmo tempo');
    manager().music.manager.selectPlayer(manager().music.players.find(p => p.metadata.title === 'Outra'));
    await sleep(800);
    check(!item._prev.reactive && !item._next.reactive, 'música: sem anterior/próxima no player, botões desabilitados');
    check(item.has_style_class_name('wavebar-music-pill-idle') === false && item._cover.has_style_class_name('wavebar-music-pill-no-cover'),
        'música: faixa sem capa mostra a nota musical');
    check(!item._ring.visible, 'música: sem duração (ao vivo), o contorno fica escondido');
    await mouse.click(...centerOf(item), Clutter.BUTTON_SECONDARY);
    await sleep(800);
    const cardB = manager()._musicCard;
    check(cardB.isOpen && !cardB._shuffle.reactive && !cardB._repeat.reactive && cardB._shuffle.visible,
        'card: player sem aleatório/repetir, botões esmaecidos (não somem)');
    check(!cardB._volume.bar.reactive && manager().music.volume.mode === 'none',
        'card: player sem volume (e sem áudio), barra esmaecida');
    await mouse.click(...centerOf(item), Clutter.BUTTON_SECONDARY);
    await sleep(600);
    b.force_exit();
    await sleep(1500);
    check(manager().music.players.length === 1, 'música: player fechado sai da lista');

    // 9) Troca rápida de faixas.
    for (let i = 0; i < 5; i++)
        current()?.next();
    await sleep(1500);
    check(/Canção Teste \d/.test(item._title.text), `música: troca rápida de faixas termina na certa (${item._title.text})`);

    // 10) Dock lateral.
    settings.set_string('position', 'left');
    await sleep(1800);
    const side = musicItem();
    check(Boolean(side) && side._pill.orientation === Clutter.Orientation.VERTICAL, 'música: na dock lateral o widget fica em coluna');
    await screenshot('35-musica-lateral');
    settings.set_string('position', 'bottom');
    await sleep(1800);

    // 11) Player fechado com o widget expandido.
    a.force_exit();
    await sleep(2000);
    check(!musicItem(), 'música: sem player, o widget some');

    // 12) Liga/desliga várias vezes: nada sobra.
    for (let i = 0; i < 5; i++) {
        settings.set_boolean(`${K}enabled`, false);
        await sleep(150);
        settings.set_boolean(`${K}enabled`, true);
        await sleep(150);
    }
    settings.set_boolean(`${K}enabled`, false);
    await sleep(1200);
    check(!manager().music && !itemKeys(manager()._docks[0]).some(k => k.includes('music')),
        'música: ligar e desligar várias vezes não deixa nada para trás');
    check(JSON.stringify(itemKeys(manager()._docks[0])) === JSON.stringify(before),
        'música: desligado, a dock volta exatamente como era');
    for (const k of ['mode', 'controls', 'lyrics', 'enabled'])
        settings.reset(`${K}${k}`);
    settings.reset('bar-style');
    settings.reset('position');
    await sleep(1200);
}

// ---------- Vidro ----------

async function testGlass(settings) {
    Main.overview.hide();
    settings.set_boolean('blur-enabled', true);
    await sleep(1500);
    const effect = manager()._docks[0]._blurEffect;
    check(effect.enabled && !effect._neutral, 'vidro: o efeito liga com o material da Orla');
    await screenshot('08-vidro');
    // Cada parte do material pode ser ligada sozinha sem erro de shader.
    for (const key of ['blur-refraction', 'blur-dispersion', 'blur-sheen', 'blur-grain', 'blur-adaptive'])
        settings.set_double(key, 1.0);
    settings.set_double('blur-brightness', 1.0);
    await sleep(800);
    await screenshot('09-vidro-maximo');
    for (const key of ['blur-refraction', 'blur-dispersion', 'blur-sheen', 'blur-grain', 'blur-adaptive',
        'blur-brightness'])
        settings.reset(key);
    // Fundo estático cheio de detalhes: aqui dá para ver a refração.
    settings.set_string('blur-mode', 'static');
    settings.set_string('blur-static-preset', 'cyberpunk');
    settings.set_double('blur-intensity', 6);
    if (GLib.getenv('ORLA_TEST_IMAGE')) {
        settings.set_string('blur-static-source', 'custom');
        settings.set_string('blur-custom-photo', GLib.getenv('ORLA_TEST_IMAGE'));
        settings.set_double('blur-adaptive', 0);
        settings.set_double('blur-tint-opacity', 0);
        settings.set_double('blur-intensity', 1);
        settings.set_double('blur-refraction', 1);
        settings.set_double('blur-dispersion', 1);
    }
    await sleep(1200);
    await screenshot('09b-vidro-estatico');
    settings.set_double('blur-refraction', 0);
    settings.set_double('blur-dispersion', 0);
    await sleep(800);
    await screenshot('09c-vidro-estatico-sem-refracao');
    for (const key of ['blur-mode', 'blur-static-preset', 'blur-intensity', 'blur-refraction', 'blur-dispersion',
        'blur-static-source', 'blur-custom-photo', 'blur-adaptive', 'blur-tint-opacity'])
        settings.reset(key);
    settings.set_string('bar-style', 'taskbar');
    await sleep(1500);
    await screenshot('10-vidro-barra');
    settings.reset('bar-style');
    settings.reset('blur-enabled');
    await sleep(1000);
}

// ---------- Contador de notificações (bolinha no ícone) ----------

async function testNotificationBadges() {
    const counter = manager().notificationCounter;
    const app = Shell.AppSystem.get_default().lookup_app('org.gnome.TextEditor.desktop');
    if (!app) {
        log('INFO', 'Editor de Texto não instalado; pulando o contador de notificações');
        return;
    }
    const id = app.get_id();
    const before = counter.count(id);
    const source = new MessageTray.Source({
        title: app.get_name(),
        policy: MessageTray.NotificationPolicy.newForApp(app),
    });
    Main.messageTray.add(source);
    const notes = [1, 2].map(n => new MessageTray.Notification({source, title: `Teste ${n}`, body: 'contador'}));
    notes.forEach(note => source.addNotification(note));
    await sleep(500);
    check(counter.count(id) === before + 2, `contador: duas notificações do app contam 2 (${counter.count(id)})`);
    notes[0].destroy();
    await sleep(500);
    check(counter.count(id) === before + 1, `contador: dispensar uma baixa para 1 (${counter.count(id)})`);
    source.destroy();
    await sleep(500);
    check(counter.count(id) === before, `contador: sem a fonte, volta a ${before} (${counter.count(id)})`);
}

// ---------- Barra do GNOME embaixo com a dock em cima ----------

async function testPanelMover(settings, win) {
    const box = Main.layoutManager.panelBox;
    const monitor = Main.layoutManager.primaryMonitor;
    const panelTop = () => box.get_transformed_position()[1];
    const atBottom = () => Math.abs(panelTop() - (monitor.y + monitor.height - box.height)) < 1;
    const atTop = () => Math.abs(panelTop() - monitor.y) < 1 && box.translation_y === 0;
    const arrowOf = name => Main.panel.statusArea[name]?.menu?._boxPointer?._userArrowSide;
    Main.overview.hide();
    settings.set_enum('position', 1);   // Superior
    await sleep(2500);
    const dock = () => manager()._docks[0];

    check(atBottom(), `barra embaixo: a barra desce para a borda de baixo (y=${panelTop()})`);
    check(Main.panel.has_style_class_name('orla-panel-bottom'), 'barra embaixo: a classe orla-panel-bottom é aplicada');
    check(Math.abs(dock().dockRect.y - monitor.y) < 1, `barra embaixo: a dock usa a borda de cima de verdade (y=${dock().dockRect.y})`);
    check(arrowOf('dateMenu') === St.Side.BOTTOM && arrowOf('quickSettings') === St.Side.BOTTOM,
        'barra embaixo: calendário e configurações rápidas abrem para cima');

    const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
    check(area.y + area.height <= panelTop() + 1 && area.y >= dock().dockRect.y + 1,
        `barra embaixo: a área livre fica entre a dock e a barra (${area.y}..${area.y + area.height})`);

    // Uma janela própria (as dos cenários anteriores podem ter sido fechadas).
    win = await openWindow();
    if (win) {
        Main.activateWindow(win);
        win.maximize();
        await sleep(1300);
        const r = win.get_frame_rect();
        check(r.y + r.height <= panelTop() + 1, `barra embaixo: janela maximizada para acima da barra (fim em ${r.y + r.height})`);
        await screenshot('16-barra-embaixo-maximizada');
        win.unmaximize();
        win.delete(global.get_current_time());
        await sleep(800);
    }

    // Menu de verdade: abre acima da barra.
    const quick = Main.panel.statusArea.quickSettings;
    quick.menu.open();
    await sleep(600);
    const [, menuY] = quick.menu.actor.get_transformed_position();
    check(menuY + quick.menu.actor.height <= panelTop() + 1, 'barra embaixo: o menu das configurações rápidas abre acima da barra');
    await screenshot('17-barra-embaixo-menu');
    quick.menu.close();
    await sleep(400);

    // Indicador acrescentado depois (como o de outra extensão).
    const late = new PanelMenu.Button(0.5, 'Tarde');
    late.add_child(new St.Icon({icon_name: 'starred-symbolic', style_class: 'system-status-icon'}));
    Main.panel.addToStatusArea('orla-test-late', late);
    await sleep(500);
    check(late.menu._boxPointer._userArrowSide === St.Side.BOTTOM, 'barra embaixo: indicador novo também abre para cima');

    // Aviso de notificação: abaixo da dock.
    Main.notify('Orla', 'Aviso com a dock em cima');
    await sleep(1500);
    const banner = Main.messageTray._bannerBin;
    const [, by] = banner.get_transformed_position();
    check(banner.height > 0 && by >= dock().dockRect.y + dock().geometry.thickness - 1,
        `barra embaixo: o aviso aparece abaixo da dock (y=${Math.round(by)})`);
    await screenshot('18-barra-embaixo-aviso');
    Main.messageTray._hideNotification?.(false);
    await sleep(800);

    // Visão geral e canto ativo.
    Main.overview.show();
    await sleep(1200);
    check(Main.overview.visible && atBottom(), 'barra embaixo: a visão geral abre com a barra embaixo');
    await screenshot('19-barra-embaixo-visao-geral');
    Main.overview.hide();
    await sleep(1000);
    const corner = Main.layoutManager.hotCorners.find(Boolean);
    check(Boolean(corner) && corner._x === monitor.x && corner._y === monitor.y,
        'barra embaixo: o canto ativo continua no canto de cima à esquerda');

    // Bloquear e desbloquear.
    Main.sessionMode.pushMode('unlock-dialog');
    await sleep(1200);
    check(atTop() && !Main.panel.has_style_class_name('orla-panel-bottom'), 'barra embaixo: na tela bloqueada a barra volta ao topo');
    Main.sessionMode.popMode('unlock-dialog');
    await sleep(1500);
    check(atBottom(), 'barra embaixo: ao desbloquear, a barra volta para baixo');

    // Trocar a posição várias vezes, rápido.
    for (const pos of [0, 1, 0, 1, 2, 1, 0, 1])
        settings.set_enum('position', pos);
    await sleep(2500);
    check(atBottom() && arrowOf('dateMenu') === St.Side.BOTTOM, 'barra embaixo: trocas rápidas terminam no lugar certo');

    // Desligar a opção: a barra sobe e a dock desce para baixo dela.
    settings.set_boolean('panel-to-bottom', false);
    await sleep(1500);
    check(atTop() && Math.abs(dock().dockRect.y - (monitor.y + box.height)) < 1,
        'barra embaixo: com a opção desligada, a barra fica em cima e a dock logo abaixo');
    settings.reset('panel-to-bottom');
    await sleep(1500);

    // Desativar a extensão com a dock em cima: nada fica para trás.
    await Main.extensionManager.disableExtension(UUID);
    await sleep(800);
    check(atTop() && !Main.panel.has_style_class_name('orla-panel-bottom') && arrowOf('dateMenu') === St.Side.TOP &&
        late.menu._boxPointer._userArrowSide === St.Side.TOP && banner.translation_y === 0,
    'barra embaixo: desativar devolve a barra, os menus e os avisos como eram');
    await Main.extensionManager.enableExtension(UUID);
    await sleep(2000);
    check(atBottom(), 'barra embaixo: reativar com a dock em cima leva a barra para baixo de novo');

    // Volta para baixo: tudo no lugar original.
    settings.reset('position');
    await sleep(1800);
    check(atTop() && arrowOf('dateMenu') === St.Side.TOP, 'barra embaixo: dock embaixo de novo, barra no topo e menus como antes');
    late.destroy();
}

// ---------- Tela bloqueada ----------

/** No modo de bloqueio nada da Orla pode ficar na tela (regra do EGO). */
async function testLockScreen(settings) {
    settings.set_string('bar-style', 'taskbar');
    await sleep(1500);
    Main.sessionMode.pushMode('unlock-dialog');
    await sleep(1200);
    check(orlaActors() === 0, 'bloqueio: nenhuma dock na tela bloqueada');
    check(Main.layoutManager.panelBox.visible, 'bloqueio: a barra de cima do GNOME volta');
    Main.sessionMode.popMode('unlock-dialog');
    await sleep(1500);
    check(orlaActors() >= 1, 'bloqueio: ao desbloquear, a dock volta');
    settings.reset('bar-style');
    await sleep(1200);
}

// ---------- Arquivos recentes do Menu Iniciar ----------

async function testRecentFiles() {
    const data = manager()._docks[0];
    const file = Gio.File.new_for_path(`${OUT}/relatorio-recente.txt`);
    GLib.file_set_contents(file.get_path(), 'teste\n');
    const when = GLib.DateTime.new_now_utc().format_iso8601();
    const xbel = `<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0"><bookmark href="${file.get_uri()}" added="${when}" modified="${when}" visited="${when}"/></xbel>`;
    GLib.file_set_contents(GLib.build_filenamev([GLib.get_user_data_dir(), 'recently-used.xbel']), xbel);
    const {StartData} = await import('../orla-dock@viniciusbispo19/lib/start/data.js');
    const start = new StartData(orla().stateObj.getSettings(), manager().appTracker);
    const recent = await start.recentFiles(5);
    start.destroy();
    check(recent.some(entry => entry.name === 'relatorio-recente.txt'),
        `menu iniciar: "Continuar de onde parou" acha os arquivos recentes (${recent.map(e => e.name).join(', ')})`);
    void data;
}

async function testDisableEnable() {
    const adjustment = Main.overview._overview.controls._stateAdjustment;
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    await Main.extensionManager.disableExtension(UUID);
    await sleep(1000);
    check(orlaActors() === 0, 'desativar não deixa atores para trás');
    check(!own(Main.overview, 'show') && !own(adjustment, 'ease'),
        'desativar com o menu no lugar da App Grid devolve as funções do GNOME');
    Main.overview.showApps();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress);
    await sleep(300);
    check(Main.overview.visible && Main.overview._overview.controls.dash.showAppsButton.checked,
        'desativada a extensão, a App Grid do GNOME abre');
    Main.overview.hide();
    await waitFor(() => !Main.overview.visible);
    await sleep(500);
    await Main.extensionManager.enableExtension(UUID);
    await sleep(2000);
    check(orla()?.state === 1 && orlaActors() >= 1, 'reativar funciona');
    const fit = manager()?._docks[0]?.fitProblems() ?? ['sem dock'];
    check(fit.length === 0, `reativar: o vidro bate com o conteúdo${fit.length ? ` — ${fit.join('; ')}` : ''}`);
}

// ---------- O vidro acompanha a dock ----------

const displayConfig = (method, args) => new Promise((resolve, reject) => {
    Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
        'org.gnome.Mutter.DisplayConfig', method, args, null, Gio.DBusCallFlags.NONE, -1, null, (bus, res) => {
            try {
                resolve(bus.call_finish(res));
            } catch (e) {
                reject(e);
            }
        });
});

/** Troca a escala do monitor de teste; devolve a escala que valeu. */
async function setMonitorScale(wanted) {
    const [serial, monitors] = (await displayConfig('GetCurrentState', null)).recursiveUnpack();
    const [[connector], modes] = monitors[0];
    const mode = modes.find(m => m[6]['is-current']) ?? modes[0];
    const scale = mode[5].reduce((a, b) => Math.abs(b - wanted) < Math.abs(a - wanted) ? b : a);
    await displayConfig('ApplyMonitorsConfig', new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
        [serial, 1, [[0, 0, scale, 0, true, [[connector, mode[0], {}]]]], {}]));
    await sleep(2500);
    return scale;
}

/** Dois monitores lado a lado, cada um com a sua escala. */
async function setTwoScales(a, b) {
    const [serial, monitors] = (await displayConfig('GetCurrentState', null)).recursiveUnpack();
    let x = 0;
    const logical = monitors.map(([[connector], modes], i) => {
        const mode = modes.find(m => m[6]['is-current']) ?? modes[0];
        const scale = mode[5].reduce((p, q) => Math.abs(q - [a, b][i]) < Math.abs(p - [a, b][i]) ? q : p);
        const at = x;
        x += Math.round(mode[1] / scale);
        return [at, 0, scale, 0, i === 0, [[connector, mode[0], {}]]];
    });
    await displayConfig('ApplyMonitorsConfig', new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 1, logical, {}]));
    await sleep(3000);
    return logical.map(l => l[2].toFixed(2)).join(' + ');
}

async function testTwoMonitors(settings) {
    if (Main.layoutManager.monitors.length < 2)
        return;
    Main.overview.hide();
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-hot-corners', false);
    for (const key of ['blur-adaptive', 'blur-refraction', 'blur-dispersion', 'blur-sheen', 'blur-grain',
        'blur-border-glow', 'blur-tint-opacity', 'blur-brightness', 'background-opacity', 'border-opacity'])
        settings.set_double(key, 0);
    settings.set_double('blur-vibrancy', 1);
    settings.set_double('blur-intensity', 8);
    settings.set_boolean('blur-enabled', true);
    settings.set_boolean('multi-monitor', true);
    for (const [a, b] of [[1.5, 1], [1.3333, 2], [1, 1.25]]) {
        const scales = await setTwoScales(a, b);
        const pattern = patternActor();
        for (const size of [64, 100, 40]) {
            settings.set_int('icon-size', size);
            await sleep(1000);
            for (const dock of manager()._docks) {
                const problems = [...dock.fitProblems(), ...glassGeometry(dock), ...compareGlass(dock, await livePixels(dock))];
                check(problems.length === 0, `dois monitores: ${scales}, monitor ${dock.monitorIndex}, ícone ${size}` +
                    `${problems.length ? ` — ${problems.join('; ')}` : ''}`);
            }
        }
        pattern.destroy();
    }
    iface.reset('enable-hot-corners');
}

const tri = v => 255 - Math.abs(Math.round(v) % 510 - 255);

/** Um fundo conhecido: R = rampa em X, G = rampa em Y, B = xadrez de 2 px. */
function patternActor() {
    const {width, height} = global.stage;
    const data = new Uint8Array(width * height * 3);
    for (let y = 0, i = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            data[i++] = tri(x);
            data[i++] = tri(y * 2);
            data[i++] = (x >> 1) + (y >> 1) & 1 ? 255 : 0;
        }
    }
    const path = `${OUT}/padrao-${width}.png`;
    GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(data), GdkPixbuf.Colorspace.RGB, false, 8, width, height, width * 3)
        .savev(path, 'png', [], []);
    const actor = new St.Widget({width, height, style: `background-image: url("${path}"); background-size: 100% 100%;`});
    global.window_group.add_child(actor);
    return actor;
}

/**
 * Compara o vidro com o fundo conhecido, ponto a ponto, nas duas faixas sem
 * ícones (as bordas da dock). `pixel(x, y)` devolve [r, g, b] em
 * coordenadas do palco. Devolve a lista de problemas.
 */
function compareGlass(dock, pixel) {
    const bar = dock.backgroundActor;
    const [bx, by] = bar.get_transformed_position();
    const [bw, bh] = bar.get_transformed_size();
    const vertical = dock.axis.vertical;
    const length = vertical ? bh : bw;
    const inset = dock.settings.get_int('corner-radius') + 4;
    let sharp = 0, shifted = 0, total = 0, where = null;
    for (const side of [4, (vertical ? bw : bh) - 4]) {
        for (let m = inset; m < length - inset; m += 5) {
            const x = vertical ? bx + side : bx + m;
            const y = vertical ? by + m : by + side;
            if (x < 12 || y < 12 || x > global.stage.width - 12 || y > global.stage.height - 12)
                continue;
            const [r, g, b] = pixel(x, y);
            total++;
            const blurred = b > 75 && b < 180;
            // Perto das pontas da rampa o desfoque arredonda o pico.
            const near = (v, got) => tri(v) < 45 || tri(v) > 210 || Math.abs(tri(v) - got) < 22;
            // Na direção da espessura o desfoque repete a borda: só o eixo longo conta.
            const inPlace = vertical ? near(y * 2, g) : near(x, r);
            if (!blurred)
                sharp++;
            else if (!inPlace)
                shifted++;
            else
                continue;
            where ??= `${Math.round(m / length * 100)}% (${r},${g},${b})`;
        }
    }
    const problems = [];
    if (!total)
        problems.push('nada para comparar');
    // Um ponto ou outro pode cair num indicador ou separador.
    if (sharp > total * 0.04)
        problems.push(`sem vidro em ${Math.round(sharp / total * 100)}% (${where})`);
    if (shifted > total * 0.04)
        problems.push(`fora do lugar em ${Math.round(shifted / total * 100)}% (${where})`);
    return problems;
}

/** A geometria: o fundo cobre todos os itens e o vidro cobre o fundo. */
function glassGeometry(dock) {
    const problems = [];
    const g = dock.geometry;
    const bar = dock.backgroundActor;
    const rect = a => [...a.get_transformed_position(), ...a.get_transformed_size()];
    const [x, y, w, h] = rect(bar);
    const inside = (a, b) => a[0] >= b[0] - 1.5 && a[1] >= b[1] - 1.5 &&
        a[0] + a[2] <= b[0] + b[2] + 1.5 && a[1] + a[3] <= b[1] + b[3] + 1.5;
    for (const item of dock.getItems()) {
        if (item.growth === 1 && !inside(rect(item), [x, y, w, h]))
            problems.push(`item ${item.key} fora do fundo`);
    }
    // Todos os ícones na mesma linha: com indicador ou sem, antigos ou novos.
    for (const item of dock.getItems()) {
        if (!item._icon || item.growth !== 1 || Math.abs((item.waveScale ?? 1) - 1) > 0.01)
            continue;
        const [ix, iy] = item._iconBin.get_transformed_position();
        const cross = dock.axis.vertical ? ix - x : iy - y;
        if (Math.abs(cross - g.iconCross) > 1)
            problems.push(`ícone ${item.key} a ${cross.toFixed(1)} da borda, e não a ${g.iconCross}`);
    }
    if (!inside([x, y, w, h], rect(dock._background)))
        problems.push(`fundo [${[x, y, w, h].map(Math.round)}] fora do vidro [${rect(dock._background).map(Math.round)}]`);
    const thick = dock.axis.vertical ? w : h;
    if (Math.abs(thick - g.thickness) > 1)
        problems.push(`espessura ${thick} ≠ ${g.thickness}`);
    return problems;
}

async function capturePixels() {
    const path = `${OUT}/vidro-captura.png`;
    await screenshot('vidro-captura');
    const pix = GdkPixbuf.Pixbuf.new_from_file(path);
    const data = pix.get_pixels(), stride = pix.get_rowstride(), n = pix.get_n_channels();
    const scale = pix.get_width() / global.stage.width;
    return (x, y) => {
        const o = Math.floor(y * scale) * stride + Math.floor(x * scale) * n;
        return [data[o], data[o + 1], data[o + 2]];
    };
}

/** A textura que o vidro usou no último quadro DE VERDADE da tela. */
async function livePixels(dock) {
    const effect = dock._blurEffect;
    const [pw, ph, scale] = effect._lastSize;
    const path = `${OUT}/vidro-vivo.png`;
    // A captura de tela também pinta o efeito: força um quadro real antes.
    dock._background.queue_redraw();
    await sleep(120);
    const stream = Gio.File.new_for_path(path).replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Promise(resolve => Shell.Screenshot.composite_to_stream(
        effect._surfaces.glass.framebuffer.get_texture(), 0, 0, pw, ph, 1, null, 0, 0, 1, stream, (_o, res) => {
            Shell.Screenshot.composite_to_stream_finish(res);
            resolve();
        }));
    stream.close(null);
    const pix = GdkPixbuf.Pixbuf.new_from_file(path);
    const data = pix.get_pixels(), stride = pix.get_rowstride(), n = pix.get_n_channels();
    const [ox, oy] = dock._background.get_transformed_position();
    return (x, y) => {
        const o = Math.floor((y - oy) * scale) * stride + Math.floor((x - ox) * scale) * n;
        return [data[o] ?? 0, data[o + 1] ?? 0, data[o + 2] ?? 0];
    };
}

// ---------- A ampliação termina quando o ponteiro sai ----------

/**
 * Sai da dock por um caminho e mede, quadro a quadro: quanto tempo entre o
 * ponteiro sair (pela geometria, sem perguntar à dock) e a escala começar a
 * cair, até chegar a 1, e se algo deu um salto.
 */
async function measureExit(dock, pointer, {from, to, ms, during = null}) {
    const now = () => GLib.get_monotonic_time() / 1000;
    const move = (x, y) => pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    const items = dock.getItems().filter(i => i._iconBin);
    const peak = () => items.reduce((m, i) => Math.max(m, i.waveScale ?? 1), 1);
    const rect = () => {
        const [x, y] = dock._skin.get_transformed_position();
        const [w, h] = dock._skin.get_transformed_size();
        return [x, y, x + w, y + h];
    };
    const SLACK = 12;
    const outside = (x, y) => {
        const [x1, y1, x2, y2] = rect();
        if (x >= x1 - SLACK && x <= x2 + SLACK && y >= y1 - SLACK && y <= y2 + SLACK)
            return false;
        return !items.some(i => {
            const [ix, iy] = i._iconBin.get_transformed_position();
            const [iw, ih] = i._iconBin.get_transformed_size();
            return x >= ix - SLACK && x <= ix + iw + SLACK && y >= iy - SLACK && y <= iy + ih + SLACK;
        });
    };
    move(...from);
    await sleep(40);
    move(from[0] + 1, from[1]);
    await sleep(900);
    const top = peak();
    const frames = [];
    let exitAt = 0;
    const id = global.stage.connect('after-paint', () => {
        const [px, py] = global.get_pointer();
        const t = now();
        if (!exitAt && outside(px, py))
            exitAt = t;
        frames.push([t, ...items.map(i => i.waveScale ?? 1)]);
    });
    const t0 = now();
    for (;;) {
        const k = Math.min(1, (now() - t0) / ms);
        move(from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k);
        if (!exitAt) {
            const [px, py] = global.get_pointer();
            if (outside(px, py))
                exitAt = now();
        }
        if (k >= 1)
            break;
        await sleep(8);
    }
    during?.();
    // O mouse CONTINUA andando longe da dock (é como se usa um mouse).
    for (let i = 0; i < 90; i++) {
        move(to[0] + Math.sin(i) * 6, to[1] + Math.cos(i) * 3);
        await sleep(10);
    }
    global.stage.disconnect(id);
    const max = f => Math.max(...f.slice(1));
    let startAt = 0, endAt = 0, jump = 0, waited = 0;
    const atExit = frames.filter(f => f[0] <= exitAt).at(-1);
    let last = atExit ? max(atExit) : top;
    for (const f of frames.filter(x => x[0] > exitAt)) {
        if (!startAt && max(f) < last - 0.002)
            startAt = f[0];
        else if (!startAt)
            waited++;       // quadros desenhados sem reação
        if (!startAt)
            last = Math.max(last, max(f));
        if (!endAt && max(f) <= 1.001)
            endAt = f[0];
    }
    for (let i = 1; i < frames.length; i++) {
        for (let k = 1; k < frames[i].length; k++)
            jump = Math.max(jump, Math.abs(frames[i][k] - frames[i - 1][k]) / Math.max(1, (frames[i][0] - frames[i - 1][0]) / 16.7));
    }
    return {
        top, waited, exit: exitAt > 0,
        start: startAt ? startAt - exitAt : last <= 1.002 ? 0 : Infinity,
        end: endAt ? endAt - exitAt : last <= 1.002 ? 0 : Infinity,
        jump: jump / Math.max(0.01, top - 1), final: peak(),
    };
}

async function testMagnifierExit(settings, {positions = ['bottom', 'left', 'right', 'top'], sizes = [32, 64, 96], scales = null} = {}) {
    Main.overview.hide();
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-hot-corners', false);
    const favorites = global.settings.get_strv('favorite-apps');
    const pointer = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const dock = () => manager()._docks[0];
    const run = async (what, options) => {
        const r = await measureExit(dock(), pointer, options);
        const text = `começa em ${r.start.toFixed(0)} ms, termina em ${r.end.toFixed(0)} ms, maior passo ${(r.jump * 100).toFixed(0)}%, pico ${r.top.toFixed(2)}, final ${r.final.toFixed(3)}`;
        // Reage no primeiro quadro desenhado depois de sair (o `waited` de 1
        // é o quadro em que o ponteiro saiu depois de o relógio ter lido).
        check(r.top > 1.2 && r.exit && r.start <= 24 && r.waited <= 1 && r.end < 700 && r.jump < 0.45 && Math.abs(r.final - 1) < 0.001,
            `ampliação: ${what} (${text})`);
    };
    const spots = () => {
        const [x, y] = dock()._skin.get_transformed_position();
        const [w, h] = dock()._skin.get_transformed_size();
        const v = dock().axis.vertical;
        const g = dock().geometry;
        const at = f => v ? [x + w / 2, y + h * f] : [x + w * f, y + h / 2];
        // No meio do primeiro e do último ícone.
        const e = (g.endPadding + g.iconSize / 2) / (v ? h : w);
        return {x, y, w, h, v, first: at(e), middle: at(0.5), last: at(1 - e)};
    };
    for (const wanted of scales ?? [null]) {
    let label = '';
    if (wanted !== null)
        label = `escala ${(await setMonitorScale(wanted)).toFixed(2)}, `;
    for (const position of positions) {
        for (const size of position === 'bottom' ? sizes : [56]) {
            settings.set_string('position', position);
            settings.set_int('icon-size', size);
            await sleep(1500);
            const s = spots();
            const far = 260;
            const W = global.stage.width - 2, H = global.stage.height - 2;
            const clamp = ([x, y]) => [Math.max(1, Math.min(W, x)), Math.max(1, Math.min(H, y))];
            const paths = s.v ? [
                ['pelo fim', s.last, [s.last[0], s.y + s.h + far]],
                ['pelo começo', s.first, [s.first[0], s.y - far]],
                ['pela esquerda', s.middle, [s.x - far, s.middle[1]]],
                ['pela direita', s.middle, [s.x + s.w + far, s.middle[1]]],
            ] : [
                ['pela direita da lixeira', s.last, [s.x + s.w + far, s.last[1]]],
                ['pela esquerda dos aplicativos', s.first, [s.x - far, s.first[1]]],
                ['por cima', s.middle, [s.middle[0], s.y - far]],
                ['por baixo', s.last, [s.last[0], s.y + s.h + far]],
                ['na diagonal', s.last, [s.x + s.w + far, s.y - far]],
            ];
            for (const [name, from, to] of paths) {
                const end = clamp(to);
                // Sem espaço daquele lado da tela, não há como sair por ali.
                const gap = Math.max(s.x - end[0], end[0] - s.x - s.w, s.y - end[1], end[1] - s.y - s.h);
                if (gap < 16)
                    continue;
                for (const [speed, ms] of [['rápido', 24], ['normal', 160], ['devagar', 700]])
                    await run(`${label}${position} ${size}, ${name}, ${speed}`, {from, to: end, ms});
            }
        }
    }
    }
    if (scales)
        await setMonitorScale(1);
    settings.set_string('position', 'bottom');
    settings.set_int('icon-size', 64);
    await sleep(1500);
    const s = spots();
    const away = [s.middle[0], s.y - 300];
    for (const style of ['fluid', 'domino', 'cylinder', 'magnetic', 'jelly', 'coverflow']) {
        settings.set_string('magnification-style', style);
        await sleep(200);
        await run(`estilo ${style}`, {from: s.middle, to: away, ms: 100});
    }
    settings.reset('magnification-style');
    // Vai e volta: entra de novo antes de terminar de sair.
    const r = await measureExit(dock(), pointer, {from: s.last, to: [s.x + s.w + 200, s.last[1]], ms: 60});
    void r;
    const move = p => pointer.notify_absolute_motion(GLib.get_monotonic_time(), ...p);
    let worst = 0, prev = null;
    const id = global.stage.connect('after-paint', () => {
        const m = dock().getItems().map(i => i.waveScale ?? 1);
        if (prev && prev.length === m.length)
            worst = Math.max(worst, ...m.map((v, i) => Math.abs(v - prev[i])));
        prev = m;
    });
    for (let i = 0; i < 40; i++) {
        move(i % 2 ? s.middle : away);
        await sleep(55);
    }
    move(away);
    await sleep(900);
    global.stage.disconnect(id);
    check(worst < 0.5 && dock().getItems().every(i => Math.abs((i.waveScale ?? 1) - 1) < 0.001),
        `ampliação: 40 entradas e saídas seguidas, sem salto e sem prender (maior passo ${worst.toFixed(2)})`);

    // Menu de contexto e leque: a volta é suave, nunca de uma vez.
    for (const [what, open, close] of [
        ['menu de contexto', () => dock().openDockMenu(dock()._skin), () => dock()._menu?.close?.()],
        ['leque', () => dock().getItems().find(i => i.openPopup)?.openPopup(), () => dock().getItems().find(i => i.closePopup)?.closePopup()],
    ]) {
        move(s.last);
        await sleep(30);
        move([s.last[0] + 1, s.last[1]]);
        await sleep(800);
        const steps = [];
        const before = Math.max(...dock().getItems().map(i => i.waveScale ?? 1));
        let last = before;
        const fid = global.stage.connect('after-paint', () => {
            const m = Math.max(...dock().getItems().map(i => i.waveScale ?? 1));
            steps.push(last - m);
            last = m;
        });
        open();
        await sleep(700);
        global.stage.disconnect(fid);
        const biggest = Math.max(0, ...steps) / Math.max(0.01, before - 1);
        check(before > 1.2 && biggest < 0.5 && last < 1.001,
            `ampliação: abrir ${what} relaxa suavemente (maior passo ${(biggest * 100).toFixed(0)}%, final ${last.toFixed(3)})`);
        close();
        await sleep(500);
        move(away);
        await sleep(800);
    }

    // O ponteiro sobe pelo ícone ampliado: continua nele, e ele é clicável.
    const hoverLast = async () => {
        move(s.middle);
        await sleep(30);
        move([s.middle[0] + 1, s.middle[1]]);
        await sleep(800);
    };
    const peak = () => Math.max(...dock().getItems().map(i => i.waveScale ?? 1));
    await hoverLast();
    const target = dock().getItems().filter(i => i._iconBin).reduce((a, b) => (a.waveScale ?? 1) > (b.waveScale ?? 1) ? a : b);
    const [bx, by] = target._iconBin.get_transformed_position();
    const [bw] = target._iconBin.get_transformed_size();
    const top = [bx + bw / 2, by + 6];
    for (let i = 1; i <= 10; i++) {
        move([s.middle[0] + (top[0] - s.middle[0]) * i / 10, s.middle[1] + (top[1] - s.middle[1]) * i / 10]);
        await sleep(16);
    }
    await sleep(500);
    const over = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, ...top);
    check(peak() > 1.5 && target.contains(over) && top[1] < s.y,
        `ampliação: sobre a parte do ícone que passa da dock, continua e é clicável (${peak().toFixed(2)}, ${Math.round(s.y - top[1])} px acima)`);
    move([top[0], top[1] - 40]);
    await sleep(700);
    check(Math.abs(peak() - 1) < 0.001, 'ampliação: logo acima do ícone, volta ao normal');

    // Varre a dock inteira, com 22 ícones e tamanho grande, e sai.
    const many = Shell.AppSystem.get_default().get_installed().filter(i => i.should_show()).map(i => i.get_id())
        .filter(i => Shell.AppSystem.get_default().lookup_app(i)).slice(0, 22);
    global.settings.set_strv('favorite-apps', many);
    settings.set_int('icon-size', 96);
    await sleep(2000);
    const wide = spots();
    const work = [];
    let began = 0;
    const w1 = global.stage.connect('before-update', () => (began = GLib.get_monotonic_time()));
    const w2 = global.stage.connect('after-paint', () => began && work.push((GLib.get_monotonic_time() - began) / 1000));
    for (let round = 0; round < 6; round++) {
        for (let i = 0; i <= 40; i++) {
            const k = round % 2 ? 1 - i / 40 : i / 40;
            move([wide.first[0] + (wide.last[0] - wide.first[0]) * k, wide.middle[1]]);
            await sleep(round < 2 ? 12 : 5);
        }
    }
    move([wide.middle[0], wide.y - 300]);
    await sleep(800);
    global.stage.disconnect(w1);
    global.stage.disconnect(w2);
    work.sort((a, b) => a - b);
    const slow = work.filter(v => v > 16.6).length;
    check(slow === 0 && peak() === 1, `ampliação: varrer ${dock().getItems().length} ícones no tamanho grande e sair ` +
        `(${work.length} quadros, p99 ${work[Math.floor(work.length * 0.99)].toFixed(1)} ms, pior ${work.at(-1).toFixed(1)} ms, acima de 16,6: ${slow})`);

    // Itens entram e saem com o ponteiro parado: cada ícone leva a própria
    // ampliação, sem trocar com o vizinho.
    global.settings.set_strv('favorite-apps', many.slice(2, 10));
    settings.set_int('icon-size', 64);
    await sleep(1800);
    const still = spots();
    move(still.middle);
    await sleep(30);
    move([still.middle[0] + 1, still.middle[1]]);
    await sleep(800);
    let swap = 0;
    let seen = new Map();
    const sid = global.stage.connect('after-paint', () => {
        const nowSeen = new Map(dock().getItems().map(i => [i.key, i.waveScale ?? 1]));
        for (const [key, v] of nowSeen)
            swap = Math.max(swap, seen.has(key) ? Math.abs(v - seen.get(key)) : 0);
        seen = nowSeen;
    });
    for (const list of [many.slice(0, 10), many.slice(2, 10), many.slice(4, 10), many.slice(1, 10)]) {
        global.settings.set_strv('favorite-apps', list);
        await sleep(700);
    }
    global.stage.disconnect(sid);
    check(swap < 0.45 && peak() > 1.2, `ampliação: itens entrando e saindo com o ponteiro parado (maior passo ${swap.toFixed(2)}, pico ${peak().toFixed(2)})`);
    move([still.middle[0], still.y - 300]);
    await sleep(800);
    check(peak() === 1 && !dock()._magnifier.running, 'ampliação: depois dos itens, sai e para');
    global.settings.set_strv('favorite-apps', favorites);
    await sleep(1800);

    // Situações em que nenhum evento de saída chega.
    const settle = async (what, act, undo) => {
        await hoverLast();
        const before = peak();
        await act();
        await sleep(900);
        const after = peak();
        await undo?.();
        move(away);
        await sleep(900);
        check(before > 1.2 && Math.abs(after - 1) < 0.001, `ampliação: ${what} (${before.toFixed(2)} → ${after.toFixed(3)})`);
    };
    await settle('arrastar um ícone', () => dock().onDragBegin(dock().getItems().find(i => i.key.startsWith('app:'))),
        () => dock().onDragEnd?.(dock().getItems().find(i => i.key.startsWith('app:'))));
    await settle('ponteiro teleportado para longe', () => move(away));
    await settle('sair por cima do rótulo', async () => {
        for (let i = 0; i <= 12; i++) {
            move([s.middle[0], s.middle[1] - i * 20]);
            await sleep(16);
        }
    });
    await settle('sair com o leque aberto', async () => {
        dock().getItems().find(i => i.openPopup)?.openPopup();
        await sleep(250);
        for (let i = 0; i <= 12; i++) {
            move([s.middle[0] + i * 20, s.middle[1] - i * 20]);
            await sleep(16);
        }
    }, () => dock().getItems().find(i => i.closePopup)?.closePopup());
    await settle('trocar de área de trabalho', async () => {
        const ws = global.workspace_manager;
        (ws.get_workspace_by_index(1) ?? ws.append_new_workspace(false, global.get_current_time())).activate(global.get_current_time());
        await sleep(100);
        move(away);
    }, () => global.workspace_manager.get_workspace_by_index(0).activate(global.get_current_time()));
    await settle('abrir a Visão Geral', async () => {
        Main.overview.show();
        await sleep(300);
        move([s.middle[0], s.y - 200]);
        await sleep(600);
    }, async () => {
        Main.overview.hide();
        await sleep(800);
    });
    // O relógio parou no meio (a tela dele sumiu): o próximo movimento o religa.
    await hoverLast();
    dock()._magnifier._timeline.stop();
    move(away);
    await sleep(40);
    move([away[0] + 4, away[1]]);
    await sleep(900);
    check(peak() === 1, 'ampliação: relógio morto no meio se religa sozinho');
    // Debug: mede a saída e avisa se algo prender.
    settings.set_boolean('debug-layout', true);
    await settle('com o modo debug ligado', () => move(away));
    await hoverLast();
    const realTick = dock()._magnifier._tick;
    dock()._magnifier._tick = () => {};
    move(away);
    await sleep(200);
    const stuck = peak();
    dock()._magnifier._tick = realTick;
    await sleep(900);
    check(stuck > 1.2 && peak() === 1, 'ampliação: escala presa é corrigida');
    settings.set_boolean('debug-layout', false);
    await settle('outro ator na frente da dock', async () => {
        const block = new St.Widget({reactive: true, x: s.x - 50, y: s.y - 50, width: s.w + 100, height: s.h + 60});
        Main.uiGroup.add_child(block);
        settle.block = block;
        await sleep(60);
        move([s.middle[0] + 6, s.middle[1]]);
        await sleep(60);
        move([s.middle[0] + 12, s.middle[1]]);
    }, () => settle.block.destroy());
    await settle('diálogo modal', async () => {
        settle.grabActor = new St.Widget({reactive: true, can_focus: true, width: 10, height: 10});
        Main.uiGroup.add_child(settle.grabActor);
        settle.grab = Main.pushModal(settle.grabActor);
        await sleep(60);
        move([s.middle[0] + 6, s.middle[1]]);
    }, () => {
        Main.popModal(settle.grab);
        settle.grabActor.destroy();
    });
    await hoverLast();
    Main.sessionMode.pushMode('unlock-dialog');
    await sleep(800);
    Main.sessionMode.popMode('unlock-dialog');
    await sleep(1500);
    move(away);
    await sleep(900);
    check(Math.abs(peak() - 1) < 0.001, 'ampliação: depois de bloquear e desbloquear');

    // Ponteiro parado sobre a dock: o relógio só confere, não desenha.
    await hoverLast();
    await sleep(600);
    const cpu = () => {
        const f = new TextDecoder().decode(GLib.file_get_contents('/proc/self/stat')[1]).split(') ')[1].split(' ');
        return Number(f[11]) + Number(f[12]);
    };
    let painted = 0;
    const pid = global.stage.connect('after-paint', () => painted++);
    const busy = cpu();
    await sleep(3000);
    const used = (cpu() - busy) / 3;
    global.stage.disconnect(pid);
    check(painted <= 4, `ampliação: ponteiro parado sobre a dock, ${painted} quadros desenhados em 3 s, ${used.toFixed(1)}% de CPU`);
    move(away);
    await sleep(900);

    // Repouso: nada roda.
    let frames = 0;
    const fid = global.stage.connect('before-update', () => frames++);
    await sleep(1500);
    global.stage.disconnect(fid);
    check(!dock()._magnifier.moving && frames < 20, `ampliação: em repouso nada roda (${frames} quadros em 1,5 s)`);

    // Estilos sem ampliação: o ponteiro sai e a barra sabe.
    for (const style of ['taskbar', 'gnome']) {
        settings.set_string('bar-style', style);
        await sleep(1800);
        const b = spots();
        move(b.middle);
        await sleep(30);
        move([b.middle[0] + 1, b.middle[1]]);
        await sleep(400);
        const inside = dock().hovered;
        move([b.middle[0], b.y - 300]);
        await sleep(120);
        check(inside && !dock().hovered && peak() === 1 && !dock()._magnifier.running,
            `ampliação: estilo ${style} não amplia, e a saída é percebida`);
    }
    for (const key of ['icon-size', 'position', 'bar-style', 'debug-layout'])
        settings.reset(key);
    global.settings.set_strv('favorite-apps', favorites);
    iface.reset('enable-hot-corners');
    await sleep(800);
}

/** Amostra cada quadro enquanto `action` roda: o vidro contém os ícones? */
async function watchFrames(dock, action) {
    const stats = {frames: 0, outside: 0, lengths: new Set(), worst: 0, jump: 0};
    let last = null;
    const id = global.stage.connect('after-paint', () => {
        const bar = dock.backgroundActor;
        if (!bar.get_stage())
            return;
        const [bx, by] = bar.get_transformed_position();
        const [bw, bh] = bar.get_transformed_size();
        stats.frames++;
        const length = dock.axis.vertical ? bh : bw;
        if (last !== null)
            stats.jump = Math.max(stats.jump, Math.abs(length - last));
        last = length;
        stats.lengths.add(Math.round(length));
        // O ícone inteiro no eixo longo (na ampliação ele sai no outro eixo,
        // de propósito).
        for (const item of dock.getItems()) {
            const icon = item._iconBin ?? item;
            if (item.growth < 1 || !icon.mapped)
                continue;
            const [x, y] = icon.get_transformed_position();
            const [w, h] = icon.get_transformed_size();
            const [a, b, from, to] = dock.axis.vertical ? [y, y + h, by, by + bh] : [x, x + w, bx, bx + bw];
            const out = Math.max(from - a, b - to);
            if (out > 1) {
                stats.outside++;
                stats.worst = Math.max(stats.worst, out);
            }
        }
    });
    await action();
    global.stage.disconnect(id);
    return stats;
}

async function testGlassTransitions(settings) {
    Main.overview.hide();
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-hot-corners', false);
    const favorites = global.settings.get_strv('favorite-apps');
    const dock = () => manager()._docks[0];
    const pointer = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    pointer.notify_absolute_motion(GLib.get_monotonic_time(), 5, 400);
    settings.set_boolean('blur-enabled', true);
    await sleep(800);
    const ok = what => {
        const problems = [...dock().fitProblems(), ...glassGeometry(dock())];
        check(problems.length === 0, `transição: ${what}${problems.length ? ` — ${problems.join('; ')}` : ''}`);
    };
    const detail = s => `${s.frames} quadros, ${s.lengths.size} larguras, salto máx. ${s.jump.toFixed(0)} px, fora ${s.outside} (${s.worst.toFixed(1)} px)`;

    for (const position of ['bottom', 'left', 'right', 'top']) {
        settings.set_string('position', position);
        settings.set_int('icon-size', 40);
        await sleep(1300);
        for (const size of [96, 32]) {
            const s = await watchFrames(dock(), async () => {
                settings.set_int('icon-size', size);
                await sleep(500);
            });
            check(s.outside === 0 && s.lengths.size >= 5, `transição: ${position}, para ${size}, suave e com os ícones dentro (${detail(s)})`);
            ok(`${position}, ${size}, valor final`);
        }
    }
    settings.set_string('position', 'bottom');
    await sleep(1300);

    // O slider: muitas mudanças, cada uma interrompendo a anterior.
    const s = await watchFrames(dock(), async () => {
        for (let round = 0; round < 4; round++) {
            for (let size = 24; size <= 128; size += 4) {
                settings.set_int('icon-size', round % 2 ? 152 - size : size);
                await sleep(16);
            }
        }
        await sleep(600);
    });
    check(s.outside === 0, `transição: slider de 24 a 128 e de volta, 4 vezes (${detail(s)})`);
    ok('depois do slider');
    for (let i = 0; i < 12; i++) {
        settings.set_int('icon-size', i % 2 ? 24 : 128);
        await sleep(70);
    }
    await sleep(600);
    ok('interrompida 12 vezes no meio');

    // Escondida no meio da transição: o valor final vale mesmo assim.
    settings.set_int('icon-size', 80);
    await sleep(60);
    dock().root.hide();
    await sleep(100);
    check(dock()._reshape === null, 'transição: esconder a dock no meio aplica o valor final');
    dock().root.show();
    await sleep(300);
    ok('escondida e mostrada no meio');

    // Cantos proporcionais ao tamanho.
    const radii = [];
    for (const size of [24, 48, 96]) {
        settings.set_int('icon-size', size);
        await sleep(600);
        radii.push([dock().geometry.iconSize, dock()._blurEffect.cornerRadius]);
    }
    const base = settings.get_int('corner-radius');
    check(radii.every(([size, r]) => Math.abs(r - base * size / 48) <= 1),
        `transição: cantos proporcionais (${radii.map(r => r.join('→')).join(', ')})`);

    // Item entra e sai com o mouse em cima (ampliada).
    settings.set_int('icon-size', 48);
    await sleep(600);
    const bar = dock().backgroundActor;
    const [x, y] = bar.get_transformed_position();
    const [w, h] = bar.get_transformed_size();
    pointer.notify_absolute_motion(GLib.get_monotonic_time(), x + w - 40, y + h / 2);
    await sleep(60);
    pointer.notify_absolute_motion(GLib.get_monotonic_time(), x + w - 42, y + h / 2);
    await sleep(900);
    const extra = Shell.AppSystem.get_default().get_installed().filter(i => i.should_show()).map(i => i.get_id())
        .filter(id => !favorites.includes(id) && Shell.AppSystem.get_default().lookup_app(id)).slice(0, 6);
    const hover = await watchFrames(dock(), async () => {
        // O mouse não para: é com a lupa animando que o fundo se atrasava.
        const wiggle = async () => {
            for (let k = 0; k < 60; k++) {
                pointer.notify_absolute_motion(GLib.get_monotonic_time(), x + w - 40 - 30 * Math.abs(Math.sin(k / 4)), y + h / 2);
                await sleep(16);
            }
        };
        global.settings.set_strv('favorite-apps', [...favorites, ...extra]);
        await wiggle();
        global.settings.set_strv('favorite-apps', favorites);
        await wiggle();
    });
    check(hover.outside === 0, `transição: itens entram e saem com a dock ampliada (${detail(hover)})`);
    pointer.notify_absolute_motion(GLib.get_monotonic_time(), 5, 400);
    await sleep(900);
    ok('depois de entrar e sair item');

    // Com o leque aberto.
    const stack = dock().getItems().find(i => i.key.startsWith('stack:') || i.key.startsWith('place:'));
    if (stack?.openPopup || stack?.toggle || stack?.open) {
        (stack.openPopup ?? stack.toggle ?? stack.open).call(stack);
        await sleep(500);
        const fan = await watchFrames(dock(), async () => {
            settings.set_int('icon-size', 70);
            await sleep(500);
        });
        check(fan.outside === 0, `transição: com o leque aberto (${detail(fan)})`);
        ok('com o leque aberto');
        dock()._items.get(stack.key)?.closePopup?.();
        await sleep(500);
    } else {
        log('INFO', `sem pilha para abrir o leque (${dock().getItems().map(i => i.key).join(' ')})`);
    }

    // Bloquear e desbloquear.
    Main.sessionMode.pushMode('unlock-dialog');
    await sleep(1000);
    Main.sessionMode.popMode('unlock-dialog');
    await sleep(1500);
    ok('depois de bloquear e desbloquear');

    // Sem vidro a conta é a mesma.
    settings.set_boolean('blur-enabled', false);
    for (const size of [100, 30]) {
        settings.set_int('icon-size', size);
        await sleep(600);
        ok(`sem vidro, ícone ${size}`);
    }
    settings.set_boolean('blur-enabled', true);

    // A verificação de debug acha e corrige uma divergência plantada.
    settings.set_boolean('debug-layout', true);
    await sleep(700);
    dock()._skin.set_size(50, 10);
    const broken = dock().fitProblems().length;
    await sleep(1200);
    check(broken > 0 && dock().fitProblems().length === 0, `debug: divergência plantada (${broken}) é corrigida sozinha`);
    settings.set_boolean('debug-layout', false);
    await sleep(100);
    check(dock()._debugIds === null, 'debug: desligado, nada fica conectado');

    for (const key of ['icon-size', 'position', 'blur-enabled', 'debug-layout'])
        settings.reset(key);
    iface.reset('enable-hot-corners');
    await sleep(800);
}

async function testGlassFit(settings, {scales = [1, 1.25, 1.3333, 2], sizes = [32, 96, 49]} = {}) {
    Main.overview.hide();
    // O ponteiro virtual nasce em (0,0), em cima do canto ativo.
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-hot-corners', false);
    const favorites = global.settings.get_strv('favorite-apps');
    const apps = Shell.AppSystem.get_default().get_installed().filter(i => i.should_show()).map(i => i.get_id())
        .filter(id => Shell.AppSystem.get_default().lookup_app(id));
    const pointer = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    // Só o desfoque, sem o material: assim a cor esperada é conhecida.
    const touched = ['blur-enabled', 'icon-size', 'position', 'magnification', 'bar-style'];
    const set = (key, value) => {
        touched.push(key);
        if (typeof value === 'boolean')
            settings.set_boolean(key, value);
        else if (settings.get_value(key).get_type_string() === 'i')
            settings.set_int(key, value);
        else
            settings.set_double(key, value);
    };
    set('blur-enabled', true);
    for (const key of ['blur-adaptive', 'blur-refraction', 'blur-dispersion', 'blur-sheen', 'blur-grain',
        'blur-border-glow', 'blur-tint-opacity', 'blur-brightness', 'background-opacity', 'border-opacity'])
        set(key, 0);
    set('blur-vibrancy', 1);
    set('blur-intensity', 8);

    let pattern = null;
    const raise = () => global.window_group.set_child_above_sibling(pattern, null);
    const verify = async what => {
        raise();
        const dock = manager()._docks[0];
        const problems = [...glassGeometry(dock),
            ...compareGlass(dock, await capturePixels()).map(p => `captura: ${p}`),
            ...compareGlass(dock, await livePixels(dock)).map(p => `ao vivo: ${p}`)];
        check(problems.length === 0, `vidro no tamanho da dock: ${what}${problems.length ? ` — ${problems.join('; ')}` : ''}`);
    };

    if (GLib.getenv('ORLA_TEST_SCALES'))
        scales = GLib.getenv('ORLA_TEST_SCALES').split(',').map(Number);
    for (const wanted of scales) {
        const scale = (await setMonitorScale(wanted)).toFixed(2);
        pattern = patternActor();
        for (const position of ['bottom', 'left', 'right', 'top']) {
            settings.set_string('position', position);
            await sleep(1200);
            for (const size of sizes) {
                // Mudança de tamanho com a dock ativa, crescendo e diminuindo.
                settings.set_int('icon-size', size);
                await sleep(500);
                await verify(`escala ${scale}, ${position}, ícone ${size}`);
            }
        }
        settings.set_string('position', 'bottom');
        settings.set_int('icon-size', 49);
        await sleep(1200);
        // Mais e menos itens.
        global.settings.set_strv('favorite-apps', apps.slice(0, 14));
        await sleep(1500);
        await verify(`escala ${scale}, 14 ícones`);
        settings.set_int('icon-size', 96);
        await sleep(600);
        await verify(`escala ${scale}, 14 ícones, tamanho máximo que cabe`);
        // Ampliação, no meio e nas pontas, e na volta.
        const bar = manager()._docks[0].backgroundActor;
        for (const at of [0.1, 0.5, 0.9]) {
            const [x, y] = bar.get_transformed_position();
            const [w, h] = bar.get_transformed_size();
            pointer.notify_absolute_motion(GLib.get_monotonic_time(), x + w * at, y + h / 2);
            await sleep(60);
            pointer.notify_absolute_motion(GLib.get_monotonic_time(), x + w * at + 2, y + h / 2);
            await sleep(900);
            const dock = manager()._docks[0];
            raise();
            const problems = compareGlass(dock, await livePixels(dock));
            check(problems.length === 0, `vidro no tamanho da dock: escala ${scale}, ampliada em ${at}` +
                `${problems.length ? ` — ${problems.join('; ')}` : ''}`);
        }
        pointer.notify_absolute_motion(GLib.get_monotonic_time(), 5, 400);
        await sleep(900);
        global.settings.set_strv('favorite-apps', favorites);
        await sleep(1500);
        await verify(`escala ${scale}, de volta a poucos ícones`);
        // Muda a espessura sem mudar o comprimento.
        for (const key of ['dock-margin', 'dock-padding']) {
            if (!settings.settings_schema.has_key(key))
                continue;
            settings.set_int(key, settings.get_int(key) + 9);
            await sleep(600);
            await verify(`escala ${scale}, ${key} maior`);
            settings.reset(key);
            await sleep(300);
        }
        // Muda só a distância da borda, ou só a espessura, com o MESMO
        // comprimento: o vidro tem que acompanhar também.
        for (const position of ['top', 'left']) {
            settings.set_string('position', position);
            await sleep(1200);
            settings.set_int('dock-margin', settings.get_int('dock-margin') + 14);
            await sleep(700);
            await verify(`escala ${scale}, ${position}, só a margem`);
            settings.reset('dock-margin');
            await sleep(500);
        }
        settings.set_string('position', 'bottom');
        await sleep(1200);
        for (const on of [true, false]) {
            settings.set_boolean('icon-reflection', on);
            await sleep(700);
            await verify(`escala ${scale}, reflexo ${on ? 'ligado' : 'desligado'}`);
        }
        // Widget de música ligado e desligado.
        for (const on of [true, false]) {
            settings.set_boolean('wavebar-music-pill-enabled', on);
            await sleep(900);
            await verify(`escala ${scale}, música ${on ? 'ligada' : 'desligada'}`);
        }
        // Os outros estilos e o vidro estático: a geometria tem que bater
        // (a cor esperada não é conhecida nesses casos).
        const geometryOnly = async what => {
            await sleep(1500);
            const problems = glassGeometry(manager()._docks[0]);
            check(problems.length === 0, `vidro no tamanho da dock: escala ${scale}, ${what}` +
                `${problems.length ? ` — ${problems.join('; ')}` : ''}`);
        };
        for (const style of ['taskbar', 'gnome', 'dock']) {
            settings.set_string('bar-style', style);
            await geometryOnly(`estilo ${style}`);
        }
        settings.set_string('blur-mode', 'static');
        for (const size of [80, 40]) {
            settings.set_int('icon-size', size);
            await geometryOnly(`vidro estático, ícone ${size}`);
        }
        settings.reset('blur-mode');
        settings.set_int('icon-size', 49);
        await sleep(900);
        await verify(`escala ${scale}, de volta ao dinâmico`);
        pattern.destroy();
    }
    // O material completo, para conferir a olho em escala fracionária.
    await setMonitorScale(1.3333);
    for (const key of touched.filter(k => k.startsWith('blur-') || k.endsWith('-opacity')))
        settings.reset(key);
    settings.set_boolean('blur-enabled', true);
    global.settings.set_strv('favorite-apps', apps.slice(0, 14));
    await sleep(2000);
    await screenshot('20-vidro-escala-fracionaria');
    global.settings.set_strv('favorite-apps', favorites);
    settings.reset('wavebar-music-pill-enabled');
    iface.reset('enable-hot-corners');
    await setMonitorScale(1);
    for (const key of touched)
        settings.reset(key);
    await sleep(800);
}

// ---------- "A lista": o que aparece na dock em cada situação ----------

/** Tudo o que a Orla desenha perto da dock, com lugar, tamanho e opacidade. */
function dumpDock(tag) {
    const d = manager()._docks[0];
    const [sx, sy] = d._skin.get_transformed_position();
    const [sw, sh] = d._skin.get_transformed_size();
    const near = (x, y, w, h) => x + w > sx - 120 && x < sx + sw + 120 && y + h > sy - 160 && y < sy + sh + 40;
    const rows = [];
    const walk = (actor, depth, path) => {
        if (!actor.visible)
            return;
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        const name = actor.name || actor.style_class || actor.constructor.name;
        if (near(x, y, w, h) && actor.get_paint_opacity() > 0 && (w < 6 || h < 6 || depth < 4))
            rows.push(`${'  '.repeat(Math.min(depth, 6))}${name} @${x.toFixed(0)},${y.toFixed(0)} ${w.toFixed(0)}x${h.toFixed(0)} op${actor.get_paint_opacity()}`);
        actor.get_children().forEach(c => walk(c, depth + 1, path));
    };
    walk(global.stage, 0, '');
    log('INFO', `DUMP ${tag} skin @${sx.toFixed(0)},${sy.toFixed(0)} ${sw.toFixed(0)}x${sh.toFixed(0)}\n${rows.join('\n')}`);
}

/**
 * O que está DE FATO no framebuffer da tela, sem repintar (uma captura comum
 * repinta tudo e esconderia restos de pintura). Copia a área da dock do
 * framebuffer do monitor logo depois de um quadro.
 */
async function rawShot(name, box) {
    const view = global.stage.peek_stage_views()[0];
    const fb = view.get_framebuffer();
    const scale = view.get_scale();
    const [x, y, w, h] = box.map(v => Math.round(v * scale));
    const cogl = global.stage.context.get_backend().get_cogl_context();
    const tex = Cogl.Texture2D.new_with_size(cogl, w, h);
    const off = Cogl.Offscreen.new_with_texture(tex);
    off.allocate();
    await new Promise(resolve => {
        const id = global.stage.connect('after-paint', () => {
            global.stage.disconnect(id);
            fb.blit(off, x, y, 0, 0, w, h);
            resolve();
        });
        global.stage.queue_redraw_with_clip?.(new Mtk.Rectangle({x: 0, y: 0, width: 1, height: 1})) ??
            Main.panel.queue_redraw();
    });
    const file = Gio.File.new_for_path(`${OUT}/${name}.png`).replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Promise(resolve => Shell.Screenshot.composite_to_stream(tex, 0, 0, w, h, 1, null, 0, 0, 1, file, (_o, r) => {
        try {
            Shell.Screenshot.composite_to_stream_finish(r);
        } catch (e) {
            log('INFO', `raw ${e.message}`);
        }
        resolve();
    }));
    file.close(null);
}

async function testStripe(settings) {
    void settings;
    if (GLib.getenv('ORLA_TEST_SCALES'))
        await setMonitorScale(Number(GLib.getenv('ORLA_TEST_SCALES')));
    Main.overview.hide();
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-hot-corners', false);
    if (GLib.getenv('ORLA_TEST_FAVS'))
        global.settings.set_strv('favorite-apps', GLib.getenv('ORLA_TEST_FAVS').split(','));
    await sleep(3000);
    const pointer = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const move = p => pointer.notify_absolute_motion(GLib.get_monotonic_time(), ...p);
    const d = () => manager()._docks[0];
    move([global.stage.width / 2, 200]);
    await sleep(1500);
    dumpDock('repouso');
    const rawBox = () => { const [ax, ay] = d()._skin.get_transformed_position(); return [Math.max(0, ax - 160), ay - 150, Math.min(global.stage.width, d()._skin.width + 320), 150 + d()._skin.height + 20]; };
    const fixedBox = rawBox();
    await rawShot('raw-1-repouso', fixedBox);
    await screenshot('lista-1-repouso');
    // Como o OneShot grava: só uma ÁREA da tela.
    const area = async name => {
        const [ax, ay] = d()._skin.get_transformed_position();
        const file = Gio.File.new_for_path(`${OUT}/${name}.png`);
        const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
        await new Promise(resolve => new Shell.Screenshot().screenshot_area(Math.max(0, Math.round(ax) - 120), Math.round(ay) - 200,
            Math.round(d()._skin.width) + 240, 270, stream, (o, r) => {
                try {
                    o.screenshot_area_finish(r);
                } catch (e) {
                    log('INFO', e.message);
                }
                resolve();
            }));
        stream.close(null);
    };
    await area('lista-1-area');
    // A área tem que sair igual ao mesmo pedaço da tela inteira.
    await screenshot('lista-1-inteira');
    {
        const [ax, ay] = d()._skin.get_transformed_position();
        const scale = global.display.get_monitor_scale(0);
        const a = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/lista-1-area.png`);
        const f = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/lista-1-inteira.png`);
        const ox = Math.round((Math.max(0, Math.round(ax) - 120)) * scale), oy = Math.round((Math.round(ay) - 200) * scale);
        const ad = a.get_pixels(), fd = f.get_pixels();
        let diff = 0, n = 0;
        for (let y = 0; y < a.height; y += 3) {
            for (let x = 0; x < a.width; x += 3) {
                const i = y * a.rowstride + x * a.n_channels, j = (y + oy) * f.rowstride + (x + ox) * f.n_channels;
                if (j + 2 >= fd.length)
                    continue;
                diff += Math.abs(ad[i] - fd[j]) + Math.abs(ad[i + 1] - fd[j + 1]) + Math.abs(ad[i + 2] - fd[j + 2]);
                n++;
            }
        }
        const mean = diff / Math.max(1, n) / 3;
        check(mean < 6, `lista: a gravação de uma área mostra a dock igual à tela (diferença média ${mean.toFixed(1)})`);
    }
    const [sx, sy] = d()._skin.get_transformed_position();
    const [sw, sh] = d()._skin.get_transformed_size();
    for (let i = 0; i <= 60; i++) {
        move([sx + sw * (0.05 + 0.9 * i / 60), sy + sh / 2]);
        await sleep(25);
    }
    for (let i = 60; i >= 0; i--) {
        move([sx + sw * (0.05 + 0.9 * i / 60), sy + sh / 2]);
        await sleep(15);
    }
    await rawShot('raw-2-hover', fixedBox);
    await sleep(500);
    await area('lista-2-area-hover');
    dumpDock('hover');
    await screenshot('lista-2-hover');
    move([global.stage.width / 2, 200]);
    await sleep(1500);
    dumpDock('depois');
    await rawShot('raw-3-depois', fixedBox);
    await screenshot('lista-3-depois');
    const win = await openWindow();
    await sleep(1500);
    await rawShot('raw-4-janela', fixedBox);
    await screenshot('lista-4-janela');
    win?.maximize();
    await sleep(2000);
    dumpDock('maximizada');
    await rawShot('raw-5-maximizada', fixedBox);
    await screenshot('lista-5-maximizada');
    win?.delete(global.get_current_time());
    await sleep(1500);
    await rawShot('raw-6-fechada', fixedBox);
    await screenshot('lista-6-fechada');
    // O diagnóstico do modo debug grava o framebuffer real e a lista de atores.
    orla().stateObj.getSettings().set_boolean('debug-layout', true);
    await sleep(4500);
    const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'orla-dock', 'diagnostico']);
    const ok = GLib.file_test(`${dir}/tela-0.png`, GLib.FileTest.EXISTS) && GLib.file_test(`${dir}/tela-0.json`, GLib.FileTest.EXISTS);
    check(ok, `lista: o diagnóstico grava a tela real e os atores (${dir})`);
    orla().stateObj.getSettings().set_boolean('debug-layout', false);
    await sleep(300);
}


// ---------- Materiais: Vidro, Liquid Glass, os estilos do Aero Blur ----------

const MATERIALS = ['glass', 'liquid', 'aero-standard', 'aero-glass', 'aero-simple', 'aero-acrylic', 'aero-dark',
    'aero-mist', 'follow-aero'];

/** Quanto o vidro difere do papel de parede (0 = não há vidro). */
async function glassContrast(name) {
    await screenshot(name);
    const d = manager()._docks[0];
    const pix = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${name}.png`);
    const scale = pix.get_width() / global.stage.width;
    const data = pix.get_pixels(), stride = pix.get_rowstride(), n = pix.get_n_channels();
    const [sx, sy] = d._skin.get_transformed_position();
    const [sw, sh] = d._skin.get_transformed_size();
    const at = (x, y) => {
        const o = Math.floor(y * scale) * stride + Math.floor(x * scale) * n;
        return [data[o], data[o + 1], data[o + 2]];
    };
    // Na faixa de cima da dock (sem ícones) contra logo acima dela.
    let diff = 0, count = 0;
    for (let x = sx + 30; x < sx + sw - 30; x += 9) {
        const inside = at(x, sy + 4), outside = at(x, sy - 8);
        diff += Math.abs(inside[0] - outside[0]) + Math.abs(inside[1] - outside[1]) + Math.abs(inside[2] - outside[2]);
        count++;
    }
    return diff / Math.max(1, count) / 3;
}

async function testMaterials(settings) {
    Main.overview.hide();
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-hot-corners', false);
    settings.set_boolean('blur-enabled', true);
    await sleep(1200);
    const dock = () => manager()._docks[0];
    const effect = () => dock()._blurEffect;
    const aero = () => Main.extensionManager.lookup('aero-blur@bispov19');
    const aeroOn = () => aero()?.state === 1;
    let errors = 0;
    const errorId = global.stage.connect('after-paint', () => {});
    void errorId;

    for (const id of MATERIALS) {
        settings.set_string('blur-material', id);
        await sleep(500);
        const fx = effect();
        const wantAero = id === 'follow-aero' ? aeroOn() : id !== 'glass';
        const program = fx._program;
        const ok = (program === 'orla') === !wantAero && fx._fade === null;
        const seen = await glassContrast(`material-${id}`);
        const css = dock()._skin.get_style() ?? '';
        const cleanSkin = !wantAero || /background-color: transparent/.test(css);
        check(ok && seen > 1.5 && cleanSkin,
            `material ${id}: ${wantAero ? 'estilo do Aero Blur' : 'vidro clássico'} desenhado (contraste ${seen.toFixed(1)})`);
    }

    // Trocar muitas vezes seguidas: a transição recomeça de onde está e termina.
    for (let i = 0; i < 24; i++) {
        settings.set_string('blur-material', MATERIALS[i % MATERIALS.length]);
        await sleep(i % 3 ? 40 : 120);
    }
    settings.set_string('blur-material', 'liquid');
    await sleep(500);
    check(effect()._fade === null && effect()._program !== 'orla', 'material: 24 trocas seguidas terminam no escolhido, sem transição pendurada');

    // Presets do Liquid Glass mudam os valores enviados ao shader.
    const brightness = () => effect()._material.style.brightness;
    const seen = {};
    for (const preset of ['neutral', 'light', 'dark']) {
        settings.set_string('blur-liquid-preset', preset);
        await sleep(250);
        seen[preset] = brightness();
    }
    settings.set_string('blur-liquid-style', JSON.stringify({brightness: 1.3, 'liquid-intensity': 0.4}));
    settings.set_string('blur-liquid-preset', 'custom');
    await sleep(250);
    check(seen.light > seen.neutral && seen.dark < seen.neutral && brightness() === 1.3,
        `Liquid Glass: claro ${seen.light}, neutro ${seen.neutral}, escuro ${seen.dark}, personalizado ${brightness()}`);
    settings.reset('blur-liquid-style');
    settings.reset('blur-liquid-preset');

    // Qualidade.
    settings.set_string('blur-quality', 'economy');
    await sleep(250);
    const eco = effect()._quality;
    settings.set_string('blur-quality', 'high');
    await sleep(250);
    check(eco.maxDownscale === 8 && !eco.dispersion && effect()._quality.dispersion, 'qualidade: econômica e alta chegam ao efeito');
    settings.reset('blur-quality');

    // A gravação de uma área continua igual à tela (a "lista"), com Liquid Glass.
    settings.set_string('blur-material', 'liquid');
    await sleep(500);

    // Superfícies: um vidro só, com aero-blur-skip.
    // Um vidro LIGADO só, o da Orla (o Aero Blur deixa o dele desligado ali).
    const skipOk = actor => {
        const on = actor.get_effects().filter(e => e.enabled && /glass|blur/i.test(`${e.get_name()} ${e.constructor.name}`));
        return actor.has_style_class_name('aero-blur-skip') && on.length <= 1 &&
            actor.get_effects().filter(e => e.get_name() === 'orla-surface-glass').length === 1 &&
            !actor.get_effect('aero-blur-glass')?.enabled;
    };
    dock().openDockMenu(dock()._skin);
    await sleep(500);
    const box = dock()._menu?.box;
    check(Boolean(box) && skipOk(box), `menu de clique direito: um vidro só (${box?.get_style_class_name()})`);
    dock()._menu?.close();
    await sleep(400);
    const tooltip = dock()._tooltip;
    check(skipOk(tooltip), 'rótulo: um vidro só');
    const stack = dock().getItems().find(i => i.openPopup);
    if (stack) {
        settings.set_enum('stack-view', 1);
        await sleep(300);
        stack.openPopup();
        await sleep(600);
        const panel = stack._popup?._content ?? null;
        const glassed = [];
        const walk = a => {
            if (a.get_effects?.().some(e => e.get_name() === 'orla-surface-glass'))
                glassed.push(a);
            a.get_children().forEach(walk);
        };
        walk(Main.uiGroup);
        check(glassed.some(a => a.has_style_class_name?.('orla-stack-panel')), `pilha em grade: vidro no painel (${glassed.length})`);
        stack.closePopup();
        await sleep(500);
        settings.reset('stack-view');
        void panel;
    }

    // Por superfície: "personalizar" o menu com outro material.
    settings.set_string('blur-surfaces', JSON.stringify({menus: {follow: false, material: 'aero-acrylic'}}));
    await sleep(300);
    dock().openDockMenu(dock()._skin);
    await sleep(500);
    const menuFx = dock()._menu?.box.get_effect('orla-surface-glass');
    check(menuFx?._material?.id === 'aero-acrylic', `menu personalizado: ${menuFx?._material?.id}`);
    dock()._menu?.close();
    await sleep(400);
    settings.reset('blur-surfaces');

    // Com o Aero Blur: seguir ele, e trocar quando ele liga e desliga.
    if (aero()) {
        settings.set_string('blur-material', 'follow-aero');
        await sleep(500);
        const withAero = effect()._program !== 'orla';
        await Main.extensionManager.disableExtension('aero-blur@bispov19');
        await sleep(800);
        const without = effect()._program === 'orla';
        await Main.extensionManager.enableExtension('aero-blur@bispov19');
        await sleep(1000);
        const back = effect()._program !== 'orla';
        check(withAero && without && back, `seguir o Aero Blur: ligado ${withAero}, desligado vira vidro clássico ${without}, de volta ${back}`);
        dock().openDockMenu(dock()._skin);
        await sleep(500);
        const mb = dock()._menu?.box;
        check(Boolean(mb) && !mb.has_style_class_name('aero-blur-glass') && skipOk(mb),
            'com o Aero Blur ativo, o menu da dock tem só o vidro da Orla');
        dock()._menu?.close();
        await sleep(400);
    }

    // Quadros com Liquid Glass na ampliação e com menu aberto.
    settings.set_string('blur-material', 'liquid');
    settings.set_int('icon-size', 96);
    await sleep(1200);
    const pointer = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const [sx, sy] = dock()._skin.get_transformed_position();
    const [sw, sh] = dock()._skin.get_transformed_size();
    const work = [];
    let began = 0;
    const a = global.stage.connect('before-update', () => (began = GLib.get_monotonic_time()));
    const b = global.stage.connect('after-paint', () => began && work.push((GLib.get_monotonic_time() - began) / 1000));
    for (let round = 0; round < 4; round++) {
        for (let i = 0; i <= 40; i++) {
            const k = round % 2 ? 1 - i / 40 : i / 40;
            pointer.notify_absolute_motion(GLib.get_monotonic_time(), sx + 20 + (sw - 40) * k, sy + sh / 2);
            await sleep(10);
        }
    }
    pointer.notify_absolute_motion(GLib.get_monotonic_time(), sx + sw / 2, sy - 300);
    await sleep(600);
    dock().openDockMenu(dock()._skin);
    await sleep(500);
    dock()._menu?.close();
    await sleep(500);
    global.stage.disconnect(a);
    global.stage.disconnect(b);
    work.sort((x, y) => x - y);
    check(work.filter(v => v > 16.6).length === 0,
        `Liquid Glass, ícone 96: ${work.length} quadros, p99 ${work[Math.floor(work.length * 0.99)]?.toFixed(1)} ms, pior ${work.at(-1)?.toFixed(1)} ms`);

    for (const key of ['blur-material', 'icon-size', 'blur-enabled'])
        settings.reset(key);
    iface.reset('enable-hot-corners');
    await sleep(800);
    void errors;
}

/**
 * O texto do rótulo num material: quantos pixels têm a cor do texto e onde
 * fica o centro deles (o rótulo mostrado direto, sem o ponteiro).
 */
async function tooltipText(name, item) {
    const d = manager()._docks[0];
    const tip = d._tooltip;
    d._tip.hide({animate: false});
    d._tip.show({labelText: 'Thunderbird Mail', _iconBin: item._iconBin});
    await sleep(350);
    const [x, y] = tip.get_transformed_position();
    const [w, h] = tip.get_transformed_size();
    await rawShot(name, [x, y, w, h]);
    const fg = tip.get_theme_node().get_foreground_color();
    const pix = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${name}.png`);
    const data = pix.get_pixels(), stride = pix.get_rowstride(), n = pix.get_n_channels();
    // Só o miolo: os cantos arredondados mostram o papel de parede.
    const k = pix.get_width() / w;
    // (o padding do rótulo é 10 px: a borda do vidro, com o brilho do Liquid
    // Glass, fica de fora)
    const ix = Math.ceil(10 * k), iy = Math.ceil(4 * k);
    const luma = (r, g, b) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    // O desenho do texto: "miolo" (quase a cor do texto) e "largo" (com a
    // suavização das bordas, que muda com a cor do fundo).
    const core = new Set(), wide = new Set();
    let colored = 0, area = 0;
    const back = [];
    for (let py = iy; py < pix.get_height() - iy; py++) {
        for (let px = ix; px < pix.get_width() - ix; px++) {
            const o = py * stride + px * n;
            const [r, g, b] = [data[o], data[o + 1], data[o + 2]];
            const dist = Math.max(Math.abs(r - fg.red), Math.abs(g - fg.green), Math.abs(b - fg.blue));
            area++;
            if (dist < 24)
                core.add(py * 10000 + px);
            if (dist < 90)
                wide.add(py * 10000 + px);
            else
                back.push(luma(r, g, b));
            if (Math.max(r, g, b) - Math.min(r, g, b) > 90)
                colored++;
        }
    }
    back.sort((a, b) => a - b);
    const contrast = Math.abs(luma(fg.red, fg.green, fg.blue) - (back[back.length >> 1] ?? 0));
    return {core, wide, colored, area, contrast};
}

/**
 * O nome do app no rótulo sai nítido e no lugar com QUALQUER material: o
 * conteúdo vai por cima do vidro, fora da lente do Liquid Glass (antes, a
 * lente entortava as letras em listras coloridas).
 */
/** Quanto do texto de referência falta e quanto "texto" aparece fora dele. */
function compareText(ref, t) {
    let missing = 0, stray = 0;
    for (const p of ref.core)
        missing += t.wide.has(p) ? 0 : 1;
    for (const p of t.core)
        stray += ref.wide.has(p) ? 0 : 1;
    return {missing: missing / Math.max(1, ref.core.size), stray};
}

async function testTooltipText(settings) {
    Main.overview.hide();
    const d = () => manager()._docks[0];
    const item = d().getItems().find(i => i.labelText);
    if (!item) {
        check(false, 'rótulo: há um ícone com nome');
        return;
    }
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const strong = {'liquid-glass': true, 'liquid-intensity': 1, 'liquid-bezel': 40, 'liquid-thickness': 0.4,
        'liquid-dispersion': 1};
    // Escuro, claro e uma dock de tema claro (texto escuro: o véu clareia).
    for (const scheme of ['prefer-dark', 'default', 'tema-claro']) {
        iface.set_string('color-scheme', scheme === 'tema-claro' ? 'default' : scheme);
        if (scheme === 'tema-claro') {
            settings.set_enum('theme', 1);
            settings.set_string('background-color', '#f4f4f6');
            settings.set_string('blur-tint-color', '#f4f4f6');
            settings.set_string('blur-liquid-preset', 'light');
        }
        settings.set_boolean('blur-enabled', false);
        await sleep(500);
        const ref = await tooltipText(`rotulo-${scheme}-sem-vidro`, item);
        settings.set_boolean('blur-enabled', true);
        const cases = [...MATERIALS.map(id => [id, id]), ['liquid', 'liquid-forte']];
        for (const [id, label] of cases) {
            settings.set_string('blur-material', id);
            if (label === 'liquid-forte') {
                settings.set_string('blur-liquid-style', JSON.stringify(strong));
                settings.set_string('blur-liquid-preset', 'custom');
            }
            settings.set_string('blur-quality', 'high');
            await sleep(450);
            const t = await tooltipText(`rotulo-${scheme}-${label}`, item);
            const c = compareText(ref, t);
            log('INFO', `rótulo ${scheme} ${label}: ${d()._tooltip.get_style_class_name()}`);
            check(ref.core.size > 50 && c.missing < 0.03 && c.stray <= 4 && t.colored < t.area * 0.02 && t.contrast > 0.3,
                `rótulo ${scheme} ${label}: texto faltando ${(c.missing * 100).toFixed(1)}%, fora do lugar ${c.stray} px, ` +
                `contraste ${t.contrast.toFixed(2)}, pixels coloridos ${t.colored}`);
        }
        // O teste enxerga o defeito: com o conteúdo DENTRO do vidro (como
        // era), o mesmo Liquid Glass forte entorta o nome.
        const fx = d()._tooltip.get_effect('orla-surface-glass');
        fx._contentOnTop = false;
        d()._tooltip.offscreen_redirect = Clutter.OffscreenRedirect.ALWAYS;
        fx.queue_repaint();
        const bad = await tooltipText(`rotulo-${scheme}-antigo`, item);
        fx._contentOnTop = true;
        d()._tooltip.offscreen_redirect = 0;
        const b = compareText(ref, bad);
        check(b.missing >= 0.03 || b.stray > 4 || bad.colored >= bad.area * 0.02,
            `rótulo ${scheme}: o teste pega o defeito antigo (faltando ${(b.missing * 100).toFixed(1)}%, ` +
            `fora do lugar ${b.stray} px, coloridos ${bad.colored})`);
        settings.reset('blur-liquid-style');
        settings.reset('blur-liquid-preset');
    }
    d()._hideTooltip();
    for (const key of ['blur-material', 'blur-quality', 'blur-enabled', 'theme', 'background-color', 'blur-tint-color',
        'blur-liquid-preset'])
        settings.reset(key);
    iface.reset('color-scheme');
    await sleep(500);
}

/** Diferença média (0–255) entre duas capturas do mesmo tamanho. */
function shotDiff(a, b) {
    const pa = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${a}.png`);
    const pb = GdkPixbuf.Pixbuf.new_from_file(`${OUT}/${b}.png`);
    const da = pa.get_pixels(), db = pb.get_pixels();
    const n = pa.get_n_channels(), stride = pa.get_rowstride();
    let sum = 0, max = 0, count = 0;
    for (let y = 0; y < pa.get_height(); y++) {
        for (let x = 0; x < pa.get_width(); x++) {
            const o = y * stride + x * n;
            const d = (Math.abs(da[o] - db[o]) + Math.abs(da[o + 1] - db[o + 1]) + Math.abs(da[o + 2] - db[o + 2])) / 3;
            sum += d;
            max = Math.max(max, d);
            count++;
        }
    }
    return {mean: sum / Math.max(1, count), max};
}

/**
 * A faixa colorida na borda da dock: o GNOME redesenha só o que mudou (um
 * ícone no hover) e, fora desse trecho, o framebuffer tem o quadro anterior,
 * com os ícones. O vidro nunca pode copiar dali.
 */
async function testPartialRedraw(settings) {
    if (GLib.getenv('ORLA_TEST_SCALES'))
        await setMonitorScale(Number(GLib.getenv('ORLA_TEST_SCALES')));
    Main.overview.hide();
    const d = () => manager()._docks[0];
    settings.set_boolean('blur-enabled', true);
    settings.set_int('icon-size', 64);
    await sleep(1200);
    const fx = d()._blurEffect;
    const items = d().getItems().filter(i => i._iconBin);
    const band = () => {
        const [x, y] = d()._skin.get_transformed_position();
        const [w, h] = d()._skin.get_transformed_size();
        return [x, y, w, h];
    };
    const full = async () => {
        global.stage.queue_redraw();
        await sleep(300);
    };
    // Só um ícone por vez pede quadro (como no hover), várias vezes.
    const partials = async () => {
        for (let round = 0; round < 3; round++) {
            for (const item of items) {
                item._iconBin.queue_redraw();
                await sleep(40);
            }
        }
        await sleep(300);
    };
    for (const id of ['liquid', 'glass', 'aero-standard']) {
        settings.set_string('blur-material', id);
        await sleep(600);
        await full();
        await rawShot(`parcial-${id}-ref`, band());
        const before = {...fx.stats};
        await partials();
        await rawShot(`parcial-${id}`, band());
        const diff = shotDiff(`parcial-${id}-ref`, `parcial-${id}`);
        const reused = fx.stats.reused - before.reused;
        check(diff.mean < 0.6 && diff.max < 24,
            `vidro ${id} depois de ${items.length * 3} redesenhos parciais igual ao completo ` +
            `(diferença média ${diff.mean.toFixed(2)}, máxima ${diff.max.toFixed(0)}; ${reused} quadros reaproveitados)`);
        // Sem a proteção (como era): o teste enxerga a faixa?
        if (id === 'liquid') {
            fx._clipCovers = () => true;
            await full();
            await partials();
            await rawShot(`parcial-${id}-antigo`, band());
            delete fx._clipCovers;
            const old = shotDiff(`parcial-${id}-ref`, `parcial-${id}-antigo`);
            log('INFO', `sem a proteção: diferença média ${old.mean.toFixed(2)}, máxima ${old.max.toFixed(0)}`);
        }
    }
    for (const key of ['blur-material', 'blur-enabled', 'icon-size'])
        settings.reset(key);
    await sleep(600);
}

/**
 * Mede a abertura de um popup: o tempo para montá-lo (a chamada que abre), o
 * trabalho de cada quadro da animação e quantas vezes o vidro refez o
 * desfoque inteiro (copiou a tela de novo).
 */
async function measureOpen(name, open, close, {wait = 450} = {}) {
    // Só o vidro dos popups (o da dock é medido à parte).
    const glassCopies = () => {
        let n = 0;
        for (const [, entry] of manager().surfaceGlass._attached)
            n += entry.effect.stats.copied;
        return n;
    };
    const dockCopies = () => manager()._docks[0]._blurEffect.stats?.copied ?? 0;
    const dock0 = dockCopies();
    const frames = [];
    let began = 0;
    const a = global.stage.connect('before-update', () => (began = GLib.get_monotonic_time()));
    const b = global.stage.connect('after-paint', () => {
        if (began)
            frames.push((GLib.get_monotonic_time() - began) / 1000);
        began = 0;
    });
    const copies = glassCopies();
    const t0 = GLib.get_monotonic_time();
    await open();
    const build = (GLib.get_monotonic_time() - t0) / 1000;
    await sleep(wait);
    global.stage.disconnect(a);
    global.stage.disconnect(b);
    const copied = glassCopies() - copies;
    const dockCopied = dockCopies() - dock0;
    await close();
    await sleep(wait);
    const sorted = [...frames].sort((x, y) => x - y);
    return {name, build, frames: frames.length, first: frames[0] ?? 0,
        p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0, worst: sorted.at(-1) ?? 0, copied, dockCopied};
}

/**
 * Uma pasta parecida com Downloads: imagens (fotos de lados diferentes), PDFs
 * e outros arquivos, com nomes longos. Devolve a URI.
 */
function makeDownloadsLike(dir, count = 16) {
    GLib.mkdir_with_parents(dir, 0o755);
    const pdf = '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
        '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]/Contents 4 0 R/Resources<<>> >>endobj\n' +
        '4 0 obj<</Length 44>>stream\n0.9 0.2 0.2 rg 20 20 260 360 re f\nendstream endobj\n' +
        'trailer<</Root 1 0 R>>\n%%EOF\n';
    for (let i = 0; i < count; i++) {
        const kind = i % 4;
        const name = [`Foto das férias de verão número ${i}.png`, `Relatório trimestral ${i}.pdf`,
            `nota-${i}.txt`, `WhatsApp Image 2026-12-0${i % 9} at 07.14.${i}.png`][kind];
        const path = `${dir}/${name}`;
        if (kind === 0 || kind === 3) {
            const [w, h] = kind === 0 ? [1600, 1000] : [900, 1600];
            const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, w, h);
            pixbuf.fill((((i * 0x3a5f17) & 0xffffff) * 256 + 0xff) >>> 0);
            // Listras finas: o serrilhado aparece na captura.
            for (let y = 0; y < h; y += 40)
                pixbuf.new_subpixbuf(0, y, w, 6).fill(0xffffffff);
            pixbuf.savev(path, 'png', [], []);
        } else {
            GLib.file_set_contents(path, kind === 1 ? pdf : `${i}\n`);
        }
        // Um segundo de diferença: a ordem por data é estável.
        GLib.spawn_command_line_sync(`touch -d @${1700000000 + i} "${path}"`);
    }
    return Gio.File.new_for_path(dir).get_uri();
}

/** Grava, a cada quadro pintado, o que `sample()` devolve. */
function recordFrames(sample) {
    const frames = [];
    const id = global.stage.connect('after-paint', () => frames.push(sample()));
    return () => {
        global.stage.disconnect(id);
        return frames;
    };
}

const boxOf = actor => {
    const e = actor.get_transformed_extents();
    return {x: e.origin.x, y: e.origin.y, w: e.size.width, h: e.size.height};
};
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/**
 * O que se sente usando a dock: o leque (sobreposição, rotação, nitidez das
 * miniaturas) e o rótulo e as bordas da dock passando o mouse.
 */
async function testFeel(settings) {
    Main.overview.hide();
    new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).set_boolean('enable-hot-corners', false);
    settings.set_boolean('blur-enabled', true);
    settings.set_string('blur-material', 'liquid');
    settings.set_enum('stack-view', 2);
    const uri = makeDownloadsLike(`${OUT}/downloads-like`);
    settings.set_strv('stack-folders', [uri]);
    // Com uma janela aberta, como no uso real (o app ganha prévias).
    await openWindow();
    await sleep(3000);
    const d = () => manager()._docks[0];
    const stack = () => d().getItems().find(i => i.key === `stack:${uri}`);
    const mouse = new VirtualPointer();

    // ---- Leque ----
    const fanItems = () => (stack()._popup?._fanItems ?? []).map(f => f.button);
    const fanSample = () => {
        const buttons = fanItems().filter(b => b.mapped && b.get_paint_opacity() > 8);
        const boxes = buttons.map(b => ({...boxOf(b), icon: boxOf(b.get_child().get_last_child())}));
        let worst = 0;
        for (let i = 0; i < boxes.length; i++) {
            for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i].icon, b = boxes[j].icon;
                worst = Math.max(worst, overlap(a, b) / Math.max(1, Math.min(a.w * a.h, b.w * b.h)));
            }
        }
        const done = fanItems().every(b => b.opacity === 255 && b.translation_y === 0);
        const gone = fanItems().every(b => b.opacity === 0);
        return {worst, shown: buttons.length, rot: Math.max(0, ...fanItems().map(b => Math.abs(b.rotation_angle_z))),
            t: GLib.get_monotonic_time() / 1000, done, gone};
    };
    const fanStats = [];
    for (let run = 0; run < 3; run++) {
        const stop = recordFrames(fanSample);
        var t0 = GLib.get_monotonic_time() / 1000;
        stack().openPopup();
        await sleep(800);
        const open = stop();
        if (run === 0)
            await screenshot('feel-leque-aberto');
        const stop2 = recordFrames(fanSample);
        const t1 = GLib.get_monotonic_time() / 1000;
        stack().closePopup();
        await sleep(800);
        const close = stop2();
        fanStats.push({open, close, openMs: (open.find(f => f.done)?.t ?? NaN) - t0,
            closeMs: (close.find(f => f.gone)?.t ?? NaN) - t1, frames: open.filter(f => !f.done).length});
    }
    const maxOf = (frames, key) => Math.max(0, ...frames.map(f => f[key]));
    const openOverlap = Math.max(...fanStats.map(s => maxOf(s.open, 'worst')));
    const closeOverlap = Math.max(...fanStats.map(s => maxOf(s.close, 'worst')));
    const rot = Math.max(...fanStats.map(s => maxOf(s.open, 'rot')));
    const final = fanStats[0].open.at(-1);
    // Miniaturas: quantos arquivos de imagem/PDF mostram a miniatura.
    stack().openPopup();
    await sleep(700);
    const previews = fanItems().filter(b => b._entry && /\.(png|pdf)$/.test(b._entry.name));
    const withThumb = previews.filter(b => {
        const icon = b.get_child().get_last_child();
        return icon.gicon instanceof Gio.FileIcon && !icon.gicon.get_file().get_path().endsWith('.svg');
    });
    const labelRot = fanItems().some(b => b.rotation_angle_z !== 0);
    const fanBox = fanItems().map(boxOf);
    const m = d().monitor;
    const outside = fanBox.filter(b => b.x < m.x || b.x + b.w > m.x + m.width || b.y < m.y).length;
    stack().closePopup();
    await sleep(600);
    log('INFO', `FEEL leque: sobreposição máx. abrindo ${(openOverlap * 100).toFixed(0)}% / fechando ` +
        `${(closeOverlap * 100).toFixed(0)}% (área dos ícones), aberto ${(final.worst * 100).toFixed(0)}%, ` +
        `rotação máx. ${rot.toFixed(1)}°, miniaturas ${withThumb.length}/${previews.length}, ` +
        `fora da tela ${outside}, abre em ${fanStats[1].openMs.toFixed(0)} ms (${fanStats[1].frames} quadros), ` +
        `fecha em ${fanStats[1].closeMs.toFixed(0)} ms`);
    // O leque da 2.2.0, como no macOS: arco com inclinação leve, aberto sem
    // nenhum item por cima de outro.
    check(final.worst < 0.02 && labelRot && rot < 12, 'o leque aberto fica organizado no arco, sem itens sobrepostos');
    check(withThumb.length === previews.length, 'imagens e PDFs do leque mostram a miniatura');
    check(outside === 0, 'o leque cabe na tela');

    // ---- Leque aberto com o ícone ampliado (clique de verdade) ----
    // Tem que nascer no mesmo lugar que com a dock em repouso: rente à
    // dock, sem o vão de um "arquivo fantasma", e com todos os arquivos.
    const firstOf = () => {
        const items = stack()._popup._fanItems;
        return {y: items[0].button.y, x: items[0].button.x, count: items.length};
    };
    stack().openPopup();
    await sleep(800);
    const calm = firstOf();
    const skinTop = boxOf(d()._skin).y;
    const firstBottom = calm.y + stack()._popup._fanItems[0].button.height;
    stack().closePopup();
    await sleep(800);
    const ib = boxOf(stack()._iconBin);
    await mouse.moveAndSettle(ib.x + ib.w / 2, ib.y + ib.h / 2);
    await sleep(600);
    const zoomed = d()._magnifier.peak;
    await mouse.click(ib.x + ib.w / 2, ib.y + ib.h / 2);
    await sleep(900);
    const hot = firstOf();
    stack().closePopup();
    await sleep(800);
    const expected = Math.min(12, 16) + 1;
    log('INFO', `FEEL leque com o ícone ampliado (${zoomed.toFixed(2)}×): 1º item em y=${hot.y} ` +
        `(em repouso y=${calm.y}), ${hot.count} itens (esperado ${expected}), ` +
        `vão até a dock ${(skinTop - firstBottom).toFixed(0)} px`);
    check(zoomed > 1.2 && Math.abs(hot.y - calm.y) <= 1 && Math.abs(hot.x - calm.x) <= 1,
        'o leque abre no mesmo lugar com o ícone ampliado (sem "arquivo fantasma")');
    check(hot.count === expected && calm.count === expected, 'o leque mostra todos os arquivos que cabem');
    check(skinTop - firstBottom >= 0 && skinTop - firstBottom <= 24, 'o primeiro item do leque fica rente à dock');
    // A grade, do mesmo jeito.
    settings.set_enum('stack-view', 1);
    stack().openPopup();
    await sleep(800);
    const gridCalm = stack()._popup._content.get_position();
    stack().closePopup();
    await sleep(800);
    await mouse.moveAndSettle(ib.x + ib.w / 2, ib.y + ib.h / 2);
    await sleep(600);
    await mouse.click(ib.x + ib.w / 2, ib.y + ib.h / 2);
    await sleep(900);
    const gridHot = stack()._popup._content.get_position();
    stack().closePopup();
    await sleep(800);
    settings.set_enum('stack-view', 2);
    check(Math.abs(gridHot[1] - gridCalm[1]) <= 1 && Math.abs(gridHot[0] - gridCalm[0]) <= 1,
        `a grade abre no mesmo lugar com o ícone ampliado (y ${gridHot[1]} / ${gridCalm[1]})`);
    await mouse.moveAndSettle(ib.x, ib.y - 300);
    await sleep(800);

    // ---- Rótulo e bordas da dock passando o mouse ----
    const items = d().getItems().filter(i => i.labelText);
    const first = boxOf(items[0]._iconBin), last = boxOf(items.at(-1)._iconBin);
    const y = Math.round(first.y + first.h / 2);
    await mouse.moveAndSettle(first.x - 30, y - 200);
    await sleep(500);
    await mouse.moveAndSettle(first.x + 4, y);
    await sleep(300);
    const tipSample = () => {
        const tip = d()._tooltip;
        const skin = boxOf(d()._skin);
        return {visible: tip.visible && tip.get_paint_opacity() > 0, x: tip.get_transformed_position()[0],
            y: tip.get_transformed_position()[1], left: skin.x, right: skin.x + skin.w,
            // Com a prévia de janelas aberta, o rótulo some de propósito.
            over: !!d()._order.find(i => i.hover) && !d()._previews.visible && !d()._menu};
    };
    const stop = recordFrames(tipSample);
    for (let x = first.x + 4; x <= last.x + last.w - 4; x += 3)
        await mouse.moveTo(x, y);
    await sleep(300);
    const sweep = stop();
    let tipJump = 0, edgeJump = 0, gaps = 0, wasShown = false;
    for (let i = 1; i < sweep.length; i++) {
        const [a, b] = [sweep[i - 1], sweep[i]];
        if (a.visible && b.visible)
            tipJump = Math.max(tipJump, Math.hypot(b.x - a.x, b.y - a.y));
        edgeJump = Math.max(edgeJump, Math.abs(b.left - a.left), Math.abs(b.right - a.right));
        if (wasShown && b.over && !b.visible)
            gaps++;
        wasShown ||= b.visible;
    }
    // Entrando na dock de cima, direto no ícone da pilha.
    const sb = boxOf(stack()._iconBin);
    await mouse.moveAndSettle(sb.x + sb.w / 2, sb.y - 150);
    await sleep(700);
    const stopIn = recordFrames(tipSample);
    for (let k = 1; k <= 10; k++)
        await mouse.moveTo(sb.x + sb.w / 2, sb.y - 150 + k * (150 + sb.h / 2) / 10);
    await sleep(500);
    const enter = stopIn();
    let enterJump = 0, enterTip = 0;
    for (let i = 1; i < enter.length; i++) {
        const [a, b] = [enter[i - 1], enter[i]];
        enterJump = Math.max(enterJump, Math.abs(b.left - a.left), Math.abs(b.right - a.right));
        if (a.visible && b.visible)
            enterTip = Math.max(enterTip, Math.hypot(b.x - a.x, b.y - a.y));
    }
    await mouse.moveAndSettle(sb.x, sb.y - 300);
    await sleep(600);
    log('INFO', `FEEL rótulo: maior salto por quadro ${tipJump.toFixed(0)} px (passando), ` +
        `${enterTip.toFixed(0)} px (entrando); some entre ícones ${gaps} quadros; ` +
        `borda da dock: maior salto por quadro ${edgeJump.toFixed(1)} px (passando), ${enterJump.toFixed(1)} px (entrando)`);
    // Um salto = andar num quadro só metade da distância entre dois ícones.
    const pitch = boxOf(items[1]._iconBin).x - boxOf(items[0]._iconBin).x;
    check(tipJump < pitch / 2, `o rótulo desliza de um ícone para o outro, sem saltar (${tipJump.toFixed(0)} < ${(pitch / 2).toFixed(0)} px)`);
    check(gaps === 0, 'o rótulo não pisca entre um ícone e outro');
    check(enterJump < 12, `a dock cresce aos poucos ao entrar com o mouse (${enterJump.toFixed(1)} px por quadro)`);
    settings.reset('stack-folders');
    settings.reset('stack-view');
    // A pilha sai da dock encolhendo (lenta com o fator de lentidão).
    await sleep(600 * St.Settings.get().slow_down_factor);
}

/** Todos os popups da dock, abertos e fechados várias vezes. */
async function testPopupMotion(settings) {
    Main.overview.hide();
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-hot-corners', false);
    settings.set_boolean('blur-enabled', true);
    settings.set_string('blur-material', 'liquid');
    // Uma pasta cheia (a grade mostra até 200) e uma pequena (o leque).
    const big = `${OUT}/pilha-cheia`, small = `${OUT}/pilha-leque`;
    GLib.mkdir_with_parents(big, 0o755);
    GLib.mkdir_with_parents(small, 0o755);
    for (let i = 0; i < 200; i++)
        GLib.file_set_contents(`${big}/arquivo-${String(i).padStart(3, '0')}.txt`, `${i}\n`);
    for (let i = 0; i < 10; i++)
        GLib.file_set_contents(`${small}/nota-${i}.txt`, `${i}\n`);
    const bigUri = Gio.File.new_for_path(big).get_uri();
    const smallUri = Gio.File.new_for_path(small).get_uri();
    settings.set_strv('stack-folders', [smallUri, bigUri]);
    const win = await openWindow();
    await sleep(2500);
    const {AppMenu} = await import(`file://${orla().path}/lib/appMenu.js`);
    const d = () => manager()._docks[0];
    const stack = uri => d().getItems().find(i => i.key === `stack:${uri}`);
    const appWithWindow = () => d().getItems().find(i => i.app?.get_windows?.().length > 0);
    const appItem = () => d().getItems().find(i => i.app);

    const cases = [
        ['rótulo', async () => {
            const item = appItem();
            item.hover = true;
            d().onItemHoverChanged(item);
        }, async () => {
            appItem().hover = false;
            d()._hideTooltip();
        }],
        ['menu da dock', async () => d().openDockMenu(d()._skin), async () => d()._menu?.close()],
        ['menu do app', async () => d().openMenu(appItem(), new AppMenu(appItem())), async () => d()._menu?.close()],
        ['leque (10)', async () => {
            settings.set_enum('stack-view', 2);
            stack(smallUri).openPopup();
        }, async () => stack(smallUri).closePopup()],
        ['grade (200)', async () => {
            settings.set_enum('stack-view', 1);
            stack(bigUri).openPopup();
        }, async () => stack(bigUri).closePopup()],
        ['lista (200)', async () => {
            settings.set_enum('stack-view', 3);
            stack(bigUri).openPopup();
        }, async () => stack(bigUri).closePopup()],
        ['prévias', async () => d().showPreviews(appWithWindow(), true), async () => d().hidePreviews()],
        ['menu iniciar', async () => manager().openStartMenu(), async () => manager()._startMenu?.close()],
    ];
    const results = [];
    for (const [name, open, close] of cases) {
        if (name === 'prévias' && !appWithWindow())
            continue;
        const runs = [];
        for (let i = 0; i < 4; i++)
            runs.push(await measureOpen(name, open, close));
        // A primeira abertura (pode montar caches) e a média das outras.
        const rest = runs.slice(1);
        const avg = key => rest.reduce((acc, r) => acc + r[key], 0) / rest.length;
        const r = {name, build1: runs[0].build, build: avg('build'), first: avg('first'), p95: avg('p95'),
            worst: Math.max(...rest.map(x => x.worst)), copied: avg('copied'), dockCopied: avg('dockCopied'),
            frames: avg('frames')};
        results.push(r);
        log('INFO', `POPUP ${name}: montar ${r.build1.toFixed(1)} ms (1ª) / ${r.build.toFixed(1)} ms, ` +
            `1º quadro ${r.first.toFixed(1)} ms, p95 ${r.p95.toFixed(1)} ms, pior ${r.worst.toFixed(1)} ms, ` +
            `desfoque do popup refeito ${r.copied.toFixed(1)}× (dock ${r.dockCopied.toFixed(1)}×) em ` +
            `${r.frames.toFixed(0)} quadros`);
    }

    // Abrir e fechar rápido, repetido: termina limpo.
    const before = Main.uiGroup.get_n_children();
    for (let i = 0; i < 20; i++) {
        stack(smallUri).togglePopup();
        await sleep(i % 3 ? 30 : 90);
    }
    stack(smallUri).closePopup();
    for (let i = 0; i < 12; i++) {
        d().openDockMenu(d()._skin);
        await sleep(25);
        d()._menu?.close();
        await sleep(25);
    }
    for (let i = 0; i < 12; i++) {
        manager().toggleStartMenu();
        await sleep(i % 2 ? 40 : 110);
    }
    manager()._startMenu?.close();
    await sleep(1200);
    // (O popup da pilha fica "dormindo": na tela, invisível e sem pegar o mouse.)
    const pop = stack(smallUri)._popup;
    check(!stack(smallUri).popupOpen && pop?.opacity === 0 && !d()._menu &&
        Main.uiGroup.get_n_children() <= before && !d().busy,
    `abrir e fechar rápido termina limpo (atores ${before} → ${Main.uiGroup.get_n_children()})`);

    settings.reset('stack-folders');
    settings.reset('stack-view');
    for (const key of ['blur-material', 'blur-enabled'])
        settings.reset(key);
    iface.reset('enable-hot-corners');
    win?.delete(global.get_current_time());
    await sleep(800);
    return results;
}

async function run() {
    if (GLib.getenv('ORLA_TEST_ONLY') === 'feel') {
        await sleep(3000);
        await testFeel(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'popups') {
        await sleep(3000);
        await testPopupMotion(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'partial') {
        await sleep(3000);
        await testPartialRedraw(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'tooltip') {
        await sleep(3000);
        await testTooltipText(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'materials') {
        await sleep(3000);
        await testMaterials(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'stripe') {
        await testStripe(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'exit') {
        await sleep(3000);
        const scales = GLib.getenv('ORLA_TEST_SCALES')?.split(',').map(Number);
        await testMagnifierExit(orla().stateObj.getSettings(), scales || GLib.getenv('ORLA_TEST_SHORT')
            ? {scales, positions: ['bottom'], sizes: [49]} : {});
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'twomonitors') {
        await sleep(3000);
        await testTwoMonitors(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    if (GLib.getenv('ORLA_TEST_ONLY') === 'glassfit') {
        await sleep(3000);
        if (!GLib.getenv('ORLA_TEST_SKIPFIT'))
            await testGlassFit(orla().stateObj.getSettings());
        await testGlassTransitions(orla().stateObj.getSettings());
        log('DONE');
        return;
    }
    await sleep(3000);
    await testStartup();
    const settings = orla().stateObj.getSettings();
    const win = await openWindow();
    check(Boolean(win), 'abrir uma janela de teste');
    if (win) {
        await testHug(win, settings);
        await testMinimize(win);
        // Fora do caminho: os arrastes abaixo precisam de espaço livre.
        win.minimize();
        await sleep(800);
    }
    await testStackDrag(settings);
    await testPanelMode(settings);
    await testStartMenu(settings);
    await testAppGridHook(settings);
    await testMusic(settings);
    await testNotificationBadges();
    await testRecentFiles();
    await testPanelMover(settings, win);
    await testLockScreen(settings);
    await testGlass(settings);
    await testGlassFit(settings, {scales: [1.3333], sizes: [32, 64]});
    await testGlassTransitions(settings);
    await testMagnifierExit(settings, {positions: ['bottom'], sizes: [64]});
    await testMaterials(settings);
    await testTooltipText(settings);
    await testPartialRedraw(settings);
    await testPopupMotion(settings);
    await testFeel(settings);
    if (!QUICK)
        await testAllSettings(settings);
    await testDisableEnable();
    log('DONE');
}

// Fora da classe: ao reativar a Orla, o Shell também reativa esta extensão,
// e os testes não podem começar de novo.
let started = false;

export default class OrlaTestExtension extends Extension {
    enable() {
        if (started)
            return;
        started = true;
        const start = () => run()
            .catch(e => log('FAIL', `erro nos testes: ${e}\n${e.stack}`))
            .finally(() => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                global.context.terminate();
                return GLib.SOURCE_REMOVE;
            }));
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connect('startup-complete', start);
        else
            start();
    }

    disable() {}
}
