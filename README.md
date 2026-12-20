# Pisholau

Bot de minigames para grupos de WhatsApp (pt-BR). Jogo da v1.0: **Gartic por imagem**.

```bash
npm install
cp .env.example .env
npm run mock     # testa a lógica no terminal, sem WhatsApp
npm test         # testes de normalização/Levenshtein
npm start        # conecta no WhatsApp (QR Code no terminal)
```

## Como adicionar um novo jogo
1. Crie `src/games/<jogo>/index.js` exportando um objeto com:
   `type`, `name`, `description`, `startCommands`, `commands`, `start(ctx, session)`,
   `onCommand(ctx, cmd, session, args)` e `onMessage(ctx, session)`.
2. Registre-o em `src/games/index.js`.
O router descobre os comandos sozinho. Use `session.setTimeout()` para timers e `session.end()` para terminar.

## Modo mock
`/user Nome` troca o jogador · `/resposta` mostra a resposta (debug) · `/sair` encerra.
