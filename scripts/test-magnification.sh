#!/usr/bin/env bash
# Orla Dock
# Copyright (c) 2026 Vinícius de Souza Bispo
# Licensed under the MIT License with Attribution Requirement - see LICENSE file
# SPDX-License-Identifier: LicenseRef-MIT-Attribution
#
# A ampliação termina quando o ponteiro sai? (docs/MAGNIFICACAO.md)
# Passa o mouse e sai por todos os lados e velocidades, em vários tamanhos,
# posições e escalas, sozinha e com as outras extensões.
#
#   ./scripts/test-magnification.sh           # tudo (uns 15 minutos)
#   ./scripts/test-magnification.sh --quick   # só a Orla, um tamanho
#
# WITH="uuid uuid": as outras extensões (padrão: AeroLights, Soft Corners e
# Blur my Shell, se instaladas).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
EXT="$HOME/.local/share/gnome-shell/extensions"
ALL=""
for x in ${WITH:-aerolights@bispov19 soft-corners@viniciusbispo19 blur-my-shell@aunetx}; do
    [ -e "$EXT/$x" ] && ALL="$ALL $x"
done
FAILS=0
run() {
    echo "==> $1"; shift
    env ORLA_TEST_ONLY=exit "$@" ./scripts/test-shell.sh | grep -E "^(FAIL|==>)|ampliação: (varrer|ponteiro parado)"
    [ "${PIPESTATUS[0]}" -eq 0 ] || FAILS=$((FAILS + 1))
}
if [ "${1:-}" = --quick ]; then
    run "só a Orla" ORLA_TEST_SHORT=1
else
    run "só a Orla, todos os lados e tamanhos" ORLA_TEST_MONITOR=1920x1080
    run "escalas 133% e 200%" ORLA_TEST_MONITOR=2240x1400 ORLA_TEST_SCALES=1.3333,2
    run "com a AeroLights" ORLA_TEST_MONITOR=1920x1080 ORLA_TEST_EXTRA="aerolights@bispov19" ORLA_TEST_SHORT=1
    run "com todas:$ALL" ORLA_TEST_MONITOR=2240x1400 ORLA_TEST_SCALES=1.3333 ORLA_TEST_EXTRA="$ALL"
fi
[ "$FAILS" -eq 0 ] && echo "==> Tudo passou" || { echo "==> $FAILS rodada(s) com falha"; exit 1; }
