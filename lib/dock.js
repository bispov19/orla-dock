// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// dock.js — a dock de UM monitor: atores, layout, ampliação, tooltip, menus
// e arrastar e soltar. O DockManager cria uma destas por monitor.
//
// Árvore de atores:
//
//   _root (St.Widget, "chrome" do Shell, faixa colada na borda da tela)
//   ├─ _background (St.Widget) ← fundo translúcido + blur arredondado
//   └─ _itemsLayer (Clutter.Actor) ← os DockItem, posicionados por nós
//
// "Chrome" é como o GNOME Shell chama a interface que fica por cima das
// janelas (painel, dock…). Main.layoutManager.addChrome() adiciona o ator e
// cuida de escondê-lo quando há uma janela em tela cheia.
//
// Desempenho: o layout (posição/tamanho dos itens) só é refeito quando a
// lista muda ou uma opção muda. Durante o movimento do mouse mexemos apenas
// em `scale` e `translation`, que não causam relayout.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {poof} from './animations.js';
import {AppIcon, ShowAppsItem, WindowItem} from './appIcon.js';
import {DockMenu} from './appMenu.js';
import {Autohide} from './autohide.js';
import {RoundedBlurEffect} from './blur.js';
import {DockItem, DockSeparator} from './dockItem.js';
import {isInside} from './hoverArea.js';
import {DockDiagnostics} from './diagnostics.js';
import {Magnifier} from './magnifier.js';
import {MountItem, mountKey} from './mounts.js';
import {WavebarMusicPill} from './music/wavebarMusicPill.js';
import {StackItem} from './stacks.js';
import {getStyle} from './styles.js';
import {PanelMode} from './panel/panelMode.js';
import {readInfo} from './files.js';
import {backdropPath} from './glassBackdrops.js';
import {dockMaterial, styleIsLight} from './material.js';
import {softenBoxPointer} from './popupMotion.js';
import {DockTooltip} from './tooltip.js';
import {TaskbarClock} from './taskbarClock.js';
import {accentHex, dockStyle, hexToRgb, pickColor, rgba} from './themes.js';
import {TrashItem} from './trash.js';
import {Axis, Position, SmoothClock, Timeout, animationsEnabled} from './utils.js';
import {WindowPreviews} from './windowPreviews.js';

const GROW_MS = 260;
const MOVE_MS = 180;
const RESHAPE_MS = 260;      // mudança de tamanho da dock
const FIRST_STEP_MS = 16;
const FIT_CHECK_MS = 450;    // modo debug: espera o layout assentar
const BASE_ICON_SIZE = 48;   // o raio dos cantos é dado para este ícone
const EDGE_GAP = 12;
const HUG_MS = 260;          // deslize até a borda (janela maximizada)

export class Dock {
    constructor(manager, monitorIndex) {
        this.manager = manager;
        this.settings = manager.settings;
        this.monitorIndex = monitorIndex;
        this.monitor = Main.layoutManager.monitors[monitorIndex];
        this.axis = new Axis(this.settings.get_enum('position'));
        // Estilo da barra (ver lib/styles.js): dock do macOS, barra de
        // tarefas do Windows 10… Tudo o que muda entre eles vem daqui.
        this.style = getStyle(this.settings.get_string('bar-style'));
        this.dragging = false;
        this.look = null;   // cores e estilos calculados em syncStyle()

        this._items = new Map();   // key → DockItem
        this._order = [];          // itens na ordem de exibição
        this._geometry = null;
        this._hovered = false;
        this._menu = null;
        this._placeholderIndex = -1;
        this._placeholderGrowth = 0;
        this._dragSource = null;
        this._dragDropped = null;
        this._waveStarts = new Float64Array(64);
        this._waveLengths = new Float64Array(64);
        this._waveCount = 0;

        this._buildActors();
        this._magnifier = new Magnifier(this);
        this.autohide = new Autohide(this);
        this._previews = new WindowPreviews(this);

        this.syncStyle();
        this.rebuild({animate: false});
        // O modo Painel se monta depois que a barra já tem medidas.
        this._panel?.integrate();
    }

    get root() {
        return this._root;
    }

    // ===================================================================
    // Construção
    // ===================================================================

    _buildActors() {
        this._root = new St.Widget({
            name: 'orlaDock',
            style_class: 'orla-dock',
            reactive: false,
        });
        // O _delegate faz a dock inteira ser um "alvo de soltar" no dnd.js.
        this._root._delegate = this;
        // Ao encerrar a sessão, o Shell destrói os atores da tela SEM chamar
        // o disable(). Marcamos a dock como destruída para que trabalho
        // atrasado (filas ociosas) não leia atores que já não existem.
        this._root.connect('destroy', () => {
            this._destroyed = true;
        });

        // _bar: a barra em si (fundo + ícones + fim). Fica separada do _root
        // para poder deslizar até a borda da tela sem mexer no resto (opção
        // "encostar na borda com janela maximizada").
        this._bar = new Clutter.Actor();
        this._root.add_child(this._bar);
        this._hugTarget = null;      // margem "comida" agora (0 = flutuando)
        // Enquanto a barra desliza, o vidro estático e o rótulo acompanham.
        // Dock escondida no meio de uma transição (tela cheia): o relógio de
        // quadros para, então o valor final é aplicado já.
        this._root.connect('notify::mapped', () => {
            if (!this._root.mapped && !this._destroyed) {
                this._finishReshape();
                this._setHovered(false);
                this._magnifier.reset();
            }
        });
        this._bar.connect('notify::translation-x', () => this._onBarMoved());
        this._bar.connect('notify::translation-y', () => this._onBarMoved());

        // O fundo tem duas camadas:
        //   _background  o "envelope" do vidro: um retângulo que só muda de
        //                tamanho quando o layout muda (nunca durante a
        //                ampliação). É nele que fica o efeito de desfoque —
        //                mudar o tamanho de um ator com desfoque obriga o
        //                GNOME a recriar as texturas do blur, e fazer isso a
        //                cada quadro era o que engasgava a ampliação.
        //   _skin        o fundo VISÍVEL (cor, borda, cantos), que acompanha
        //                a onda a cada quadro. Redimensionar só ele é barato;
        //                o shader do vidro recorta o desfoque no mesmo
        //                retângulo (RoundedBlurEffect.setMask).
        this._background = new St.Widget({style_class: 'orla-glass'});
        this._blurEffect = new RoundedBlurEffect();
        this._background.add_effect(this._blurEffect);
        this._bar.add_child(this._background);
        this._pointerId = 0;
        this._covered = false;       // algo na frente da dock, sob o ponteiro
        this._settleId = 0;
        this._lastMain = null;
        this._debugLayouts = 0;
        this._shown = null;          // o fundo desenhado agora (pode estar animando)
        this._reshape = null;        // transição entre dois tamanhos
        this._fitCheck = new Timeout();
        this._envelope = null;       // [início, fim, espessura, distância da borda] do envelope

        this._skin = new St.Widget({
            style_class: 'orla-background',
            reactive: true,
        });
        this._background.add_child(this._skin);

        // Vidro ESTÁTICO: uma imagem do tamanho do monitor, posicionada como
        // se estivesse "atrás" da dock, que o efeito desfoca (modo ACTOR).
        this._staticLayer = new St.Widget({style_class: 'orla-static-glass', visible: false});
        this._background.add_child(this._staticLayer);
        // O vidro reaproveita o desfoque quando só os ícones (na frente dele)
        // mudam e nada mudou atrás (lib/damage.js). O fundo da dock é
        // desenhado DENTRO do vidro: se ele muda de lugar, tamanho ou cor,
        // o desfoque guardado não vale mais.
        this._blurEffect.damage = this.manager.damage;
        this._blurEffect.damageOwner = this;
        this._blurEffect.frontRects = () => this._frontRects();
        for (const actor of [this._skin, this._staticLayer]) {
            actor.connect('notify::allocation', () => this._blurEffect.invalidateKept());
            actor.connect('style-changed', () => this._blurEffect.invalidateKept());
        }

        this._itemsLayer = new Clutter.Actor();
        this._bar.add_child(this._itemsLayer);

        // trackFullscreen: esconde a dock quando há janela em tela cheia.
        Main.layoutManager.addChrome(this._root, {trackFullscreen: true});
        // Se o Shell destruir os atores sem passar por destroy() (o Shell
        // saindo), os relógios de animação param junto: nenhum quadro mexe
        // em item já destruído.
        this._root.connect('destroy', () => {
            this._growClock?.stop();
            this._reshapeClock?.stop();
        });

        // Rótulo com o nome do app (fica no topo de tudo; lib/tooltip.js).
        this._tip = new DockTooltip(this);
        this._tooltip = this._tip.actor;

        // Movimento do mouse. O Clutter só repassa eventos a atores
        // REATIVOS; o _root não é (senão a faixa inteira da borda bloquearia
        // cliques nas janelas). Por isso escutamos o fundo e cada item.
        this._trackPointer(this._skin);
        // Botão direito no fundo da dock: o menu da dock.
        this._skin.connect('button-press-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_SECONDARY)
                return Clutter.EVENT_PROPAGATE;
            this.openDockMenu(this._skin);
            return Clutter.EVENT_STOP;
        });

        this._menuManager = new PopupMenu.PopupMenuManager(this._root);
        this._menuAnchor = new Clutter.Actor({name: 'orlaMenuAnchor'});
        Main.uiGroup.add_child(this._menuAnchor);

