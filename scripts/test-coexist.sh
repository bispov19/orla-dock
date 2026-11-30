#!/usr/bin/env bash
# Orla Dock
# Copyright (c) 2026 Vinícius de Souza Bispo
# Licensed under the MIT License with Attribution Requirement - see LICENSE file
# SPDX-License-Identifier: LicenseRef-MIT-Attribution
#
# Mede e testa a Orla Dock junto com a AeroLights num GNOME Shell descartável.
#
#   scripts/test-coexist.sh                      # todas as combinações
#   COMBOS="orla orla,aero" scripts/test-coexist.sh
#   CO_ROUNDS=30 CO_SIZES=32,49,96 scripts/test-coexist.sh
#
# Combinações: orla | aero | orla,aero | aero,orla (a ordem é a de ativação);
# sufixo "+genie" liga o genie (e a sombra) da AeroLights.
# Variáveis: AERO_DIR (pasta da AeroLights), CO_INI (opções da Orla), CO_APPS.

set -uo pipefail
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AERO_DIR="${AERO_DIR:-$(dirname "$PROJECT_DIR")/aerolights}"
COMBOS="${COMBOS:-orla aero orla,aero aero,orla orla,aero+genie}"
FAILS=0
glib-compile-schemas "$PROJECT_DIR/schemas"
[ -d "$AERO_DIR/schemas" ] && glib-compile-schemas "$AERO_DIR/schemas"

for COMBO in $COMBOS; do
    WORK="$(mktemp -d -t orla-coex-XXXXXX)"
    mkdir -p "$WORK"/{config,cache,runtime,home,data/gnome-shell/extensions}
    chmod 700 "$WORK/runtime"
    E="$WORK/data/gnome-shell/extensions"
    ln -s "$PROJECT_DIR" "$E/orla-dock@viniciusbispo19"
    ln -s "$AERO_DIR" "$E/aerolights@bispov19"
    ln -s "$PROJECT_DIR/tests/coexist/orla-coexist@local" "$E/orla-coexist@local"
    for x in ${CO_OTHERS:-}; do
        [ -e "$HOME/.local/share/gnome-shell/extensions/$x" ] && ln -s "$(readlink -f "$HOME/.local/share/gnome-shell/extensions/$x")" "$E/$x"
    done
    LIST=""
    for x in ${CO_OTHERS:-}; do LIST="$LIST'$x', "; done
    BASE="${COMBO%%+*}"
    for x in ${BASE//,/ }; do
        case "$x" in orla) LIST="$LIST'orla-dock@viniciusbispo19', ";; aero) LIST="$LIST'aerolights@bispov19', ";; esac
    done
    ln -s "$(command -v gnome-shell)" "$WORK/orla-test-shell"
    cat > "$WORK/session.sh" <<INNER
#!/usr/bin/env bash
dconf write /org/gnome/shell/enabled-extensions "[$LIST'orla-coexist@local']"
dconf write /org/gnome/shell/disable-user-extensions false
dconf write /org/gnome/shell/welcome-dialog-last-shown-version "'999'"
dconf write /org/gnome/desktop/interface/enable-hot-corners false
dconf write /org/gnome/desktop/wm/preferences/button-layout "'close,minimize,maximize:'"
[ -f "${CO_INI:-/nonexistent}" ] && dconf load /org/gnome/shell/extensions/orla-dock/ < "$CO_INI"
[[ "$COMBO" == *+genie* ]] && dconf write /org/gnome/shell/extensions/aerolights/buttons-only false
exec timeout ${CO_TIMEOUT:-1200} "$WORK/orla-test-shell" --headless --virtual-monitor ${CO_MONITOR:-2240x1400} --wayland --no-x11 --wayland-display=orla-coex --force-animations
INNER
    chmod +x "$WORK/session.sh"
    echo "==> $COMBO ($WORK)"
    env -i HOME="$WORK/home" USER="$USER" PATH="$PATH" LANG=pt_BR.UTF-8 XDG_RUNTIME_DIR="$WORK/runtime" \
        XDG_CONFIG_HOME="$WORK/config" XDG_DATA_HOME="$WORK/data" XDG_CACHE_HOME="$WORK/cache" \
        XDG_DATA_DIRS="${XDG_DATA_DIRS:-/usr/local/share:/usr/share}" SHELL_DEBUG=backtrace-warnings ELECTRON_OZONE_PLATFORM_HINT=wayland \
        CO_TAG="$COMBO" CO_ROUNDS="${CO_ROUNDS:-5}" CO_SIZES="${CO_SIZES:-49}" CO_ICONS="${CO_ICONS:-20}" \
        CO_APPS="${CO_APPS:-org.gnome.TextEditor.desktop}" CO_MODE="${CO_MODE:-}" CO_SCALE="${CO_SCALE:-}" CO_CYCLES="${CO_CYCLES:-30}" \
        dbus-run-session -- "$WORK/session.sh" > "$WORK/shell.log" 2>&1
    fusermount3 -u "$WORK/runtime/doc" 2>/dev/null
    grep -oE 'COEX (INFO|RES|SALTO|DEFORM|PROBLEMA|FIM|PASS|FAIL).*' "$WORK/shell.log" | sed 's/^COEX //'
    grep -q 'COEX DONE' "$WORK/shell.log" || { echo "FAIL $COMBO não chegou ao fim"; FAILS=$((FAILS + 1)); }
    grep -qE 'COEX (PROBLEMA|FAIL)' "$WORK/shell.log" && FAILS=$((FAILS + 1))
    W=$(grep -cE "extensions/(orla-dock@|aerolights@)|Can't update stage views actor (aerolights|orla)" "$WORK/shell.log")
    [ "$W" -gt 0 ] && { echo "AVISO $W linha(s) no log:"; grep -E "Can't update stage|JS ERROR|extensions/(orla-dock@|aerolights@)" "$WORK/shell.log" | grep -v "COEX" | sed 's/.*WARNING \*\*: [0-9:.]*//' | sort | uniq -c | sort -rn | head -8; FAILS=$((FAILS + 1)); }
done
[ "$FAILS" -eq 0 ] && echo "==> Tudo passou" || { echo "==> $FAILS falha(s)"; exit 1; }
