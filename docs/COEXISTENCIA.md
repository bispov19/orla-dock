# Convivência: Orla Dock e AeroLights

Contrato versão 1 (`orla.stateObj.coexist.version`). Este arquivo existe igual nos
dois projetos: mudou num, mude no outro.

## Quem é dono de quê

| O quê | Dono |
|---|---|
| Dock: posição, tamanho, vidro, ampliação, ícones | Orla Dock |
| Animação de minimizar e restaurar (Gênio ou Escala) | Orla Dock, se ativa; senão a AeroLights (se o genie dela estiver ligado); senão o GNOME |
| Botões de janela, máscara dos nativos, sombra | AeroLights |
| `window_actor`: opacidade, escala, posição, pivô | O Shell, ou quem estiver animando a janela naquele momento |

O genie da AeroLights vem **desligado** e não roda com a Orla ativa, qualquer que
seja o efeito escolhido nela.

## O que a Orla conta (só leitura)

```js
const orla = Main.extensionManager.lookup('orla-dock@viniciusbispo19')?.stateObj;
orla?.coexist?.ownsMinimize   // ela anima minimizar/restaurar
orla?.coexist?.animating      // a dock ou um Gênio está animando agora
window._orlaAnimating         // esta Meta.Window está num Gênio
```

Sem sinais, de propósito: quem precisa esperar confere antes de cada quadro
(`Meta.LaterType.BEFORE_REDRAW`) e só enquanto há o que esperar. Nunca com
timeout (`lib/orla.js` da AeroLights, classe `WhenIdle`).

## Regras

1. **Ninguém substitui métodos de `Main.wm`.** As duas só escutam sinais de
   `global.window_manager`. Para assumir uma animação, tire a janela de
   `Main.wm._minimizing`/`_unminimizing` e só continue se ela estava lá: quem
   chega depois não a encontra.
2. Se um dia for preciso substituir um método: guarde o original, chame-o
   sempre, e no `disable()` só restaure se o método atual ainda for o seu.
3. **Nunca pintar o palco fora do quadro** (`stage.paint_to_content` e
   parecidos) para ler uma janela. Pinta o vidro de todo mundo e trava a tela.
   Capture dentro do quadro, num framebuffer seu (`lib/sampler.js` da AeroLights).
4. **Nada pesado durante animação.** Leituras esperam tudo parar (exceto na
   abertura da janela, em que os nativos precisam ser cobertos), e contas longas
   rodam em fatias de 3 ms (`lib/slices.js`).
5. **Filho de `window_actor` não pode inflar a janela durante o Gênio.** Esconda
   com `visible = false`; só `opacity = 0` ainda aumenta a textura.
6. Geometria de janela é `frame_rect`/`buffer_rect`, nunca o tamanho dos filhos.
7. Um layout da dock por quadro. As animações dela avançam no máximo 24 ms por
   quadro (`SmoothClock`): uma travada de qualquer origem atrasa, não faz pular.
8. Atores: os da AeroLights têm `_aeroOwned` e nome `aerolights-*`. A outra
   extensão não mexe neles.
9. Todo efeito ou clone sai no fim, no cancelamento, quando a janela fecha ou sai
   de cena, e no `disable()`.

## Antes de mudar qualquer coisa nisto

- [ ] `scripts/test-coexist.sh` (na Orla) passa em todas as combinações.
- [ ] `CO_MODE=cycle COMBOS="orla,aero aero,orla" scripts/test-coexist.sh` passa.
- [ ] Os testes próprios das duas passam (`test-shell.sh`, `test-prefs.sh`, `check.sh`).
- [ ] Defeito novo: primeiro um teste que falha, depois a correção.
- [ ] `GenieAnimation` e `genieMath.js` continuam iguais nos dois (`check.sh` da AeroLights confere).

## Depurar

- Orla: `dconf write /org/gnome/shell/extensions/orla-dock/debug-layout true` avisa
  no log sobre vidro fora do lugar e mais de um layout por quadro.
- AeroLights: `scripts/geometry.sh` e a opção `debug-geometry`.
- Sempre ligados (só trabalham quando algo deu errado): Gênio órfão e janela
  opaca/escalada errada depois do Gênio são corrigidos e avisados no log.
