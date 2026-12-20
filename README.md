# Pisholau

Bot de minigames para grupos de WhatsApp (pt-BR). Jogo da v1.0: **Gartic por imagem**.

```bash
npm install
cp .env.example .env
npm run mock     # testa a lógica no terminal, sem WhatsApp
npm test         # testes de normalização/Levenshtein
npm start        # conecta no WhatsApp (QR Code no terminal)
```

## Ranking e recordes

- `!ranking` mostra um bloco com o top 10 de cada jogo que já tenha registros.
- `!ranking <jogo>` mostra o top 10 daquele jogo. Identificadores disponíveis: `gartic`, `forca`, `termo`, `bandeira` (ou `bandeiras`) e `milhao`.
- Gartic e Bandeiras exibem contagens de acertos; Forca, Termo e Show do Milhão exibem vitórias.
- `!recorde` mostra os recordes de sequência de Gartic e Bandeiras; `!recorde gartic` ou `!recorde bandeira` consulta um deles.
- Vitórias são contabilizadas por resposta correta em Gartic/Bandeiras e por partida vencida nos demais jogos.

O SQLite cria o schema novo ao iniciar. Para recriar o banco local do zero e apagar os registros antigos, pare o bot e remova `data/pisholau.db` antes de iniciar novamente.

## Como adicionar um novo jogo
1. Crie `src/games/<jogo>/index.js` exportando um objeto com:
   `type`, `name`, `description`, `startCommands`, `commands`, `start(ctx, session)`,
   `onCommand(ctx, cmd, session, args)` e `onMessage(ctx, session)`.
2. Registre-o em `src/games/index.js`.
O router descobre os comandos sozinho. Use `session.setTimeout()` para timers e `session.end()` para terminar.

Para incluir um jogo no comando `!recorde`, defina `supportsRecord: true` no objeto registrado.

## Modo mock
`/user Nome` troca o jogador · `/resposta` mostra a resposta (debug) · `/sair` encerra.
