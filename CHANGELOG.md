# Changelog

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
