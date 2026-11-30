// Orla Dock
// Copyright (c) 2026 Vinícius de Souza Bispo
// Licensed under the MIT License with Attribution Requirement - see LICENSE file
// SPDX-License-Identifier: LicenseRef-MIT-Attribution
//
// hoverArea.js — "o ponteiro está na dock?", só com geometria (sem GNOME).
//
// É a ÚNICA definição de dentro e fora da ampliação. Não depende de eventos de
// saída (que se perdem) nem de tempo: só da posição real do ponteiro agora.

/** Folga em volta da dock, igual para todos os lados (px lógicos). */
export const SLACK = 4;

/**
 * @param {number} along - ponteiro no eixo principal, a partir do começo do fundo
 * @param {number} away - distância além da face de DENTRO do fundo (a voltada
 *   para a tela); negativa sobre ele
 * @param {number} length - comprimento do fundo
 * @param {number} thickness - espessura do fundo
 * @param {number} protrusion - quanto o ícone ampliado sob o ponteiro passa da
 *   face de dentro (0 se não há)
 * @param {number} slack
 * @returns {boolean}
 */
export function isInside(along, away, length, thickness, protrusion, slack = SLACK) {
    return away >= -thickness - slack && away <= Math.max(0, protrusion) + slack &&
        along >= -slack && along <= length + slack;
}
