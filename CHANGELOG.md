# Changelog

## 2.3.3

### Corrigido
- **O leque às vezes abria mais alto, com um vão de "arquivo fantasma" embaixo**: no clique o ícone
  da pilha ainda está ampliado e levantado pela onda do mouse, e o leque media a posição dele
  assim (57 px acima, quase a altura de um item). Agora o leque, a grade e a lista usam a posição
  do ícone em repouso: abrem sempre rentes à dock, no mesmo lugar, e o leque mostra todos os
  arquivos que cabem.

## 2.3.2

### Corrigido
- **O leque volta ao movimento original (2.1.1)**: todos os itens saem juntos de trás do ícone da
  pilha e cada um acima leva um pouco mais (220 ms o primeiro, +18 ms por item), desacelerando ao
  chegar e girando aos poucos até a inclinação dele; fechar é o mesmo movimento ao contrário, e o
  ícone da pilha volta junto com o leque. A 2.2.0 tinha espremido tudo em 200 ms com atraso entre
  os itens: o de cima atravessava a tela em menos de 100 ms, rápido e aos trancos. O leque continua
  pronto antes do clique (abre no mesmo quadro) e com as miniaturas nítidas.
- **Grade e lista voltam a sair da dock como na 2.1.1**: crescem de 92% até o tamanho cheio a partir
  do ícone da pilha, aparecendo junto (180 ms), e encolhem do mesmo jeito ao fechar. Na 2.2.0 elas
  só apareciam em fade, sem a sensação de sair do ícone.

## 2.3.1

### Corrigido
- **O leque volta a abrir e fechar como na 2.2.0**: o mesmo arco com a inclinação leve do macOS e o
  mesmo movimento (os itens saem de trás do ícone da pilha, em cascata, numa linha do tempo só). A
  versão 2.3.0 tinha trocado esse movimento por um que cresce a partir do ícone, menos fluido. As
  miniaturas nítidas da 2.3.0 continuam (com a margem transparente, ficam lisas mesmo inclinadas).

## 2.3.0

### Melhorado
- **Miniaturas nítidas nas pilhas** (leque, grade, lista e o ícone da pilha): cada miniatura é
  preparada uma vez, em segundo plano, com cantos arredondados, contorno fino e sombra leve, e
  guardada em `~/.cache/orla-dock/thumbnails` (refeita só quando o arquivo muda). Arquivos que
  ainda não tinham miniatura (nunca abertos no Arquivos) ganham uma, gerada pelo GNOME.
- Leque sem rotação e com abertura que cresce a partir do ícone (desfeito na 2.3.1).
- **Rótulo sem pulos**: aparece com fade subindo um pouquinho, desliza de um ícone para o outro em
  vez de sumir e reaparecer, e acompanha o ícone durante a ampliação.
- **Ampliação ao entrar e sair da dock** começa suave (sem o salto do primeiro quadro) e volta ao
  normal na hora.
- Durações, curvas e cascata ficam num lugar só (`lib/popupMotion.js`), usadas por todos.

## 2.2.0

### Melhorado
- **Popups mais suaves** (pilhas em leque, grade e lista, menus de clique direito, prévias de
  janelas, rótulos, Menu Iniciar), com qualquer material de vidro:
  - As pilhas são criadas uma vez e reaproveitadas: o conteúdo fica pronto em segundo plano e só
    é refeito quando os arquivos mudam. Antes, a grade de uma pasta com 200 arquivos era montada
    a cada clique (cerca de 54 ms, quadros travados); agora abre em cerca de 7 ms.
  - Os popups com vidro animam só a opacidade: o desfoque tem o tamanho final desde o primeiro
    quadro e não é refeito enquanto o popup cresce. O leque usa uma única linha do tempo para
    todos os ícones (deslocamento e opacidade), com atraso curto entre eles.
  - Os mesmos tempos em todos os popups e no AeroTask e no Aero Blur: 200 ms para abrir,
    150 ms para fechar. Abrir e fechar rápido cancela a animação anterior, sem sobras. Segue a
    opção de animações do GNOME.
  - O vidro guarda o desfoque e só o refaz quando algo muda atrás dele (uma janela, o fundo,
    a área de trabalho): um popup abrindo por cima da dock não faz a dock refazer o vidro.

## 2.1.1

### Corrigido
- **A faixa colorida na borda da dock**, com qualquer material. O GNOME redesenha só o trecho da
  tela que mudou (um ícone no hover). Fora dele, a tela ainda tem o quadro anterior, com os ícones,
  e o vidro copiava dali: as cores dos ícones entravam no desfoque e a lente da borda as juntava
  numa faixa. Agora, num redesenho parcial, o vidro reaproveita o último vidro certo e a dock
  inteira é redesenhada no quadro seguinte.
- **O nome do app acima do ícone saía embaralhado** (listras e pedaços de ícones no lugar do
  texto). O GNOME pinta todo rótulo numa textura à parte, onde o vidro não enxerga a tela; e o
  texto passava pela lente do Liquid Glass. Agora o rótulo se pinta direto na tela, o texto vai por
  cima do vidro, intacto, e o vidro aparece junto com ele na animação.
- A cor do texto dos rótulos, pilhas e prévias segue o material escolhido (texto escuro num
  material claro), e o véu de leitura segue a cor real do texto de cada superfície: nunca mais
  texto branco sobre vidro claro.

## 2.1.0

### Novo
- **Materiais** na aba Desfoque: Vidro Orla, **Liquid Glass nativo** (neutro, claro, escuro,
  personalizado), os estilos do Aero Blur com os mesmos valores, os estilos salvos nele e
  **Seguir o Aero Blur** (padrão). Prévia ao passar o mouse, Reverter, troca com transição curta.
- **Qualidade do efeito**: Alta, Equilibrada (padrão) ou Econômica.
- **Vidro nos menus da dock**: Menu Iniciar, menus de clique direito, pilhas, prévias de janelas e
  rótulos seguem a dock ou têm material próprio, com prévia, "Aplicar a todos" e "Restaurar padrão".
- Integração com o Aero Blur: um vidro só por ator (`aero-blur-skip`), troca ao vivo quando ele liga,
  desliga ou muda uma opção ([docs/AERO-BLUR.md](docs/AERO-BLUR.md)).
- Modo debug: o diagnóstico grava o que está de fato na tela em volta da dock.

### Corrigido
- A "lista" na dock: gravações e capturas de uma área mostravam a dock sem o vidro, só com o
  contorno e as divisórias; e a faixa da dock agora é redesenhada ao fim de cada movimento.
- A ampliação termina no instante em que o ponteiro sai da dock, por qualquer lado.
- Convivência com a AeroLights: sem pulos, travadas ou vidro pintado fora do quadro.
- Ícones de apps abertos ficavam mais altos que os outros.
