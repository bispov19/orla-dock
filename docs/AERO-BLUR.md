# Orla Dock e Aero Blur: um vidro só

As duas extensões são do mesmo autor e trabalham como uma coisa só.

## Quem faz o quê

| | Com o Aero Blur ativo | Sem o Aero Blur |
|---|---|---|
| **Material** (estilo, preset, Liquid Glass, tom, desfoque, vibração, brilho) | O que a aba Desfoque da Orla escolher. O padrão, **Seguir o Aero Blur**, usa ao vivo o estilo do elemento "Dock" dele (`dash`); os menus da dock seguem o elemento "Outros menus" (`menus`), com o véu de leitura | O material escolhido na Orla. "Seguir o Aero Blur" vira o vidro clássico da Orla |
| **Desenho** do vidro da dock e dos menus da dock | A Orla (um efeito por ator) | A Orla |
| Vidro de tudo o que não é da Orla | O Aero Blur | — |

**Um ator nunca recebe dois vidros.** Todo ator da Orla com vidro leva a classe `aero-blur-skip`
(o contrato do Aero Blur, `INTEGRATION.md` dele): o Aero Blur não põe o dele por cima.

**Por que a Orla desenha, e não o Aero Blur:** o efeito do Aero Blur acompanha o tamanho do ator. A
dock muda de tamanho a cada quadro da ampliação; com ele, o desfoque seria refeito a cada quadro. O
vidro da Orla tem tamanho fixo durante a ampliação (só uma máscara se move), então nada é refeito.

## Como a Orla lê o Aero Blur

- `lib/aeroLink.js` (Shell): o Aero Blur está ativo (`Main.extensionManager`, estado ACTIVE)? Lê as
  opções dele direto do GSettings, pela pasta dele. Avisa quando ele liga, desliga, é recarregado ou
  muda uma opção: a dock e os menus abertos trocam de material na hora, com uma transição curta.
- `lib/material.js`: a mesma conta de estilo do Aero Blur (valores globais, preset do elemento,
  ajustes próprios), os 7 estilos prontos dele com os mesmos valores, e os presets salvos nele.
- `lib/aeroGlass.js`: o shader dos estilos do Aero Blur, adaptado fielmente do dele.

Nada disso depende de uma versão do Aero Blur: sem ele, ou com outra versão, vale o vidro da Orla.

## Materiais na aba Desfoque

Seguir o Aero Blur (se instalado) · Vidro (o clássico da Orla, com os looks Orla, Lente, Névoa,
Noite e Seda) · Liquid Glass (nativo: neutro, claro, escuro, personalizado) · os estilos do Aero
Blur (Padrão, Vidro, Blur simples, Acrílico, Fosco escuro, Névoa) · os estilos salvos no Aero Blur.

Cada menu e popup da dock (Menu Iniciar, menus de clique direito, pilhas de Downloads e Lixeira,
prévias de janelas, rótulos) segue a dock ou tem material próprio.

## Antes de mudar algo aqui

- `./scripts/test-shell.sh` (inclui materiais, superfícies e ligar/desligar o Aero Blur).
- No Aero Blur, `scripts/test-siblings.sh` (as três extensões juntas).