        // Barras de tarefas: o modo Painel (lib/panel/) e o Menu Iniciar
        // (lib/start/).
        this._panel = null;
        this._startBox = null;      // começo: workspaces e itens da esquerda
        this._endActor = null;      // fim: bandeja, configurações, relógio
        if (this._wantsPanelMerge()) {
            // O monitor principal recebe a barra de cima inteira; os outros
            // ganham só o relógio.
            this._panel = new PanelMode(this,
                this.monitorIndex === Main.layoutManager.primaryIndex);
            this._startBox = this._panel.startBox;
            this._endActor = this._panel.endBox;
            this._bar.add_child(this._startBox);
            this._bar.add_child(this._endActor);
        } else if (this.style.clock && this.settings.get_boolean('taskbar-clock')) {
            this._endActor = new TaskbarClock();
            this._bar.add_child(this._endActor);
        }

        // App em foco: destacado na barra de tarefas.
        Shell.WindowTracker.get_default().connectObject('notify::focus-app',
            () => this._syncFocus(), this);

        // Se o painel superior mudar de tamanho ou sumir (ex.: Just
        // Perfection), refazemos o layout.
        Main.layoutManager.panelBox.connectObject(
            'notify::height', () => this.relayout(),
            'notify::visible', () => this.relayout(),
            this);
    }

    /** A barra superior entra na barra de tarefas (modo Painel)? */
    _wantsPanelMerge() {
        return this.style.mergePanel && this.style.fullWidth &&
            this.settings.get_boolean('taskbar-merge-panel') &&
            !Main.sessionMode.isLocked;
    }

    get destroyed() {
        return Boolean(this._destroyed);
    }

    /** O botão Iniciar/aplicativos (o Menu Iniciar abre acima dele). */
    get startButton() {
        return this._items.get('show-apps') ?? null;
    }

    /** O fundo visível da barra (os menus do modo Painel se alinham a ele). */
    get backgroundActor() {
        return this._skin;
    }

    /**
     * Botão Iniciar das barras de tarefas: o Menu Iniciar, se estiver
     * ligado. Devolve false para o botão seguir o normal (grade de apps).
     */
    toggleStartMenu() {
        if (!this.style.fullWidth || !this.settings.get_boolean('start-menu'))
            return false;
        this.manager.toggleStartMenu(this);
        return true;
    }

    _trackPointer(actor) {
        actor.connect('motion-event', (_a, event) => this._onMotion(event));
        // Só aceleram: quem decide dentro e fora é a geometria (followPointer).
        actor.connect('enter-event', () => {
            this._covered = false;
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('leave-event', (_a, event) => {
            // Destruir os itens também dispara isto.
            if (this._destroyed)
                return Clutter.EVENT_PROPAGATE;
            // Foi para algo que não é da dock e está na frente dela.
            const to = event.get_related();
            this._covered = Boolean(to) && !this._root.contains(to);
            if (this._hovered)
                this._magnifier.wake();
            return Clutter.EVENT_PROPAGATE;
        });
    }

    destroy() {
        // Destruir os itens dispara eventos de "saída do mouse"; a marca
        // impede que eles agendem trabalho numa dock que já não existe.
        this._destroyed = true;
        Main.layoutManager.panelBox.disconnectObject(this);
        // PRIMEIRO devolvemos os itens da barra superior: eles moram dentro
        // do _root, e destruir o _root os destruiria junto.
        this._panel?.destroy();
        this._panel = null;
        Shell.WindowTracker.get_default().disconnectObject(this);
        this._watchPointer(false);
        this._magnifier.destroy();
        if (this._settleId)
            global.compositor.get_laters().remove(this._settleId);
        this._settleId = 0;
        this._diagnostics?.destroy();
        this._diagnostics = null;
        this._growClock?.stop();
        this._debugIds?.forEach(([a, id]) => a.disconnect(id));
        this._debugIds = null;
        this._reshape = null;
        this._reshapeClock?.stop();
        this._fitCheck.cancel();
        this._removeDragMonitor();
        this._closeMenu();
        this._previews.destroy();
        this.autohide.destroy();
        for (const item of this._items.values())
            item.destroy();
        this._items.clear();
        this._order = [];
        this._tip.destroy();
        this._menuAnchor.destroy();
        this._root.destroy();
    }

    // ===================================================================
    // Aparência
    // ===================================================================

    /**
     * Calcula a aparência (tema, cores, contorno, vidro) e aplica no fundo,
     * no rótulo e em todos os itens. Os itens leem o resultado em `this.look`.
     */
    syncStyle() {
        const s = this.settings;
        const m = this.manager;
        const barStyle = this.style;
        const glass = s.get_boolean('blur-enabled');
        const radius = this._radius = this._cornerRadius();
        const style = dockStyle({
            theme: s.get_enum('theme'),
            backgroundColor: s.get_string('background-color'),
            useGradient: s.get_boolean('use-gradient'),
            gradientColor: s.get_string('gradient-color'),
            gradientDirection: s.get_enum('gradient-direction'),
            opacity: s.get_double('background-opacity'),
            borderWidth: s.get_int('border-width'),
            borderColor: s.get_string('border-color'),
            borderOpacity: s.get_double('border-opacity'),
            radius,
            glass,
            glassTint: s.get_string('blur-tint-color'),
            systemDark: m.darkMode,
            wallpaperRgb: m.wallpaperColor.rgb,
        });

        let css = style.background;
        if (barStyle.fullWidth) {
            // A barra encosta na borda: só o lado de DENTRO tem contorno.
            const inner = ['top', 'bottom', 'right', 'left'][this.axis.position];
            css = css.replace('border: ', `border: none; border-${inner}: `);
        }
        // Um material do Aero Blur faz o próprio fundo e a própria borda (no
        // shader): o CSS não pode desenhar outro por baixo.
        if (glass && dockMaterial(s, m.aeroSettings).type === 'aero')
            css = 'background-color: transparent; border: none;';
        this._skin.set_style(css);
        this.syncDebug();

        this._syncGlass(glass, radius);
        // Vidro ligado/desligado muda o envelope do fundo.
        if (this._geometry && this._baseStart !== undefined)
            this._magnifier.layoutChanged();

        // A cor do texto (rótulo, pilhas, prévias) segue o material escolhido:
        // num estilo claro do Aero Blur ou do Liquid Glass, texto escuro.
        const material = glass ? dockMaterial(s, m.aeroSettings) : null;
        const dark = material?.type === 'aero' ? !styleIsLight(material.style) : style.dark;
        const accent = accentHex(m.accentName);
        const autoIndicator = barStyle.edgeIndicator
            ? rgba(hexToRgb(accent), 1)
            : (dark ? 'rgba(255, 255, 255, 0.85)' : 'rgba(0, 0, 0, 0.7)');
        this.look = {
            dark,
            indicator: {
                enabled: s.get_boolean('show-indicators'),
                style: s.get_string('indicator-style'),
                size: s.get_int('indicator-size'),
                glow: s.get_boolean('indicator-glow'),
                color: pickColor(s.get_enum('indicator-color-mode'),
                    s.get_string('indicator-color'), accent, autoIndicator),
            },
            badgeColor: pickColor(s.get_enum('badge-color-mode'),
                s.get_string('badge-color'), accent, '#ff3b30'),
            separator: {
                thickness: s.get_int('separator-thickness'),
                length: s.get_double('separator-length'),
                color: rgba(hexToRgb(s.get_string('separator-color')),
                    s.get_double('separator-opacity')),
            },
            hoverColor: dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.07)',
            focusColor: dark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.12)',
            attentionColor: 'rgba(255, 140, 0, 0.55)',
            // Fundo dos rótulos, miniaturas e stacks: a cor do tema.
            popupCss: `background-color: ${rgba(style.base, s.get_double('popup-opacity'))};`,
        };

        const variant = dark ? 'orla-dark' : 'orla-light';
        for (const name of ['orla-dark', 'orla-light'])
            this._root.remove_style_class_name(name);
        this._root.add_style_class_name(variant);
        this._tooltip.set_style_class_name(`orla-tooltip ${variant}`);
        m.surfaceGlass.attach(this._tooltip, 'tooltips', {css: this.look.popupCss});

        for (const item of this._order)
            item.syncAppearance();
    }

    /**
     * O raio dos cantos, proporcional ao ícone (a opção vale para o tamanho
     * padrão) e nunca maior que meia espessura.
     */
    _cornerRadius() {
        if (!this.style.roundCorners)
            return 0;
        const g = this._geometry;
        const size = g?.iconSize ?? this.settings.get_int(this.style.iconSizeKey);
        const radius = Math.round(this.settings.get_int('corner-radius') * size / BASE_ICON_SIZE);
        return g ? Math.min(radius, Math.floor(g.thickness / 2)) : radius;
    }

    /**
     * Vidro (aba Desfoque): dinâmico desfoca o que está atrás da dock;
     * estático desfoca uma imagem fixa. Os ajustes de cor ficam no shader.
     */
    _syncGlass(enabled, radius) {
        const s = this.settings;
        const effect = this._blurEffect;
        const isStatic = s.get_string('blur-mode') === 'static';
        this._glassDynamic = enabled && !isStatic;
        this._glassOn = enabled;
        effect.enabled = enabled;
        this._staticLayer.visible = enabled && isStatic;
        this._background.clip_to_allocation = enabled && isStatic;
        if (!enabled)
            return;

        effect.mode = isStatic ? Shell.BlurMode.ACTOR : Shell.BlurMode.BACKGROUND;
        // Os parâmetros vêm da receita única do vidro (lib/glassMath.js),
        // a mesma usada pela prévia nas preferências.
        // O material: o vidro clássico, o Liquid Glass ou um estilo do Aero
        // Blur (material.js). Trocar faz uma transição curta no próprio efeito.
        const material = dockMaterial(s, this.manager.aeroSettings);
        this._material = material;
        effect.brightness = 1.0;
        effect.cornerRadius = radius;
        effect.setQuality(s.get_string('blur-quality'));
        effect.setMaterial(material);

        if (isStatic) {
            const imageStyle = path => `background-image: url("${path}"); background-size: cover;`;
            const preset = backdropPath(this.manager.extensionPath, s.get_string('blur-static-preset'));
            const photo = s.get_string('blur-static-source') === 'custom' ? s.get_string('blur-custom-photo') : '';
            this._staticLayer.set_style(imageStyle(photo || preset));
            // A foto pode ter sido apagada ou movida: confere sem travar e,
            // se ela não existir mais, volta para o fundo pronto.
            if (photo) {
                readInfo(Gio.File.new_for_path(photo), 'standard::type').catch(() => {
                    if (!this._destroyed)
                        this._staticLayer.set_style(imageStyle(preset));
                });
            }
            this._placeStaticLayer();
        }
    }

    /**
     * O vidro DINÂMICO lê a tela atrás da dock. Para economizar, o GNOME
     * redesenha só o pedaço da tela que mudou (ex.: o ícone que quicou).
     * Fora desse pedaço, "atrás da dock" ainda está o quadro ANTERIOR — com
     * a dock e os ícones já desenhados —, e o vidro acabaria desfocando os
     * próprios ícones (a "sombra" e o "quadrado" que ficavam no lugar).
     * Por isso, sempre que algo na dock muda, pedimos o vidro inteiro de
     * novo: aí a área atrás dele é refeita do zero.
     */
    /**
     * Algo da dock mudou. `whole`: o vidro inteiro de novo neste quadro — o
     * fundo da dock (desenhado DENTRO do vidro) mudou de lugar ou tamanho
     * (ampliação, layout, deslize), ou uma janela passa por trás dela. Sem
     * `whole`, mudou só o que fica na FRENTE do vidro (emblema, indicador,
     * hover, quique, a opacidade de um ícone): o redesenho parcial desse
     * pedaço basta, e o vidro reaproveita o desfoque se nada mudou atrás
     * (lib/blur.js, _onlyFront).
     *
     * @param {boolean} [whole]
     */
    queueGlassRedraw(whole = false) {
        // O que fica atrás de um popup EM CIMA da dock também mudou
        // (lib/damage.js). Uma anotação por quadro, com a área desenhada.
        this._noteDamage();
        if (!whole)
            return;
        // Num quadro de ampliação, dezenas de propriedades mudam (escala e
        // translação de cada ícone) e cada uma pedia o vidro de novo. Um
        // pedido por quadro basta: a marca é limpa logo antes do desenho.
        if (!this._glassDynamic || this._destroyed || this._glassQueued)
            return;
        this._glassQueued = true;
        this._background.queue_redraw();
        global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._glassQueued = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    /** A imagem estática cobre o monitor; a dock "enxerga" o pedaço dela. */
    _placeStaticLayer() {
        if (!this._staticLayer.visible || !this._rootPosition)
            return;
        const m = this.monitor;
        const [rx, ry] = this._rootPosition;
        this._staticLayer.set_size(m.width, m.height);
        const [bx, by] = this._barShift;
        this._staticLayer.set_position(m.x - rx - this._background.x - bx,
            m.y - ry - this._background.y - by);
    }

    // ===================================================================
    // Itens (modelo → atores)
    // ===================================================================

    /** Lista desejada de itens: [chave, fábrica]. */
    _desiredItems() {
        const tracker = this.manager.appTracker;
        const s = this.settings;
        const first = [];
        const second = [];
        const third = [];

        const appsButton = s.get_boolean('show-apps-button');
        // Estilo GNOME: o botão de aplicativos vai para o FIM (ver abaixo).
        const appsAtEnd = this.style.appsButtonAtEnd;
        if (appsButton && !appsAtEnd)
            first.push(['show-apps', () => new ShowAppsItem(this)]);
        for (const app of tracker.getPinned())
            first.push([`app:${app.get_id()}`, () => new AppIcon(this, app)]);

        const seen = new Set(first.map(([key]) => key));
        for (const app of [...tracker.getRunningUnpinned(), ...tracker.getRecent()]) {
            const key = `app:${app.get_id()}`;
            if (!seen.has(key)) {
                seen.add(key);
                second.push([key, () => new AppIcon(this, app)]);
            }
        }

        // Janelas minimizadas (opção "minimizar no ícone do app" desligada):
        // logo depois do separador, antes das pastas e da Lixeira — na
        // ordem em que foram minimizadas.
        if (!s.get_boolean('minimize-to-app')) {
            for (const win of this.manager.getMinimizedWindows())
                third.push([`win:${win.get_stable_sequence()}`, () => new WindowItem(this, win)]);
        }
        // Ordem: Locais → unidades → pastas extras → Lixeira.
        for (const uri of this.manager.getPlaceUris())
            third.push([`stack:${uri}`, () => new StackItem(this, uri)]);
        for (const mount of this.manager.getMounts())
            third.push([mountKey(mount), () => new MountItem(this, mount)]);
        for (const uri of this.manager.getCustomFolderUris())
            third.push([`stack:${uri}`, () => new StackItem(this, uri)]);
        if (s.get_boolean('show-trash'))
            third.push(['trash', () => new TrashItem(this)]);

        // A barra de tarefas (estilo Windows) não usa separadores.
        const separators = this.style.separators;
        const result = [];
        const appsFirst = appsButton && !appsAtEnd;
        // Widget de música (lib/music/), em um de dois lugares (opção):
        //   'apps' (padrão)  no lado esquerdo (início) da dock, ao lado do
        //                    botão Aplicativos, com uma divisória entre os dois;
        //   'end'            no fim, ao lado da Lixeira, com uma divisória
        //                    entre os dois.
        // Os itens e divisórias mantêm as mesmas chaves nos dois lugares:
        // trocar a opção faz o widget DESLIZAR até o lugar novo.
        const music = this.manager.music;
        const musicShown = Boolean(music?.visible);
        const musicSeps = separators && s.get_boolean('wavebar-music-pill-separators');
        const musicItem = ['music', () => new WavebarMusicPill(this, music)];
        const atEnd = s.get_string('wavebar-music-pill-position') === 'end';
        const musicAtStart = musicShown && !atEnd;
        if (musicAtStart) {
            result.push(musicItem);
            if (musicSeps && first.length + second.length + third.length > 0)
                result.push(['sep:music-a', () => new DockSeparator(this)]);
        }
        // O botão Aplicativos e a divisória dele (como sempre).
        if (appsFirst && separators && s.get_boolean('apps-button-separator') &&
            first.length + second.length > 1) {
            // Divisória entre o botão Aplicativos e os apps (como a que separa
            // as pastas e a Lixeira). Só quando há algum app depois dele.
            result.push(first[0], ['sep:0', () => new DockSeparator(this)], ...first.slice(1));
        } else {
            result.push(...first);
        }
        if (separators && first.length > (appsFirst ? 1 : 0) && second.length)
            result.push(['sep:1', () => new DockSeparator(this)]);
        result.push(...second);
        if (separators && (first.length || second.length) && third.length)
            result.push(['sep:2', () => new DockSeparator(this)]);
        result.push(...third);
        // No fim: depois da Lixeira (e antes do botão Aplicativos, no estilo
        // GNOME, que o põe no fim).
        if (musicShown && atEnd) {
            if (musicSeps && result.length)
                result.push(['sep:music-a', () => new DockSeparator(this)]);
            result.push(musicItem);
        }
        if (appsButton && appsAtEnd) {
            if (separators && result.length && s.get_boolean('apps-button-separator'))
                result.push(['sep:0', () => new DockSeparator(this)]);
            result.push(['show-apps', () => new ShowAppsItem(this)]);
        }
        return result;
    }

    /**
     * Sincroniza os atores com a lista desejada. Itens novos "crescem",
     * itens que saíram "encolhem" e só então são destruídos.
     */
    rebuild({animate = true} = {}) {
        // Ao encerrar a sessão os atores somem antes do disable(); um aviso
        // atrasado (ex.: um app mudou de estado) não pode mexer neles.
        if (this._destroyed)
            return;
        const desired = this._desiredItems();
        const wanted = new Set(desired.map(([key]) => key));
        const newOrder = [];
        let changed = false;

        for (const [key, factory] of desired) {
            let item = this._items.get(key);
            if (!item) {
                item = factory();
                item.key = key;
                this._trackPointer(item);
                this._items.set(key, item);
                this._itemsLayer.add_child(item);
                if (this._geometry)
                    item.applyGeometry(this._geometry);
                item.growth = animate ? 0 : 1;
                changed = true;
            } else if (item.removing) {
                item.removing = false;
                changed = true;
            }
            item.targetGrowth = 1;
            newOrder.push(item);
        }

        // Itens que saíram ficam no lugar antigo enquanto encolhem.
        this._order.forEach((item, index) => {
            if (wanted.has(item.key))
                return;
            if (!item.removing) {
                item.removing = true;
                item.targetGrowth = 0;
                changed = true;
            }
            const before = this._order[index - 1];
            const at = before ? newOrder.indexOf(before) + 1 : 0;
            newOrder.splice(at, 0, item);
        });

        const reordered = newOrder.length !== this._order.length ||
            newOrder.some((item, i) => item !== this._order[i]);
        this._order = newOrder;

        if (!animate) {
            for (const item of [...this._order]) {
                if (item.removing)
                    this._destroyItem(item);
                else
                    item.growth = 1;
            }
        }
        if (changed || reordered || !this._geometry)
            this.relayout({animateMoves: animate && reordered});
        if (changed)
            this._syncFocus();
        if (animate && changed)
            this._startGrowAnimation();
    }

    /**
     * Reposiciona os itens agora, sem recalcular tamanhos (um item mudando
     * de comprimento a cada quadro, como o widget de música expandindo).
     */
    layoutItemsNow() {
        if (this._destroyed || !this._geometry)
            return;
        this._layoutItems(false);
        this.queueGlassRedraw(true);
    }

    _destroyItem(item) {
        if (this._tooltipItem === item)
            this._hideTooltip();
        this._items.delete(item.key);
        this._order = this._order.filter(i => i !== item);
        item.destroy();
    }

    getItems() {
        return this._order.filter(item => !item.removing);
    }

    findItem(key) {
        return this._items.get(key) ?? null;
    }

    // ===================================================================
    // Layout
    // ===================================================================

    /** Medidas da barra: cada estilo calcula as suas (lib/styles.js). */
    _makeGeometry(iconSize) {
        const style = this.style;
        return {
            axis: this.axis,
            iconSize,
            ...style.geometry(iconSize, this.settings, this.axis),
            // Comportamentos que os itens consultam:
            cellHighlight: style.cellHighlight,
            edgeIndicator: style.edgeIndicator,
        };
    }

    /**
     * @param {boolean} final - como vai ficar quando quem está entrando ou
     *   saindo terminar. É por ele que o tamanho do ícone é escolhido: assim,
     *   numa dock cheia, a largura e o tamanho animam JUNTOS (antes a dock
     *   crescia e só no fim encolhia os ícones, num segundo movimento).
     */
    _totalLength(geometry, final = false) {
        let total = geometry.endPadding * 2 + this._startLength();
        for (const item of this._order)
            total += item.cellLength(geometry) * (final ? item.targetGrowth ?? item.growth : item.growth);
        if (this._placeholderIndex >= 0)
            total += geometry.cellLength * (final ? 1 : this._placeholderGrowth);
        return total;
    }

    /**
     * Espaço ocupado pelo painel superior do GNOME neste monitor. A dock
     * superior fica abaixo dele, e as laterais começam abaixo dele.
     */
    get topInset() {
        const panelBox = Main.layoutManager.panelBox;
        if (this.monitorIndex !== Main.layoutManager.primaryIndex || !panelBox.visible)
            return 0;
        // A barra foi para baixo (lib/panelMover.js): o topo é todo da dock.
        // Enquanto ela ainda está descendo, a dock espera no lugar antigo,
        // para não subir por baixo da barra.
        if (Main.panel.has_style_class_name('orla-panel-bottom') && !panelBox.get_transition('translation-y'))
            return 0;
        return panelBox.height;
    }

    get monitorLength() {
        return this.axis.vertical ? this.monitor.height - this.topInset : this.monitor.width;
    }

    /**
     * Calcula o tamanho dos ícones (encolhendo se não couber na tela — o
     * "tamanho dinâmico") e reposiciona tudo.
     */
    relayout({animateMoves = false} = {}) {
        if (this._destroyed)
            return;
        const wanted = this.settings.get_int(this.style.iconSizeKey);
        const available = this.monitorLength - (this.style.fullWidth ? this._endLength() : EDGE_GAP * 2);
        let size = wanted;
        // A célula cresce proporcionalmente ao ícone, então uma regra de três
        // (repetida 2x por causa dos arredondamentos) acha o tamanho que cabe.
        for (let i = 0; i < 3; i++) {
            const length = this._totalLength(this._makeGeometry(size), true);
            if (length <= available)
                break;
            size = Math.max(16, Math.floor(size * available / length));
        }

        const geometry = this._makeGeometry(size);
        const geometryChanged = !this._geometry ||
            ['iconSize', 'maxScale', 'margin', 'reflection', 'gap', 'farPad', 'edgePad',
                'thickness', 'cellLength', 'endPadding', 'iconCross']
                .some(k => this._geometry[k] !== geometry[k]) ||
            this._geometry.axis !== geometry.axis;
        // Mudou de tamanho no mesmo lado da tela: parte de como está agora.
        const before = geometryChanged && this._geometry?.axis === geometry.axis
            ? this._captureShape() : null;
        this._geometry = geometry;
        if (geometryChanged) {
            for (const item of this._order)
                item.applyGeometry(geometry);
        }

        this._placeRoot();
        if (before)
            this._startReshape(before);
        this._layoutItems(animateMoves && !this._reshape);
        if (geometryChanged && this._cornerRadius() !== this._radius)
            this.syncStyle();
        this.syncHug();
        this.autohide.sync();
        this._previews.reposition();
        this.manager.queueIconGeometry();
    }

    /** A faixa do _root: toda a borda do monitor, com a espessura da dock. */
    _placeRoot() {
        const g = this._geometry;
        const m = this.monitor;
        const depth = g.thickness + g.margin;
        const [w, h] = this.axis.toXY(this.monitorLength, depth);
        let x = m.x, y = m.y;
        if (this.axis.position === Position.BOTTOM)
            y = m.y + m.height - depth;
        else if (this.axis.position === Position.RIGHT)
            x = m.x + m.width - depth;
        if (this.axis.position !== Position.BOTTOM)
            y += this.topInset;
        this._root.set_position(x, y);
        this._root.set_size(w, h);
        this._rootPosition = [x, y];
        this._barCross = this.axis.edgeAtEnd ? 0 : g.margin;
        this._syncTrayStyle();
        this._placeEnd();
    }

    // ===================================================================
    // Encostar na borda quando houver janela maximizada
    // ===================================================================

    /** A opção "encostar na borda" vale para esta dock? */
    get _hugEnabled() {
        const g = this._geometry;
        return Boolean(g) && this.settings.get_boolean('hug-edge-when-maximized') &&
            !this.style.fullWidth && g.margin > 0;
    }

    /**
     * Com uma janela maximizada no monitor, a dock desliza até a borda (a
     * margem some); sem nenhuma, volta a flutuar. Quem desliza é a _bar
     * (fundo + ícones), com uma animação suave; o _root fica parado.
     *
     * A reserva de espaço (strut) NÃO depende disto: com a opção ligada ela
     * já é, o tempo todo, só a espessura da dock (ver strutRect). Assim a
     * janela maximiza direto até a dock, no mesmo instante, em vez de parar
     * na margem e esticar depois que a dock termina de deslizar.
     */
    syncHug() {
        const g = this._geometry;
        if (!g || this._destroyed)
            return;
        const wanted = this._hugEnabled &&
            this.manager.maximizeWatcher.hasMaximized(this.monitorIndex, this.axis.position);
        const target = wanted ? g.margin : 0;
        if (target === this._hugTarget)
            return;
        const first = this._hugTarget === null;
        this._hugTarget = target;
        const prop = this.axis.crossTranslation;
        // Em direção à borda é o contrário de "para longe dela".
        const value = -this.axis.awaySign * target;
        this._bar.remove_transition(prop);
        if (first || !animationsEnabled()) {
            this._bar[prop] = value;
            this.manager.queueIconGeometry();
            return;
        }
        this._bar.ease({
            [prop]: value,
            duration: HUG_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                this.manager.queueIconGeometry();
                this._settleSoon();
            },
        });
    }

    _onBarMoved() {
        this._placeStaticLayer();
        this.queueGlassRedraw(true);
        this._positionTooltip();
    }

    /** Deslocamento atual da barra em direção à borda (x, y). */
    get _barShift() {
        return [this._bar.translation_x, this._bar.translation_y];
    }

    /**
     * Área reservada às janelas. Com "encostar na borda" ligado, é só a
     * espessura da dock (a posição encostada), SEMPRE — mesmo enquanto ela
     * flutua. Só janelas que ocupam a tela até a dock usam essa faixa, e
     * com elas a dock já está encostada; então nada fica escondido.
     */
    get strutRect() {
        const {x, y, width, height} = this._hugStrutRect();
        // O Shell só aceita reserva (strut) que encoste numa borda da tela.
        // A dock superior fica ABAIXO da barra do GNOME, então estendemos a
        // reserva até o topo (a faixa da barra já é reservada mesmo). Sem
        // isso o Shell ignora a reserva e as janelas maximizadas ficam por
        // baixo da dock.
        if (this.axis.position === Position.TOP && y > this.monitor.y) {
            const inset = y - this.monitor.y;
            return {x, y: this.monitor.y, width, height: height + inset};
        }
        return {x, y, width, height};
    }

    _hugStrutRect() {
        const rect = this.dockRect;
        const hug = this._hugEnabled ? this._geometry.margin : 0;
        if (!hug)
            return rect;
        const {x, y, width, height} = rect;
        switch (this.axis.position) {
        case Position.BOTTOM: return {x, y: y + hug, width, height: height - hug};
        case Position.TOP: return {x, y, width, height: height - hug};
        case Position.LEFT: return {x, y, width: width - hug, height};
        default: return {x: x + hug, y, width: width - hug, height};
        }
    }

    /** Espaço reservado no fim da barra de tarefas (relógio ou bandeja). */
    _endLength() {
        if (!this._endActor)
            return 0;
        this._endActor.setVertical?.(this.axis.vertical);
        const [, , w, h] = this._endActor.get_preferred_size();
        return Math.ceil(this.axis.vertical ? h : w) + 12;
    }

    /** Espaço do começo do painel (indicador de workspaces e afins). */
    _startLength() {
        const box = this._startBox;
        if (!box || !this._panel?.hasStartItems())
            return 0;
        const [, , w, h] = box.get_preferred_size();
        return Math.ceil(this.axis.vertical ? h : w) + 8;
    }

    /** As caixas do painel ficam centralizadas na espessura da barra. */
    _syncTrayStyle() {
        if (!this._panel || !this._geometry)
            return;
        const thick = Math.max(24, this._geometry.thickness - 4);
        const css = this.axis.vertical ? `width: ${thick}px;` : `height: ${thick}px;`;
        this._startBox.set_style(css);
        this._endActor.set_style(css);
    }

    _placeEnd() {
        const actor = this._endActor;
        if (!actor)
            return;
        const g = this._geometry;
        const [, , w, h] = actor.get_preferred_size();
        const length = this.axis.vertical ? h : w;
        const thick = this.axis.vertical ? w : h;
        const [x, y] = this.axis.toXY(
            Math.round(this.monitorLength - length - 6),
            Math.round(this._barCross + (g.thickness - thick) / 2));
        actor.set_position(x, y);
        if (actor instanceof TaskbarClock)
            actor.set_style(this.look?.dark === false ? 'color: #1c1c1e;' : 'color: #f2f2f2;');
    }

    /** Põe o começo do painel em `main` (eixo da barra), centralizado. */
    _placeStartBox(main) {
        const g = this._geometry;
        const [, , w, h] = this._startBox.get_preferred_size();
        const thick = this.axis.vertical ? w : h;
        this._startBox.set_position(...this.axis.toXY(Math.round(main + 4),
            Math.round(this._barCross + (g.thickness - thick) / 2)));
    }

    get geometry() {
        return this._geometry;
    }

    get barCross() {
        return this._barCross;
    }

    /** Posiciona os itens em fila (sem a onda) e o fundo. */
    _layoutItems(animateMoves) {
        this._debugLayouts++;
        const g = this._geometry;
        const axis = this.axis;
        const total = this._totalLength(g);
        // Dock: centralizada. Barra de tarefas: alinhada no início.
        const start = this.style.align === 'start' ? 0 : Math.round((this.monitorLength - total) / 2);
        let cursor = start + g.endPadding;
        let count = 0;

        this._ensureWaveCapacity(this._order.length + 1);

        // Sem botão de aplicativos, os itens da esquerda da barra superior
        // abrem a barra.
        if (this._startLength() > 0 && !this._items.has('show-apps')) {
            this._placeStartBox(cursor);
            cursor += this._startLength();
        }

        const visible = this._order;
        for (let i = 0; i <= visible.length; i++) {
            if (i === this._placeholderIndex && this._placeholderGrowth > 0) {
                const length = g.cellLength * this._placeholderGrowth;
                cursor += length;
            }
            if (i === visible.length)
                break;

            const item = visible[i];
            const full = item.cellLength(g);
            const length = full * item.growth;
            item.baseMain = cursor;
            item.baseLength = length;
            item.waveIndex = count;
            this._waveStarts[count] = cursor;
            this._waveLengths[count] = length;
            count++;

            // A célula sempre tem o tamanho cheio; durante o "crescer",
            // ela fica centralizada no espaço (menor) que já ocupa.
            const mainPos = Math.round(cursor + (length - full) / 2);
            const [x, y] = axis.toXY(mainPos, this._barCross);
            const [w, h] = axis.toXY(full, g.thickness);
            item.setCellSize(w, h);
            item.layoutMain = mainPos;
            if (animateMoves && item.growth === 1 && item.mapped) {
                item.ease({x, y, duration: MOVE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            } else {
                item.remove_transition('x');
                item.remove_transition('y');
                item.set_position(x, y);
            }
            const growth = item.growth;
            item.opacity = Math.round(255 * Math.min(1, growth * 1.4));
            item.set_pivot_point(0.5, 0.5);
            item.set_scale(0.3 + 0.7 * growth, 0.3 + 0.7 * growth);
            cursor += length;

            // Barra fundida: os itens da esquerda da barra superior (ex.:
            // Atividades) ficam logo depois do botão de aplicativos.
            if (item.key === 'show-apps' && this._startLength() > 0) {
                this._placeStartBox(cursor);
                cursor += this._startLength();
            }
        }
        this._waveCount = count;
        // O fundo é DERIVADO de onde os itens foram postos: vai do começo até
        // a última célula, mais a folga da ponta. Não há outra conta.
        this._baseStart = start;
        // A barra de tarefas ocupa a borda inteira.
        this._baseEnd = this.style.fullWidth ? this.monitorLength : cursor + g.endPadding;
        this._applyReshape();
        this._magnifier.layoutChanged();
    }

    // ---------- Transição entre dois tamanhos ----------
    //
    // O layout novo vale na hora (nada é recalculado por quadro); o que anima
    // é a APARÊNCIA: fundo e ícones partem de como estavam e chegam juntos ao
    // lugar certo. Como os dois usam a mesma fração t, um ícone que está
    // dentro do fundo no começo e no fim está dentro o caminho todo.

    /** A dock está mudando de forma? (lib/coexist.js) */
    get animating() {
        return this._reshape !== null || Boolean(this._growClock?.playing) || this._magnifier.moving;
    }

    /** Como a dock está na tela agora (inclusive no meio de uma transição). */
    _captureShape() {
        if (!this._shown || !this._root.mapped || this.dragging || !animationsEnabled())
            return null;
        const items = new Map();
        for (const item of this._order) {
            // Quem acabou de entrar ainda não tem de onde partir.
            if (item.layoutMain === undefined || item.growth === 0)
                continue;
            const growth = 0.3 + 0.7 * item.growth;
            items.set(item, {
                x: item.x + item.width / 2, y: item.y + item.height / 2,
                size: item.scale_x / growth * this._geometry.iconSize,
            });
        }
        return {...this._shown, root: this._rootPosition, items};
    }

    _startReshape(before) {
        const [dx, dy] = [0, 1].map(i => before.root[i] - this._rootPosition[i]);
        const [dMain, dCross] = [this.axis.main(dx, dy), this.axis.vertical ? dx : dy];
        before.start += dMain;
        before.end += dMain;
        before.cross += dCross;
        for (const from of before.items.values()) {
            from.x += dx;
            from.y += dy;
            from.size /= this._geometry.iconSize;
        }
        this._reshapeClock ??= new SmoothClock(this._root, RESHAPE_MS,
            t => this._onReshapeFrame(t), () => this._finishReshape());
        // Já sai andando: arrastando o slider, cada passo recomeça a
        // transição, e começar do zero daria um quadro parado por passo.
        this._reshapeClock.restart(FIRST_STEP_MS);
        this._reshape = before;
        this._reshapeT = this._reshapeClock.progress;
    }

    _onReshapeFrame(t) {
        if (!this._reshape || this._destroyed)
            return;
        this._reshapeT = t;
        this._applyReshape();
        this._magnifier.refreshBackground();
        this.queueGlassRedraw(true);
    }

    /** O valor final é sempre aplicado, mesmo se a animação for cortada. */
    _finishReshape() {
        if (!this._reshape)
            return;
        this._reshapeClock.stop();
        this._reshape = null;
        this._settleSoon();
        // Com itens entrando ou saindo, o quadro deles já faz o layout.
        if (!this._destroyed && this._geometry && !this._growClock?.playing)
            this._layoutItems(false);
        this.queueGlassRedraw(true);
    }

    /** Põe os ícones no ponto atual da transição. */
    _applyReshape() {
        const r = this._reshape;
        if (!r)
            return;
        const left = 1 - this._reshapeT;
        for (const [item, from] of r.items) {
            if (!this._items.has(item.key) || item.layoutMain === undefined)
                continue;
            const [x, y] = this.axis.toXY(item.layoutMain, this._barCross);
            item.set_position(x + (from.x - x - item.width / 2) * left,
                y + (from.y - y - item.height / 2) * left);
            const scale = (0.3 + 0.7 * item.growth) * (1 + (from.size - 1) * left);
            item.set_scale(scale, scale);
        }
    }

    _ensureWaveCapacity(n) {
        if (this._waveStarts.length >= n)
            return;
        const size = Math.max(n, this._waveStarts.length * 2);
        this._waveStarts = new Float64Array(size);
        this._waveLengths = new Float64Array(size);
    }

    // Dados lidos pelo Magnifier (lib/magnifier.js).
    get waveCount() {
        return this._waveCount;
    }

    get waveStarts() {
        return this._waveStarts;
    }

    get waveLengths() {
        return this._waveLengths;
    }

    get baseStart() {
        return this._baseStart;
    }

    get baseEnd() {
        return this._baseEnd;
    }

    get orderedItems() {
        return this._order;
    }

    // ---------- Animação de entrada/saída ----------

    _startGrowAnimation() {
        for (const item of this._order)
            item.growFrom = item.growth;
        this._placeholderFrom = this._placeholderGrowth;

        this._growClock ??= new SmoothClock(this._root, GROW_MS,
            t => this._onGrowFrame(t, false), () => this._onGrowFrame(1, true));
        this._growClock.restart();
    }

    _onGrowFrame(t, done) {
        for (const item of this._order) {
            const target = item.targetGrowth ?? 1;
            item.growth = item.growFrom + (target - item.growFrom) * t;
        }
        const placeholderTarget = this._placeholderIndex >= 0 ? 1 : 0;
        this._placeholderGrowth = this._placeholderFrom +
            (placeholderTarget - this._placeholderFrom) * t;

        if (done) {
            for (const item of [...this._order]) {
                if (item.removing)
                    this._destroyItem(item);
            }
            // A mudança de tamanho que veio junto termina neste quadro também:
            // um layout só para as duas.
            if (this._reshape && this._reshapeT > 0.97) {
                this._reshapeClock.stop();
                this._reshape = null;
            }
            this.relayout();
            this._settleSoon();
            // Quem estava sob o mouse pode ter mudado de lugar.
            if (this._hovered)
                this._magnifier.wake();
        } else {
            this._layoutItems(false);
        }
    }

    // ===================================================================
    // Ampliação (onda)
    // ===================================================================

    _onMotion(event) {
        if (this.dragging || this._menu)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const [ok, lx, ly] = this._itemsLayer.transform_stage_point(x, y);
        if (!ok)
            return Clutter.EVENT_PROPAGATE;
        this._covered = false;
        if (!this._hovered)
            this._setHovered(true);
        this._aimAt(this.axis.main(lx, ly));
        return Clutter.EVENT_PROPAGATE;
    }

    /** Logo antes do próximo quadro (quando o que terminou já saiu de cena). */
    _settleSoon() {
        if (this._settleId)
            return;
        this._settleId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._settleId = 0;
            this.settled();
            return false;
        });
    }

    /** Os ícones desta barra ampliam? */
    get magnifies() {
        return this.style.magnification && (this._geometry?.maxScale ?? 1) > 1.001;
    }

    /** O relógio da ampliação parou (Magnifier): nada mais a vigiar. */
    magnifierStopped() {
        if (!this._hovered)
            this._watchPointer(false);
        this.settled();
    }

    /**
     * A dock acabou de se mexer: a faixa inteira dela é desenhada de novo,
     * uma vez. Assim nada de um quadro antigo (uma borda, uma divisória num
     * lugar em que já não está) sobra na tela em nenhuma placa de vídeo —
     * é o que o mouse fazia ao passar por cima. Custa um quadro, só agora.
     */
    settled() {
        if (this._destroyed || this.animating)
            return;
        this._root.queue_redraw();
        this._background.queue_redraw();
    }

    /** Só atualiza o ALVO da onda; o Magnifier anima a cada quadro. */
    _aimAt(main) {
        if (!this.magnifies)
            return;
        // Sobre um item que não amplia (o widget de música expandido), a
        // onda relaxa: senão ela empurraria o item para longe do mouse.
        const still = this._order.find(item => item.magnifies === false && !item.removing &&
            main >= item.baseMain && main <= item.baseMain + item.baseLength);
        if (still)
            this._magnifier.leave();
        else
            this._magnifier.pointerMoved(main);
    }

    /**
     * O ponteiro está na dock? Posição no eixo principal, ou null se está fora.
     * (Definição única, lib/hoverArea.js: o fundo, a parte dos ícones ampliados
     * que passa dele e uma folga pequena.)
     */
    pointerOnDock() {
        const [x, y] = global.get_pointer();
        const [sx, sy] = this._skin.get_transformed_position();
        const [sw, sh] = this._skin.get_transformed_size();
        const {vertical, position} = this.axis;
        const along = vertical ? y - sy : x - sx;
        let away;
        switch (position) {
        case Position.BOTTOM: away = sy - y; break;
        case Position.TOP: away = y - sy - sh; break;
        case Position.LEFT: away = x - sx - sw; break;
        default: away = sx - x;
        }
        const length = vertical ? sh : sw;
        const thickness = vertical ? sw : sh;
        const main = along + this._shown.start;
        const protrusion = away > 0 ? this._magnifier.protrusionAt(main) : 0;
        if (!isInside(along, away, length, thickness, protrusion))
            return null;
        // Dentro, mas com outra coisa na frente (um painel, outra extensão).
        if (this._covered && isInside(along, away, length, thickness, protrusion, 0))
            return null;
        return main;
    }

    /** Alguma outra coisa está com o ponteiro? (menu, arraste, diálogo…) */
    get _pointerTaken() {
        if (this.dragging || this._menu || !this._root.mapped)
            return true;
        const grab = global.stage.get_grab_actor();
        return Boolean(grab) && !grab.contains(this._root) && !this._root.contains(grab);
    }

    /** Chamado a cada quadro da ampliação: onde o ponteiro está AGORA. */
    followPointer() {
        if (!this._hovered || !this._shown)
            return;
        const main = this._pointerTaken ? null : this.pointerOnDock();
        if (main === null)
            this._setHovered(false);
        else if (main !== this._lastMain)
            this._aimAt(main);
        this._lastMain = main;
    }

    /** O cursor está sobre `actor` (ou um descendente dele)? */
    isPointerOver(actor) {
        const [x, y] = global.get_pointer();
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        return Boolean(picked && actor.contains(picked));
    }

    get hovered() {
        return this._hovered;
    }

    _setHovered(hovered) {
        if (this._hovered === hovered)
            return;
        this._hovered = hovered;
        if (hovered)
            this._watchPointer(true);
        if (!hovered) {
            this._hideTooltip();
            this._magnifier.leave();
        }
        this.autohide.sync();
    }

    /**
     * Autorreparo: com a dock ampliada o relógio está sempre rodando. Se ele
     * parou no meio (a tela dele sumiu), o próximo movimento do ponteiro, em
     * qualquer lugar, o religa. Só fica conectado enquanto há ampliação.
     */
    _watchPointer(on) {
        const tracker = global.backend.get_cursor_tracker();
        if (on && !this._pointerId) {
            this._pointerId = tracker.connect('position-invalidated', () => {
                if (this._magnifier.running)
                    return;
                if (this._hovered || this._magnifier.peak > 1.001)
                    this._magnifier.repair();
                else
                    this._watchPointer(false);
            });
        } else if (!on && this._pointerId) {
            tracker.disconnect(this._pointerId);
            this._pointerId = 0;
        }
    }

    /** Menu, leque, arraste: a ampliação volta ao normal, suavemente. */
    resetZoom() {
        this._hovered = false;
        this._magnifier.leave();
    }

    /** Posiciona o fundo entre `start` e `end` (chamado pelo Magnifier). */
    placeBackground(start, end) {
        const g = this._geometry;
        let cross = this._barCross, thickness = g.thickness;
        const r = this._reshape;
        if (r) {
            const left = 1 - this._reshapeT;
            start += (r.start - start) * left;
            end += (r.end - end) * left;
            cross += (r.cross - cross) * left;
            thickness += (r.thickness - thickness) * left;
        }
        start = Math.round(start);
        end = Math.round(end);
        const crossEnd = Math.round(cross + thickness);
        cross = Math.round(cross);
        thickness = crossEnd - cross;
        this._shown = {start, end, cross, thickness};

        // O envelope cobre até onde a onda consegue esticar o fundo (o
        // Magnifier calcula esse alcance a partir das opções) e, numa
        // transição, os dois tamanhos. Ele só muda quando o layout ou as
        // opções mudam — nunca a cada quadro.
        const reach = this._glassOn ? this._magnifier.backgroundReach : 0;
        const env = [
            Math.min(start, Math.floor(this._baseStart - reach), r?.start ?? start),
            Math.max(end, Math.ceil(this._baseEnd + reach), r?.end ?? end),
            Math.min(cross, this._barCross, r?.cross ?? cross),
            Math.max(crossEnd, this._barCross + g.thickness, r ? r.cross + r.thickness : crossEnd),
        ];
        if (!this._envelope || env.some((v, i) => v !== this._envelope[i])) {
            this._envelope = env;
            const [x, y] = this.axis.toXY(env[0], env[2]);
            const [w, h] = this.axis.toXY(env[1] - env[0], env[3] - env[2]);
            this._background.set_position(x, y);
            this._background.set_size(w, h);
            this._placeStaticLayer();
        }

        // O fundo visível, dentro do envelope.
        const [sx, sy] = this.axis.toXY(start - env[0], cross - env[2]);
        const [sw, sh] = this.axis.toXY(end - start, thickness);
        this._skin.set_position(sx, sy);
        this._skin.set_size(sw, sh);
        this._blurEffect.setMask(sx, sy, sw, sh);
        this._tip.follow();
    }

    // ---------- Modo debug: o vidro confere com o conteúdo? ----------
    //
    //   gsettings/dconf: /org/gnome/shell/extensions/orla-dock/debug-layout true
    //
    // Desligado, nada é conectado (custo zero). Ligado, toda mudança do fundo
    // agenda uma conferência; se divergir, avisa no log e corrige.

    syncDebug() {
        const on = this.settings.get_boolean('debug-layout');
        if (on === Boolean(this._debugIds))
            return;
        if (on) {
            const check = () => this._fitCheck.start(FIT_CHECK_MS, () => this._checkFit());
            this._debugIds = [this._skin, this._background].map(a => [a, a.connect('notify::allocation', check)]);
            // Mais de um layout no mesmo quadro é trabalho jogado fora.
            this._debugLayouts = 0;
            this._debugIds.push(...this._debugMagnifier());
            this._diagnostics = new DockDiagnostics(this);
            this._debugIds.push([global.stage, global.stage.connect('after-paint', () => {
                if (this._debugLayouts > 1)
                    console.warn(`Orla Dock: ${this._debugLayouts} layouts da dock no mesmo quadro`);
                this._debugLayouts = 0;
            })]);
            check();
        } else {
            this._debugIds.forEach(([a, id]) => a.disconnect(id));
            this._debugIds = null;
            this._diagnostics?.destroy();
            this._diagnostics = null;
            this._fitCheck.cancel();
        }
    }

    /**
     * A ampliação, medida por fora: o ponteiro saiu → a escala começou a cair →
     * chegou a 1. Avisa se demorar mais de um quadro, prender ou rodar à toa.
     */
    _debugMagnifier() {
        let outAt = 0, startAt = 0, last = 1, late = 0, idle = 0;
        return [[global.stage, global.stage.connect('after-paint', () => {
            const now = GLib.get_monotonic_time() / 1000;
            const peak = this._magnifier.peak;
            const out = this._shown && this._root.mapped ? this.pointerOnDock() === null : true;
            if (!out || peak <= 1) {
                if (outAt && startAt)
                    console.log(`Orla Dock: ampliação: começou a sair em ${(startAt - outAt).toFixed(0)} ms, ` +
                        `chegou a 1 em ${(now - outAt).toFixed(0)} ms`);
                outAt = startAt = late = 0;
            } else if (!outAt) {
                outAt = now;
                startAt = peak < last ? now : 0;
            } else if (peak < last - 0.0005) {
                startAt ||= now;
                late = 0;
            } else if (++late === 3) {
                console.warn(`Orla Dock: ampliação parada em ${peak.toFixed(2)} com o ponteiro fora; corrigindo`);
                this._magnifier.repair();
            }
            last = peak;
            idle = this._magnifier.running && !this._hovered && peak <= 1 ? idle + 1 : 0;
            if (idle === 10)
                console.warn('Orla Dock: o relógio da ampliação está rodando em repouso');
        })]];
    }

    /** As divergências (em texto) entre o vidro e o conteúdo; [] se não há. */
    fitProblems() {
        const g = this._geometry;
        const items = this._order;
        const problems = [];
        const off = (what, got, want) => {
            if (Math.abs(got - want) > 1)
                problems.push(`${what} ${got.toFixed(1)} ≠ ${want.toFixed(1)}`);
        };
        const vertical = this.axis.vertical;
        const skin = [this._background.x + this._skin.x, this._background.y + this._skin.y,
            this._skin.width, this._skin.height];
        const [start, cross] = vertical ? [skin[1], skin[0]] : [skin[0], skin[1]];
        const [length, thick] = vertical ? [skin[3], skin[2]] : [skin[2], skin[3]];
        off('borda', cross, this._barCross);
        off('espessura', thick, g.thickness);
        if (this.style.fullWidth) {
            off('início', start, 0);
            off('comprimento', length, this.monitorLength);
        } else if (items.length) {
            const main = item => vertical ? item.y : item.x;
            const size = item => vertical ? item.height : item.width;
            const last = items[items.length - 1];
            off('início', start, main(items[0]) - g.endPadding - this._leadingStart());
            off('fim', start + length, main(last) + size(last) + g.endPadding);
        }
        const mask = this._blurEffect.mask;
        [this._skin.x, this._skin.y, this._skin.width, this._skin.height].forEach((v, i) =>
            mask && off(`máscara[${i}]`, mask[i], v));
        return problems;
    }

    /** Espaço dos itens da barra superior quando eles abrem a barra. */
    _leadingStart() {
        return this._items.has('show-apps') ? 0 : this._startLength();
    }

    _checkFit() {
        if (this._destroyed || !this._geometry)
            return;
        // Em movimento não há o que conferir: tenta de novo depois.
        if (this._reshape || this._hovered || this._placeholderIndex >= 0 || this._magnifier.moving ||
            this._growClock?.playing || this._order.some(item => item.growth !== 1)) {
            this._fitCheck.start(FIT_CHECK_MS, () => this._checkFit());
            return;
        }
        const problems = this.fitProblems();
        if (!problems.length)
            return;
        console.warn(`Orla Dock: o vidro não bate com o conteúdo (${problems.join('; ')}); corrigindo`);
        this._envelope = null;
        this._layoutItems(false);
        this.queueGlassRedraw(true);
    }

    /** Destaca o app em foco (visível no modo barra de tarefas). */
    _syncFocus() {
        const focusApp = Shell.WindowTracker.get_default().focus_app;
        for (const item of this._order) {
            if (item instanceof AppIcon)
                item.setFocused(item.app === focusApp);
        }
    }

    // ===================================================================
    // Rótulo (tooltip)
    // ===================================================================

    get _tooltipItem() {
        return this._tip.item;
    }

    onItemHoverChanged(item) {
        if (item.hover && !this.dragging && !this._menu && !this._previews.visible &&
            item.labelText)
            this._tip.show(item);
        else if (!item.hover)
            this._tip.release(item);
    }

    _hideTooltip() {
        this._tip.hide();
    }

    /** Põe `actor` do lado de fora do ícone (acima, na dock inferior). */
    placeOutside(actor, item, spacing = 10, {rest = false} = {}) {
        const [x, y] = this.outsidePosition(actor, item, spacing, {rest});
        actor.set_position(x, y);
    }

    /** Onde `actor` fica do lado de fora do ícone, sem sair do monitor. */
    outsidePosition(actor, item, spacing = 10, {rest = false} = {}) {
        const ext = rest ? this.restIconExtents(item) : item._iconBin.get_transformed_extents();
        const [aw, ah] = actor.get_preferred_size().slice(2);
        const cx = ext.origin.x + ext.size.width / 2;
        const cy = ext.origin.y + ext.size.height / 2;
        let x, y;
        switch (this.axis.position) {
        case Position.BOTTOM: x = cx - aw / 2; y = ext.origin.y - ah - spacing; break;
        case Position.TOP: x = cx - aw / 2; y = ext.origin.y + ext.size.height + spacing; break;
        case Position.LEFT: x = ext.origin.x + ext.size.width + spacing; y = cy - ah / 2; break;
        default: x = ext.origin.x - aw - spacing; y = cy - ah / 2; break;
        }
        const m = this.monitor;
        x = Math.max(m.x + 4, Math.min(x, m.x + m.width - aw - 4));
        y = Math.max(m.y + 4, Math.min(y, m.y + m.height - ah - 4));
        return [Math.round(x), Math.round(y)];
    }

    _positionTooltip() {
        this._tip.follow();
    }

    // ===================================================================
    // Menus e miniaturas
    // ===================================================================

    openMenu(item, menu) {
        this._closeMenu();
        this.hidePreviews();
        this._hideTooltip();
        this.resetZoom();

        this._menu = menu;
        Main.uiGroup.add_child(menu.actor);
        this._menuManager.addMenu(menu);
        menu.connect('open-state-changed', (_m, open) => {
            if (!open && this._menu === menu) {
                this._menu = null;
                this.autohide.sync();
            }
        });
        // Destruímos o menu só depois da animação de fechar terminar.
        menu.connect('menu-closed', () => {
            this._menuManager.removeMenu(menu);
            menu.destroy();
        });
        this.manager.surfaceGlass.attach(menu.box, 'menus', {css: ''});
        // Aparece e some só com a opacidade (lib/popupMotion.js): o vidro é
        // desfocado uma vez, e não a cada quadro do deslize do GNOME.
        softenBoxPointer(menu._boxPointer);
        menu.open(BoxPointer.PopupAnimation.FULL);
        // O ícone ainda está voltando da ampliação: o menu aponta para onde ele
        // vai ficar, e não para onde está neste instante.
        const rect = item instanceof DockItem ? this.getItemIconRect(item) : null;
        if (rect) {
            this._menuAnchor.set_position(rect.x, rect.y);
            this._menuAnchor.set_size(rect.width, rect.height);
            menu._boxPointer?.setPosition(this._menuAnchor, menu._arrowAlignment);
        }
        this.autohide.sync();
    }

    /**
     * Anota (uma vez por quadro) que a área da dock mudou: o fundo e os
     * ícones, ampliados ou não. Popups ao lado dela continuam reaproveitando
     * o desfoque deles.
     */
    _noteDamage() {
        const damage = this.manager.damage;
        if (!damage || this._damageNoted || this._destroyed)
            return;
        this._damageNoted = true;
        global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._damageNoted = false;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
            for (const actor of [this._skin, ...this._order.map(item => item._iconBin)]) {
                if (!actor?.mapped)
                    continue;
                const ext = actor.get_transformed_extents();
                x1 = Math.min(x1, ext.origin.x);
                y1 = Math.min(y1, ext.origin.y);
                x2 = Math.max(x2, ext.origin.x + ext.size.width);
                y2 = Math.max(y2, ext.origin.y + ext.size.height);
            }
            // (O reflexo e o indicador ficam dentro da área da dock e dos
            // ícones. Sem folga: os popups ficam a poucos pixels dela.)
            damage.bumpAt(x2 > x1 ? {x: x1, y: y1, width: x2 - x1, height: y2 - y1} : null, this);
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * O que fica na frente do vidro da dock: os itens e os popups da Orla
     * à mostra (menus, rótulo, prévias, pilhas, menu iniciar) — onde estão
     * agora e onde estavam da vez anterior (um ícone encolhendo ou um popup
     * que sumiu deixam o lugar antigo para redesenhar, e ele também era
     * desenho da frente).
     */
    _frontRects() {
        const rects = [];
        const add = actor => {
            if (!actor?.mapped || actor.get_paint_opacity() === 0)
                return;
            const ext = actor.get_transformed_extents();
            rects.push({x: ext.origin.x, y: ext.origin.y, width: ext.size.width, height: ext.size.height});
        };
        // O popup inteiro (o balão de um menu, com a seta), e não só a
        // parte com vidro.
        const top = actor => {
            let a = actor;
            while (a.get_parent() && a.get_parent() !== Main.uiGroup && a.get_parent() !== global.stage)
                a = a.get_parent();
            return a;
        };
        // O item e o que pode passar da área dele: o ícone ampliado, o
        // reflexo e o indicador.
        for (const item of this._order) {
            add(item);
            add(item._iconBin);
            add(item._reflection);
            add(item._indicator);
        }
        for (const actor of this.manager.surfaceGlass.actors())
            add(top(actor));
        for (const item of this._order) {
            const popup = item._popup;
            if (popup?.mapped && popup.get_paint_opacity() > 0)
                popup.get_children().forEach(content => content.get_children().forEach(add));
        }
        add(this.manager.startMenuFrame);
        const all = rects.concat(this._prevFront ?? []);
        this._prevFront = rects;
        return all;
    }

    /** Menu da própria dock (posição, estilo, ocultação…). */
    openDockMenu(sourceActor) {
        this.openMenu(sourceActor, new DockMenu(sourceActor, this));
    }

    _closeMenu() {
        if (!this._menu)
            return;
        const menu = this._menu;
        this._menu = null;
        this._menuManager.removeMenu(menu);
        menu.destroy();
    }

    get busy() {
        return Boolean(this._menu) || this._previews.visible || this.dragging ||
            this._order.some(item => item.popupOpen) ||
            Boolean(this._panel?.busy || this.manager.startMenuOpenAt(this) || this.manager.musicCardOpenAt(this));
    }

    showPreviews(appIcon, persistent) {
        this._hideTooltip();
        this._previews.show(appIcon, persistent);
        this.autohide.sync();
    }

    hidePreviews() {
        this._previews.hide();
    }

    onPopupClosed() {
        this.autohide.sync();
    }

    // ===================================================================
    // Arrastar e soltar
    // ===================================================================

    onDragBegin(item) {
        this.dragging = true;
        this._dragSource = item;
        this._dragDropped = null;
        this._hideTooltip();
        this.hidePreviews();
        this.resetZoom();
        this._addDragMonitor();

        // Um app fixado sendo arrastado: o lugar dele vira o "buraco".
        if (item instanceof AppIcon && this.manager.appTracker.isPinned(item.app)) {
            item.targetGrowth = 0;
            this._setPlaceholder(this._order.indexOf(item), item);
        }
        this.autohide.sync();
    }

    onDragCancelled(item) {
        // Soltou fora da dock um app fixado → remove com "fumacinha".
        const drop = this._dragDropped;
        const pinnedApp = item instanceof AppIcon && this.manager.appTracker.isPinned(item.app);
        // Conferimos também a geometria: soltar em qualquer ponto da faixa da
        // dock nunca remove o app.
        if (drop && pinnedApp && !this._root.contains(drop.targetActor) &&
            !this.pointerInDockRect()) {
            const [x, y] = global.get_pointer();
            poof(x, y, this._geometry.iconSize);
            // Destruir o ator arrastado faz o dnd.js encerrar sem a animação
            // de "voltar para o lugar".
            drop.dropActor?.destroy();
            this.manager.appTracker.unpin(item.app.get_id());
        }
    }

    onDragEnd(item) {
        this.dragging = false;
        this._dragSource = null;
        this._dragDropped = null;
        this._removeDragMonitor();
        if (item && !item.removing)
            item.targetGrowth = 1;
        this._setPlaceholder(-1);
        this.autohide.sync();
    }

    // Arrastes que começam fora da dock (ex.: da grade de apps do GNOME).
    onExternalDragBegin() {
        this._addDragMonitor();
        this.autohide.sync();
    }

    onExternalDragEnd() {
        this._removeDragMonitor();
        this._setPlaceholder(-1);
        this.autohide.sync();
    }

    _addDragMonitor() {
        if (this._dragMonitor)
            return;
        // Um "drag monitor" é avisado de todo movimento durante qualquer
        // arraste, mesmo fora da dock. Usamos para tirar o "buraco" quando
        // o cursor sai da dock e para saber onde o item foi solto.
        this._dragMonitor = {
            dragMotion: event => {
                if (!this._root.contains(event.targetActor))
                    this._setPlaceholder(-1);
                return DND.DragMotionResult.CONTINUE;
            },
            dragDrop: event => {
                this._dragDropped = event;
                return DND.DragDropResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._dragMonitor);
    }

    _removeDragMonitor() {
        if (!this._dragMonitor)
            return;
        DND.removeDragMonitor(this._dragMonitor);
        this._dragMonitor = null;
    }

    _pinnedItems() {
        return this._order.filter(item => item instanceof AppIcon && !item.removing &&
            this.manager.appTracker.isPinned(item.app));
    }

    /** Índice (em _order) onde começa a seção de fixados. */
    _pinnedSectionStart() {
        const first = this._pinnedItems()[0];
        if (first)
            return this._order.indexOf(first);
        // Sem fixados: logo depois do botão da grade de apps (se houver).
        return this._order.filter(item => item instanceof ShowAppsItem).length;
    }

    _setPlaceholder(index, sourceItem = null) {
        if (index === this._placeholderIndex)
            return;
        this._placeholderIndex = index;
        this._placeholderSource = sourceItem;
        this._startGrowAnimation();
    }

    /** Chamado pelo dnd.js enquanto algo é arrastado sobre a dock. */
    handleDragOver(source, _dragActor, x, y, _time) {
        const app = source?.app;
        if (!app || !app.get_app_info() || source instanceof WindowItem)
            return DND.DragMotionResult.CONTINUE;

        // Em qual posição, entre os fixados, o app cairia?
        const main = this.axis.main(x, y);
        const pinned = this._pinnedItems().filter(item => item !== source);
        let index = pinned.length;
        for (let i = 0; i < pinned.length; i++) {
            const item = pinned[i];
            if (main < item.baseMain + item.baseLength / 2) {
                index = i;
                break;
            }
        }
        // Converte para índice em _order (o buraco fica antes daquele item).
        let orderIndex;
        if (index < pinned.length)
            orderIndex = this._order.indexOf(pinned[index]);
        else if (pinned.length)
            orderIndex = this._order.indexOf(pinned[pinned.length - 1]) + 1;
        else
            orderIndex = this._pinnedSectionStart();

        this._dropPinnedIndex = index;
        this._setPlaceholder(orderIndex, source);
        return source instanceof DockItem
            ? DND.DragMotionResult.MOVE_DROP
            : DND.DragMotionResult.COPY_DROP;
    }

    acceptDrop(source, _dragActor, _x, _y, _time) {
        const app = source?.app;
        if (!app || !app.get_app_info() || this._placeholderIndex < 0 ||
            source instanceof WindowItem)
            return false;
        const index = this._dropPinnedIndex ?? -1;
        this._setPlaceholder(-1);
        this.manager.appTracker.pinAt(app.get_id(), index);
        return true;
    }

    // ===================================================================
    // Geometria para o efeito de minimizar
    // ===================================================================

    /** Retângulo do ícone de `item` em repouso, em coordenadas da tela. */
    /**
     * Onde o ícone fica em REPOUSO (sem ampliação), no formato de
     * get_transformed_extents(). Quem abre ao clicar (pilhas) usa isto: no
     * clique o ícone ainda está ampliado e levantado, e a ampliação só começa
     * a voltar ali.
     */
    restIconExtents(item) {
        const rect = this.getItemIconRect(item);
        if (!rect)
            return item._iconBin.get_transformed_extents();
        return {origin: {x: rect.x, y: rect.y}, size: {width: rect.width, height: rect.height}};
    }

    getItemIconRect(item) {
        const g = this._geometry;
        if (!g || !this._rootPosition || this._destroyed)
            return null;
        const [rx, ry] = this._rootPosition;
        const [x, y] = this.axis.toXY(item.layoutMain + g.gap, this._barCross + g.iconCross);
        const [bx, by] = this._barShift;
        return {x: rx + x + bx, y: ry + y + by, width: g.iconSize, height: g.iconSize};
    }

    /** O cursor está na faixa da dock (incluindo a margem até a borda)? */
    pointerInDockRect() {
        const [px, py] = global.get_pointer();
        const {x, y, width, height} = this.dockRect;
        return px >= x && px < x + width && py >= y && py < y + height;
    }

    get dockRect() {
        const [x, y] = this._rootPosition;
        const [w, h] = this._root.get_size();
        return {x, y, width: w, height: h};
    }
}
