// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// popupMotion.js — o movimento dos popups da dock: UM lugar para durações,
// curvas e o jeito de abrir e fechar (os mesmos valores da AeroTask e do
// menu iniciar: abre em 200 ms desacelerando, fecha em 150 ms acelerando).
//
// POR QUE os popups com vidro só mudam a OPACIDADE. O vidro (o da Orla,
// lib/blur.js, e o do Aero Blur) copia a tela atrás do popup e a desfoca; o
// desfoque é REAPROVEITADO enquanto o popup fica no mesmo lugar e no mesmo
// tamanho e nada atrás muda (lib/damage.js). Deslizando ou encolhendo, cada
// quadro muda o lugar e o tamanho, e o desfoque inteiro era refeito a cada
// quadro. Só com a opacidade, o popup nasce no tamanho e no lugar finais: o
// desfoque é feito uma vez e a animação só "acende" o que já está pronto. O
// mesmo vale para o conteúdo (grade com 200 arquivos): nada é medido nem
// posicionado de novo durante a animação.
//
// O ease() do GNOME Shell respeita "Animações" desligadas (duração 0) e o
// fator de lentidão (GNOME_SHELL_SLOWDOWN_FACTOR).

import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';

export const OPEN_MS = 200;
export const OPEN_MODE = Clutter.AnimationMode.EASE_OUT_CUBIC;
export const CLOSE_MS = 150;
export const CLOSE_MODE = Clutter.AnimationMode.EASE_IN_QUAD;
// Rótulo sobre o ícone: aparece mais rápido (segue o ponteiro).
export const TOOLTIP_MS = 100;
// O rótulo, ao passar de um ícone para o outro, desliza (não salta), e
// aparece subindo um pouquinho, a partir da dock.
export const TOOLTIP_GLIDE_MS = 160;
export const TOOLTIP_RISE_PX = 6;
// Entre sair de um ícone e entrar no vizinho o rótulo espera um instante
// antes de sumir: sem isso ele piscava a cada troca.
export const TOOLTIP_GRACE_MS = 90;

// Leque: cada item sai do ícone da pilha até o lugar dele, crescendo e
// aparecendo, em cascata (o de cima sai primeiro); fechar é o mesmo
// movimento de trás para frente.
export const FAN_OPEN_MS = 280;
export const FAN_CLOSE_MS = 230;
export const FAN_STAGGER_MS = 14;

// Ampliação da dock: o "quanto ampliar" segue uma mola criticamente
// amortecida (começa com velocidade zero e não passa do ponto). Rigidez em
// rad/s: ~250 ms para chegar.
export const ZOOM_SPRING = 26;
// Voltando ao normal (saiu da dock), mais firme: sem demora para encolher.
export const ZOOM_SPRING_OUT = 44;

export const easeOutCubic = t => 1 - (1 - t) ** 3;
export const easeInQuad = t => t * t;
export const easeOutQuad = t => 1 - (1 - t) ** 2;

/** O fator de lentidão do GNOME (GNOME_SHELL_SLOWDOWN_FACTOR, Looking Glass). */
export function slowDown() {
    return St.Settings.get().slow_down_factor;
}

/**
 * Aparece (cancelando o que estiver em andamento: abrir e fechar rápido
 * nunca empilha animações; se estava sumindo, continua de onde está).
 *
 * @param {Clutter.Actor} actor
 * @param {object} [options] - {duration, onComplete}
 */
export function fadeIn(actor, {duration = OPEN_MS, onComplete = null} = {}) {
    actor.remove_all_transitions();
    actor.ease({
        opacity: 255,
        duration,
        mode: OPEN_MODE,
        onComplete: () => onComplete?.(),
    });
}

/**
 * Some; onComplete só quando terminou de verdade (interrompido por uma nova
 * abertura, não chama).
 *
 * @param {Clutter.Actor} actor
 * @param {object} [options] - {duration, onComplete}
 */
export function fadeOut(actor, {duration = CLOSE_MS, onComplete = null} = {}) {
    actor.remove_all_transitions();
    actor.ease({
        opacity: 0,
        duration,
        mode: CLOSE_MODE,
        onStopped: finished => {
            if (finished)
                onComplete?.();
        },
    });
}

/**
 * Troca, SÓ neste balão (um menu da dock), o abrir/fechar do GNOME (desliza
 * e encolhe) por um fade com as curvas daqui. Vale para qualquer chamada:
 * clique, teclado, Esc, troca de menu passando o mouse.
 *
 * @param {object} boxPointer - BoxPointer.BoxPointer do menu
 */
export function softenBoxPointer(boxPointer) {
    if (!boxPointer || boxPointer._orlaSoft)
        return;
    boxPointer._orlaSoft = true;
    const proto = Object.getPrototypeOf(boxPointer);

    boxPointer.open = function (animate, onComplete) {
        // Sem animação: o caminho do GNOME, intacto.
        proto.open.call(this, PopupAnimation.NONE, animate ? null : onComplete);
        if (!animate)
            return;
        // (O GNOME libera a entrada no fim da animação dele, de duração 0,
        // que o fade abaixo pode cancelar: liberamos aqui.)
        if (this._muteInput)
            this._muteInput.enabled = false;
        this.opacity = 0;
        fadeIn(this, {onComplete});
    };

    boxPointer.close = function (animate, onComplete) {
        if (!animate || !this.visible) {
            proto.close.call(this, PopupAnimation.NONE, onComplete);
            return;
        }
        // Como o GNOME: durante o fechamento, nada de cliques nem teclas.
        if (this._muteInput)
            this._muteInput.enabled = true;
        if (this._muteKeys)
            this._muteKeys.enabled = true;
        fadeOut(this, {onComplete: () => proto.close.call(this, PopupAnimation.NONE, onComplete)});
    };
}
