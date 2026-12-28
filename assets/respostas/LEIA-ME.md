# Respostas prontas com mídia

Coloque aqui as fotos, vídeos e áudios usados pelas frases prontas do Pisholau.
A configuração fica em `data/auto-respostas.json` (veja também `data/auto-respostas.exemplo.json`).

## Estrutura de uma regra

```json
{
  "gatilhos": ["mole"],
  "respostas": [
    "texto puro continua funcionando normalmente",
    { "tipo": "foto", "arquivo": "assets/respostas/meme.jpg", "legenda": "legenda opcional" },
    { "tipo": "foto", "arquivo": "assets/respostas/meme-sem-texto.jpg" },
    { "tipo": "video", "arquivo": "assets/respostas/clipe.mp4", "legenda": "legenda opcional" },
    { "tipo": "video", "arquivo": "assets/respostas/clipe-sem-texto.mp4" },
    { "tipo": "audio", "arquivo": "assets/respostas/risada.mp3" }
  ],
  "cooldownMinutos": 10
}
```

## Tipos aceitos

- **Texto:** uma string dentro de `respostas`, ex.: `"resposta em texto"`.
- **Foto:** `{ "tipo": "foto", "arquivo": "...", "legenda": "..." }`.
  - A `legenda` é opcional; sem ela, envia só a imagem.
  - Também aceita o alias `tipo: "imagem"`.
- **Vídeo:** `{ "tipo": "video", "arquivo": "...", "legenda": "..." }`.
  - A `legenda` é opcional; sem ela, envia só o vídeo.
- **Áudio:** `{ "tipo": "audio", "arquivo": "..." }`.
  - É enviado como nota de voz (`ptt: true`).
  - Se o arquivo não for OGG/Opus, o bot converte automaticamente com `ffmpeg` na hora do envio (o temporário é apagado em seguida).

## Caminhos

- Use caminhos relativos à raiz do projeto, ex.: `assets/respostas/risada.mp3`.
- Também é possível usar um caminho relativo à pasta do JSON de configuração (`data/`) ou um caminho absoluto.
- Formatos recomendados: imagem JPG/PNG/WEBP, vídeo MP4/WEBM/MOV e áudio OGG/Opus ou MP3.

## Gatilhos

Os gatilhos agora são comparados por **palavra/expressão inteira**, sem diferenciar maiúsculas/minúsculas
nem acentos. Assim, `"mole"` dispara em `"mole"` ou `"mole!"`, mas não em `"moleque"`, `"moleza"` ou
`"demole"`. Expressões com várias palavras também precisam aparecer inteiras, ex.: `"grupo mole"`.

## Observação

Cada item de `respostas` é sorteado quando a regra é acionada. Se um arquivo de mídia não existir,
aquele item é ignorado com aviso no log; os demais continuam valendo.
