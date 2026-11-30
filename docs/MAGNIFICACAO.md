# Ampliação dos ícones: regras que não podem mudar

Código: `lib/magnifier.js` (o relógio e a suavização), `lib/hoverArea.js` (dentro
ou fora), `lib/magnification.js` (o formato da onda), `Dock.followPointer()`.

1. **A posição real do ponteiro, todo quadro.** Enquanto houver ampliação, um
   relógio único (`Clutter.Timeline`, no ritmo da tela) lê `global.get_pointer()`
   a cada quadro. Nunca a posição do último evento.
2. **A saída nunca depende de `leave-event`.** Quem decide é `isInside()`, uma
   função pura: o fundo, a parte do ícone ampliado que passa dele e uma folga
   fixa de 4 px (`SLACK`), igual para todos os lados. Fora disso o alvo é 1 já
   naquele quadro. `enter`/`leave`/`motion` só ligam o relógio mais cedo.
3. **Nada de timer, atraso ou "grace".** Um timer de 40 ms reiniciado a cada
   movimento foi exatamente o defeito: com o mouse andando, ele nunca vencia.
4. **Suavização independente da taxa de quadros**, sempre a partir do valor atual:
   `atual += (alvo − atual) × (1 − (1 − s)^(dt / 16,7))`. Entrada e saída usam a
   mesma conta; não há fila, reinício nem passagem do ponto. Um quadro atrasado
   anda no máximo 24 ms: atrasa, não pula. O primeiro quadro anda um quadro.
5. **Ninguém zera de uma vez.** Menu, leque e arraste usam `resetZoom()`, que
   relaxa. `Magnifier.reset()` é só para a dock fora da tela.
6. **Cada ícone leva a própria ampliação** quando itens entram, saem ou trocam de
   lugar (`_remap()`), e o alvo é recalculado no mesmo quadro.
7. **Parada limpa:** ponteiro fora e todos os canais exatamente em repouso → o
   relógio para e o sinal do ponteiro é desconectado. Custo zero em repouso.
8. **Sem alocação de atores nem relayout por quadro:** só escala, translação e
   rotação, e só o que mudou.
9. **A parte do ícone que passa da dock é dela:** conta como dentro e é clicável
   (`_iconBin` é reativo).

## Outra coisa com o ponteiro

Conta como fora: menu aberto, arraste, outro ator que capturou a entrada
(diálogo modal), outro ator na frente da dock e a dock fora da tela.

## Autorreparo e depuração

- Se o relógio parar no meio, o próximo movimento do ponteiro em qualquer lugar o
  religa (`Dock._watchPointer`, conectado só enquanto há ampliação).
- `dconf write /org/gnome/shell/extensions/orla-dock/debug-layout true` registra
  quanto cada saída levou para começar e terminar, avisa e corrige escala presa, e
  avisa se o relógio rodar em repouso.

## Antes de mudar algo aqui

`./scripts/test-magnification.sh` tem que passar inteiro. Ele falha se a escala não
começar a cair no primeiro quadro desenhado depois da saída, se algo pular ou prender.
