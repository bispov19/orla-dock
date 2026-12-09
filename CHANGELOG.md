# Changelog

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
