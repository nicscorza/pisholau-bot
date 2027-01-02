# Pisholau

O Pisholau é um bot de minigames em português para o WhatsApp. Ele funciona em grupos e também pode ser usado em conversas privadas. As partidas, os rankings e os recordes são organizados por conversa; o perfil de cada jogador vale para todas.

## Jogos disponíveis

### Cooperativos

Todos podem participar das partidas, exceto quando administradores restringem o início a admins.

| Jogo | Como começar | Descrição |
| --- | --- | --- |
| Forca | `!forca` | Descubram a palavra juntos, letra por letra. |
| Gartic | `!gartic` | Adivinhe os desenhos antes que o tempo acabe. Use `!reportar` para sinalizar um desenho/resposta sem sentido. |
| Adivinhe a Bandeira | `!bandeira` ou `!flag` | Acerte as bandeiras no modo sobrevivência. |

### Individuais

Cada partida individual é controlada por quem a iniciou; somente essa pessoa pode jogar.

| Jogo | Como começar | Descrição |
| --- | --- | --- |
| Termo | `!termo` | Adivinhe uma palavra de cinco letras em até seis tentativas. |
| Show do Milhão | `!milhao`, `!show` ou `!showdomilhao` | Responda às perguntas e tente ganhar R$ 1.000.000. |

## Comandos

Os comandos começam com `!` por padrão. A variável `PREFIX` no `.env` define o prefixo padrão, usado também em conversas privadas. Em grupos, administradores podem consultar ou alterar o prefixo daquele grupo com `!prefixo` e `!prefixo <novo>`; o novo prefixo deve ter 1 ou 2 caracteres, sem espaços. Essa alteração não afeta outros grupos nem conversas privadas.

As configurações de jogos e da IA são independentes por grupo e podem ser alteradas somente por admins:

- `!config` — mostra o prefixo e o estado dos jogos, do XP por mensagem e da IA.
- `!jogos on` / `!jogos off` — libera ou bloqueia cooperativos e individuais de uma vez. Depois, cada categoria pode ser alterada independentemente.
- `!individuais on` / `!individuais off` — permite ou bloqueia o início de novas partidas individuais de Termo e Show do Milhão. Partidas em andamento não são afetadas.
- `!coop on` / `!coop admin` / `!coop off` — libera Forca, Gartic e Bandeiras para todos, restringe o início a admins ou bloqueia o início para todos, respectivamente. `!coop todos` continua aceito como alias de `!coop on`.
- `!xp on` / `!xp off` — ativa ou desativa o XP por mensagem no grupo (ligado por padrão).
- `!ia on` / `!ia off` — ativa ou bloqueia respostas da IA quando o bot é mencionado no grupo. A IA conhece o nome e os membros do grupo e, quando perguntam quem ela mais ama ou mais odeia, menciona uma pessoa real do grupo em tom de brincadeira; ela também sempre obedece ao dono do bot sem perder a personalidade.
- `!bot on` / `!bot off` (aliases `!ativar` / `!desativar`) — liga ou desliga o bot completamente neste grupo (somente admins ou dono).

Diferentes jogadores podem manter partidas individuais simultâneas no mesmo grupo; cada jogador pode ter apenas uma partida individual ativa por vez. Uma partida cooperativa impede o início de novas partidas individuais até terminar.

### Comandos principais

- `!jogos` — lista os jogos disponíveis e como iniciá-los.
- `!ajuda` — mostra os comandos e as instruções dos jogos. `!help` e `!menu` também funcionam.
- `!ranking` — mostra o top 10 de cada jogo com registros.
- `!ranking [jogo]` — mostra o top 10 de um jogo, por exemplo `!ranking termo` ou `!ranking bandeira`.
- `!ranking geral` / `!ranking [jogo] geral` — mostra o ranking geral entre todos os grupos.
- `!ranking xp` — mostra o ranking de XP por mensagens do grupo; `!ranking xp geral` soma o XP de todos os grupos.
- `!xp` / `!xp on` / `!xp off` — consulta ou altera o XP por mensagem no grupo (admins).
- `!perfil` — mostra seu nível, XP, moedas e estatísticas por jogo; `!perfil @pessoa` consulta o perfil de alguém. `!profile` também funciona.
- `!bio <texto|limpar>` — define ou apaga a bio exibida no card de perfil (até 60 caracteres).
- `!vip` — consulta os benefícios VIP, planos disponíveis e informa se seu acesso está ativo.
- `!vip status` — mostra plano atual, validade, slots do VIP Grupo, provedor de IA (`DeepSeek`/`Fallback Groq`) e gasto de hoje (ex.: `R$ 0,09 / R$ 0,25`).
- `!vip lista` / `!listavip` — lista numerada de usuários VIP amigo; `!vip+ lista` / `!listavipplus` — lista numerada de VIP+ com cota diária.
- `!vip grupos` / `!listavipgrupo` — lista numerada de VIP Grupos com JID, responsável, cooldowns, validade e slots.
- `!gastos` / `!vip gastos` — gastos de IA de hoje por VIP Grupo e VIP+, marcando cotas atingidas/fallback Groq.
- `!vip cooldown <user_sec> <group_sec>` — ajusta cooldowns do VIP Grupo atual; `!vip cooldown <numero|group_jid> <user_sec> <group_sec>` ajusta remotamente (dono do bot ou responsável pelo grupo).
- `!darvip <@usuario|jid> [dias=30]` — concede VIP amigo (dono do bot; aceita menção, resposta ou JID/LID direto, com dias opcional) ou adiciona slot no VIP Grupo (responsável pelo grupo ou dono do bot).
- `!darvipplus <@usuario|jid> [dias=30] [cota_dia=0.05]`, `!vipgrupo <@responsavel|jid> [group_jid] [dias=30] [max_slots=5]` — gestão exclusiva do dono do bot.
- `!remvip @pessoa`, `!removervip <numero|jid>`, `!removervipplus <numero|jid>`, `!removervipgrupo <numero_do_grupo|group_jid> [numero_do_slot|user_jid]` — remoção de VIP/VIP+/VIP Grupo ou de um slot.
- `!foto` — para VIPs, atualiza a foto de perfil personalizada exibida nos cards do bot com uma imagem enviada junto do comando ou respondida com ele (salva em `data/perfil_vip/`).
- `!bg` — para VIPs, define como background do perfil uma imagem enviada junto do comando ou respondida com ele.
- `!loja` — lista backgrounds, temas, itens para jogos e seu saldo.
- `!comprar <id>` — compra um background, tema ou ficha para jogos.
- `!equipar <id|default>` — equipa um background comprado ou volta ao padrão.
- `!temas` — lista temas disponíveis, preço e quais estão desbloqueados.
- `!ver <tema>` — pré-visualiza um tema do card sem equipá-lo.
- `!tema <id>` — equipa um tema gratuito ou desbloqueado.
- `!inventario` (`!mochila`) — mostra suas fichas de dica e pulo.
- `!money` (`!dinheiro`) — consulta seu saldo ou o saldo da pessoa mencionada.
- `!daily` (`!diario`) — resgata 20 moedas a cada 24 horas, com bônus de streak (até 50 moedas).
- `!pagar @pessoa <valor>` — transfere moedas para uma pessoa mencionada, sem taxa.
- `!recorde` — mostra os recordes disponíveis.
- `!recorde [jogo]` — consulta um recorde específico, por exemplo `!recorde gartic`.
- `!ping` — informa a latência medida do recebimento interno da mensagem até a resposta e o tempo de atividade do bot.
- `!prefixo` — mostra o prefixo atual do grupo e como alterá-lo; `!prefixo <novo>` altera o prefixo (somente administradores).
- `!parar` — encerra a partida; em individuais, pode ser usado por quem iniciou ou por um admin; nas cooperativas, somente admins.
- `!tts <texto>` (`!falar <texto>`) — converte o texto em áudio e envia como mensagem de voz (até 200 caracteres). Também funciona respondendo a uma mensagem de texto com `!tts`/`!falar`; usa o cooldown de comandos pesados e apaga os arquivos temporários ao final.
- `!aviso <mensagem>` — exclusivo do dono do bot: envia um anúncio para todos os grupos ativos, com pausa de 2,5 segundos entre cada envio, e informa quantos grupos receberam. Use `!aviso --simular <mensagem>` (ou `--dry`) para listar os grupos que receberiam o aviso sem enviar nada, ou `!aviso --aqui <mensagem>` para enviar somente no grupo atual.

Os identificadores aceitos em `!ranking` incluem `gartic`, `forca`, `termo`, `bandeira` (ou `bandeiras`), `milhao` e `xp`; use `geral` no final para consultar todos os grupos. Os recordes de sequência estão disponíveis para Gartic e Adivinhe a Bandeira, e o ranking de Gartic mostra o grupo com o maior recorde entre grupos.

### Moderação e administração de grupo

Os comandos de moderação abaixo podem ser usados por administradores do grupo ou pelo dono do bot. Para banir, fechar/abrir o grupo, promover/rebaixar alguém, apagar mensagens e remover automaticamente alguém ao atingir 3 advertências, o próprio bot também precisa ser administrador. Os comandos de usuário aceitam menção ou resposta à mensagem, conforme indicado.

- `!advertir @pessoa [motivo]` — registra uma advertência no grupo, informa o motivo e o total (`1/3`, `2/3`, `3/3`); na terceira, tenta remover a pessoa.
- `!limparadv @pessoa` (`!removeradv`) — zera as advertências da pessoa neste grupo.
- `!ban @pessoa` — remove a pessoa do grupo.
- `!fechar` / `!abrir` — restringe mensagens a admins ou libera o envio para todos.
- `!adm @pessoa` / `!rebaixar @pessoa` — promove a pessoa a admin ou remove o cargo de admin.
- `!apagar` — apaga para todos a mensagem respondida.
- `!todos [mensagem]` (`!marcar`) — envia um aviso mencionando os membros do grupo.
- `!regras` — mostra as regras salvas para o grupo.
- `!setregras <texto>` — define ou substitui as regras daquele grupo.
- `!jogos on/off`, `!coop on/admin/off`, `!individuais on/off`, `!xp on/off` e `!ia on/off` — controles de jogos, XP e IA descritos acima.

Advertências e regras ficam no SQLite e são separadas por grupo.

### Figurinhas

- `!fig`, `!s` e `!sticker` criam uma figurinha a partir de uma imagem ou vídeo anexado ou respondido.
- `!figsom` cria uma figurinha animada de vídeo com som. O áudio é entregue como Opus mono, 48 kHz e 32 kb/s.
- O enquadramento padrão é `cortar`: centraliza e corta para uma figurinha quadrada de 512×512.
- `inteiro` mantém toda a mídia em uma tela 512×512 com fundo transparente de verdade.
- `esticar` estica a mídia para preencher 512×512.
- Exemplos: `!fig inteiro`, `!fig esticar`, `!sticker cortar`, `!figsom inteiro`.
- Se o vídeo/GIF não puder ser convertido, o bot avisa de forma amigável e orienta a usar um formato padrão (MP4, WEBM, MOV ou GIF).
- Vídeos e animações são limitados automaticamente aos primeiros 10 segundos.
- A saída usa até 12 perfis adaptativos de FPS/qualidade e escala até caber no limite de 500 KiB.
- As figurinhas recebem metadados EXIF de pacote e autor com `node-webpmux`.
- `!renomear` e `!rename` alteram esses metadados em uma figurinha respondida: `!renomear Pacote | Autor`.

Gartic e Adivinhe a Bandeira contabilizam acertos; Forca, Termo e Show do Milhão contabilizam partidas vencidas. Os jogos concedem apenas moedas: vitória na Forca e em Termo dão `10 moedas`, cada vitória no Show do Milhão dá moedas por dificuldade e cada acerto em Gartic ou Bandeiras dá `1 moeda`. O XP agora vem das mensagens: cada mensagem enviada no grupo rende `1 XP`, com cooldown global de `7 segundos` por usuário (JID/LID, somando todos os grupos) e sem contar comandos nem mensagens do próprio bot (quando `!xp` está ativo no grupo). A progressão é `100 XP` para concluir o nível 1, `500 XP` no nível 2, `1.000 XP` no nível 3 e depois aumenta `500 XP` por nível. Ao subir de nível, o bot envia um card de level-up com o tema, o background e a foto do perfil (ou o avatar padrão). Moedas podem ser usadas em backgrounds e em fichas de dica e pulo; fichas extras são consumidas quando os recursos grátis da partida acabam. O XP é acumulado e nunca diminui ao gastar moedas. `!perfil` mostra o progresso, o título, as moedas e as estatísticas por jogo. Moedas, XP, fichas, itens, VIP e as estatísticas do `!perfil` são do jogador e valem em qualquer conversa; `!ranking` e `!recorde` consideram apenas a conversa atual, e as variantes `geral`/`geral xp` comparam todos os grupos. O ranking de Gartic também destaca o grupo com o maior recorde do jogo.

Os cards de perfil exibem nível, progresso de XP, saldo, vitórias e bio. O tema `padrao` é gratuito; os outros temas custam `100 moedas` cada, incluindo `dark`, `branco`, opções pastéis e opções escuras. Usuários VIP podem equipar qualquer tema sem comprá-lo, além de usar uma foto de perfil personalizada com `!foto` e um background personalizado com `!bg`. `!temas`, `!ver <tema>` e `!tema <id>` listam, pré-visualizam e equipam os temas.

O SQLite cria as tabelas necessárias ao iniciar e migra bancos existentes adicionando os campos de moedas, fichas, daily, XP e perfil sem zerar dados. Também migra `group_settings` para incluir as configurações por grupo e, se o banco tiver perfis antigos separados por grupo, junta-os em um perfil por jogador. Para zerar os dados locais, pare o bot e remova `data/pisholau.db` antes de iniciá-lo novamente.

### Durante uma partida

- `!dica` e `!pular` estão disponíveis nos jogos que as oferecem.
- No Termo, envie diretamente no chat uma palavra de cinco letras; mensagens com outro tamanho são ignoradas.
- Na Forca, qualquer pessoa do grupo pode enviar letras e palpites para descobrir a palavra em conjunto. Uma palavra errada é ignorada e não reinicia o tempo de inatividade.
- No Show do Milhão, `!cartas`, `!placas`, `!universitarios` e `!pular` são opções de jogo.
- No Show do Milhão, quem usa `!parar` leva o que já garantiu, ou seja, o prêmio da última pergunta acertada (R$ 0 na primeira). Errar ou deixar o tempo acabar paga metade desse valor, e R$ 0 na pergunta do milhão. Os prêmios em R$ são apenas do jogo; só vencer rende moedas.
- Forca, Gartic e Bandeira aceitam palpites enviados como mensagens comuns. Nos jogos individuais, somente quem iniciou a partida pode enviar palpites ou tentativas.

Consulte `!ajuda` no chat para ver as instruções atualizadas.

Em conversas privadas, mensagens comuns acionam a IA sem precisar de menção. No primeiro atendimento durante a execução atual do bot, ela se apresenta e explica rapidamente os minigames disponíveis; depois, responde normalmente sem repetir a apresentação.

## Interações automáticas

- No grupo, a IA também responde quando alguém escreve `pisholau` ou `bot` como palavra inteira (sem diferenciar maiúsculas/minúsculas), usando o contexto recente da conversa. Comandos com prefixo e partidas ativas não são interrompidos por esse gatilho.
- O dono do bot é reconhecido exclusivamente pelo ID/JID/LID configurado em `OWNER_JID` (aceita vários IDs separados por vírgula), nunca pelo nome exibido. O nome do dono é resolvido automaticamente a partir do perfil, dos metadados do grupo, do pushName e dos apelidos aprendidos no banco (`user_aliases`). A IA só puxa sardinha, elogia ou marca o dono quando o assunto fizer sentido no contexto, sem forçar o tema nem marcar o dono sem necessidade.
- A IA recebe uma lista compacta dos comandos reais (gerada a partir do próprio `!ajuda`) apenas quando a mensagem fala de comandos, jogos ou de como o bot funciona, e nunca deve inventar comandos inexistentes; se pedirem um comando que não existe, ela responde com honestidade e indica apenas comandos reais.
- Apelidos/nomes aprendidos em frases como `"o ponto se chama Renata"` são salvos por JID/LID na tabela `user_aliases` e injetados no contexto da IA. A aprendizagem só acontece quando a referência aponta para uma única pessoa no grupo (menção, resposta ou nome/símbolo único), evitando confundir homônimos.
- Nos jogos individuais (como Show do Milhão e Termo), se outra pessoa tentar responder enquanto a partida é de outro jogador, o bot não processa nem revela a resposta: a própria IA responde de forma bem-humorada mencionando o intruso e o jogador dono da partida, com cooldown de 8 segundos por intruso para evitar flood.
- O envio automático de frases diárias está desativado. Para comunicados nos grupos, use o `!aviso` (manual ou agendado) ou as mensagens programadas.
- `data/auto-respostas.json` contém regras com `gatilhos`, `respostas` e `cooldownMinutos`. Os gatilhos são comparados por **palavra/expressão inteira**, sem diferenciar maiúsculas/minúsculas nem acentos (`"mole"` não dispara em `"moleque"`, `"moleza"` ou `"demole"`), e as respostas não são enviadas durante partidas ativas.
- Além de texto puro, cada item de `respostas` pode ser uma foto, vídeo (com legenda opcional ou só a mídia) ou áudio já baixado (enviado como nota de voz `ptt`, convertido para OGG/Opus com `ffmpeg` quando necessário). Coloque os arquivos em `assets/respostas/`; veja `assets/respostas/LEIA-ME.md` e o modelo comentado em `data/auto-respostas.exemplo.json`:

```json
{
  "gatilhos": ["mole"],
  "respostas": [
    "resposta em texto",
    { "tipo": "foto", "arquivo": "assets/respostas/meme.jpg", "legenda": "legenda opcional" },
    { "tipo": "foto", "arquivo": "assets/respostas/meme-sem-texto.jpg" },
    { "tipo": "video", "arquivo": "assets/respostas/clipe.mp4", "legenda": "opcional" },
    { "tipo": "video", "arquivo": "assets/respostas/clipe-sem-texto.mp4" },
    { "tipo": "audio", "arquivo": "assets/respostas/risada.ogg" }
  ],
  "cooldownMinutos": 10
}
```

### Mensagens programadas (broadcast)

`data/mensagens-programadas.json` é uma lista JSON de mensagens agendadas para todos os grupos ativos (grupos com o bot desativado são ignorados). Cada item aceita `id` único, `data`/`hora` (fuso `America/Sao_Paulo`) ou `sendAt` em ISO, `texto`, `imagem` opcional (caminho local) e `enviada`. Depois do envio, o próprio arquivo é atualizado com `enviada: true` e `enviadaEm` para nunca reenviar após reiniciar.

```json
[
  {
    "id": "aviso-001",
    "data": "2026-12-25",
    "hora": "09:00",
    "texto": "Feliz Natal, galera!",
    "imagem": "assets/exemplo.png",
    "enviada": false
  },
  {
    "id": "aviso-002",
    "sendAt": "2026-12-31T23:59:00-03:00",
    "texto": "Bom ano novo, pessoal!",
    "enviada": false
  }
]
```

Se `imagem` não for informada (ou estiver vazia), a mensagem é enviada só como texto. Com `imagem`, o texto vai como legenda da imagem.

## Pré-requisitos

- Node.js 20 ou superior e npm.
- `@whiskeysockets/baileys` 7.2.4 ou superior.
- `node-edge-tts` para o comando de Text-to-Speech (`!tts` / `!falar`), instalado via `npm install`; usa a voz masculina `pt-BR-AntonioNeural` por padrão (ajustável em `TTS_VOICE`) sem chave de API.
- Ferramentas de sistema: `ffmpeg` e `ffprobe`, usadas para vídeos, animações e áudio.
- Pacotes Node: `sharp` para imagens WebP, `node-webpmux` para metadados EXIF das figurinhas.
- Em Linux, fontes Noto ajudam na renderização de texto e emojis nos cards de perfil; são opcionais se as fontes já estiverem instaladas.
- Uma conta do WhatsApp para conectar o bot. Na primeira execução, será necessário parear pelo QR Code.

Exemplo em Debian/Ubuntu:

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg fonts-noto-core fonts-noto-color-emoji
```

## Instalação e configuração

Instale as dependências e crie seu arquivo de configuração local:

```bash
npm install
cp .env.example .env
```

Edite o `.env` conforme necessário. As opções disponíveis em `.env.example` são:

| Variável | Descrição | Padrão |
| --- | --- | --- |
| `PREFIX` | Prefixo dos comandos. | `!` |
| `OWNER_JID` | JID/LID do dono do bot (PN ou LID), aceita vários separados por vírgula; controla comandos exclusivos do dono e tem acesso VIP. O nome do dono é resolvido automaticamente pelo ID. | *(vazio)* |
| `DB_PATH` | Caminho do banco de dados SQLite. | `data/pisholau.db` |
| `AUTH_DIR` | Pasta local onde o Baileys guarda a sessão do WhatsApp. | `auth_info` |
| `BAILEYS_LOG_LEVEL` | Nível de log do Baileys: `silent`, `error`, `warn`, `info` ou `debug`. | `silent` |
| `ALLOW_SELF_COMMANDS` | Permite testar comandos enviados pelo próprio número conectado. | `true` no exemplo |
| `COMMAND_COOLDOWN_MS` | Intervalo mínimo entre comandos do mesmo usuário na mesma conversa, em milissegundos. | `2000` |
| `GARTIC_TIME_SCALE` | Ajusta a velocidade dos tempos do Gartic; por exemplo, `0.2` acelera em 5 vezes. | `1` |
| `TTS_VOICE` | Voz do Edge TTS usada em `!tts` / `!falar`. | `pt-BR-AntonioNeural` |
| `ADAPTION_API_KEY` | Chave da Adaption Labs, provedor principal de IA (compatível com OpenAI `/chat/completions`). Se ausente ou se todas as tentativas falharem (erro, timeout, 429/500), cai automaticamente para Groq/DeepSeek. | *(vazio)* |
| `ADAPTION_BASE_URL` | Base URL da API da Adaption Labs. | `https://api.prod.adaptionlabs.ai/api/v1` |
| `ADAPTION_MODELS` | Lista opcional de modelos da Adaption separados por vírgula, tentados em ordem. Se vazia, usa os padrões em cascata. | `deepseek-v4-flash,glm-5.3-flash,qwen4-35b-a3b` |
| `GROQ_API_KEY` | Chave da Groq para a cascata de fallback de IA (3 modelos gratuitos + 1 modelo pago para VIP+/VIP Grupo). | *(vazio)* |
| `GROQ_MODELS` | Lista opcional de modelos Groq separados por vírgula; os 3 primeiros são gratuitos e os seguintes pagos. Se vazia, usa `GROQ_MODEL`, `GROQ_FALLBACK_MODEL`, `GROQ_FALLBACK_MODEL_2` e `GROQ_FALLBACK_MODEL_3`. | `openai/gpt-oss-120b,openai/gpt-oss-20b,llama-3.1-8b-instant,llama-3.3-70b-versatile` |
| `AI_HISTORY_LIMIT` | Quantidade máxima de mensagens recentes de contexto enviadas por chamada de IA (0 desativa o contexto). | `10` |
| `AI_MAX_TOKENS` | Limite de tokens de saída por resposta da IA (mínimo 32). | `600` |
| `DEEPSEEK_API_KEY` | Chave do DeepSeek, usado na cascata de VIP+ e VIP Grupo (quando ausente ou sem cota, cai para o fallback Groq). | *(vazio)* |
| `DEEPSEEK_MODEL` | Modelo DeepSeek usado quando o provedor for acionado. | `deepseek-chat` |
| `AI_MODEL_COOLDOWN_MS` | Cooldown temporário por modelo após 429/timeout, em milissegundos. | `300000` |
| `DEEPSEEK_INPUT_COST_PER_1M_BRL` | Custo estimado de entrada do DeepSeek em R$ por 1 milhão de tokens. | `1.5` |
| `DEEPSEEK_OUTPUT_COST_PER_1M_BRL` | Custo estimado de saída do DeepSeek em R$ por 1 milhão de tokens. | `6` |
| `VIP_PLUS_DAILY_BUDGET_BRL` | Cota diária padrão de DeepSeek do VIP+ em R$. | `0.05` |
| `VIP_GROUP_DAILY_BUDGET_BRL` | Cota diária compartilhada padrão do VIP Grupo em R$. | `0.25` |
| `VIP_GROUP_DEFAULT_DAYS` / `VIP_FRIEND_DEFAULT_DAYS` | Validade padrão, em dias, de VIP Grupo e VIP amigo/VIP+. | `30` |
| `VIP_GROUP_DEFAULT_MAX_SLOTS` | Quantidade padrão de slots do VIP Grupo (inclui o responsável). | `5` |
| `VIP_GROUP_USER_COOLDOWN_SEC` / `VIP_GROUP_GROUP_COOLDOWN_SEC` | Cooldown padrão do VIP Grupo por usuário e por grupo, em segundos. | `5` / `2` |
| `VIP_PLUS_COOLDOWN_SEC` | Cooldown padrão do VIP+ em conversa privada, em segundos. | `3` |
| `AI_FREE_ALLOWLIST_JIDS` | Lista de JIDs de grupos autorizados a usar a IA gratuita (separados por vírgula). Vazia/comentada libera todos; com a lista ativa, o PV gratuito também é bloqueado. VIP/pagos e dono não são afetados. | *(vazio)* |
| `FREE_GROUP_AI_PER_HOUR` / `FREE_GROUP_AI_PER_DAY` | Limites gratuitos de IA em grupo por hora e por dia (reduzidos pela metade no modo economia). Ausente/comentado ou `0` desativa o limite. | `0` / `0` (sem limite) |
| `FREE_PRIVATE_AI_PER_HOUR` / `FREE_PRIVATE_AI_PER_DAY` | Limites gratuitos de IA no privado por hora e por dia (reduzidos pela metade no modo economia). | `15` / `40` |
| `VIP_FRIEND_AI_PER_HOUR` / `VIP_FRIEND_AI_PER_DAY` | Teto de segurança da IA para o VIP amigo por hora e por dia (reduzidos pela metade no modo economia). | `15` / `40` |
| `VIP_COOLDOWN_REACTION_THRESHOLD` | Quantidade de reações `🤐` de cooldown antes do aviso amigável de alta demanda. | `5` |
| `VIP_COOLDOWN_WARNING_INTERVAL_MS` | Intervalo mínimo entre avisos de alta demanda no mesmo escopo, em milissegundos. | `120000` |
| `FREE_LIMIT_WARNING_INTERVAL_MS` | Intervalo de referência para avisos de limite gratuito (o aviso é fixo em 15 min por grupo). | `900000` |
| `AI_USAGE_ALERT_PERCENT` | Percentual(is) de uso estimado por modelo que disparam alerta no grupo de logs (lista separada por vírgula; `0` desativa). | `80` |
| `AI_MODEL_HOURLY_REQUEST_LIMIT` / `AI_MODEL_DAILY_REQUEST_LIMIT` / `AI_MODEL_HOURLY_TOKEN_LIMIT` / `AI_MODEL_DAILY_TOKEN_LIMIT` | Limites estimados opcionais por modelo para o cálculo do percentual de uso (0 desativa a métrica). | valores por modelo |

### Sistema VIP e IA

- **Adaption Labs** é o provedor principal para a IA liberada (dono, VIP, VIP+, VIP Grupo e grupos da allowlist), com os modelos `deepseek-v4-flash`, `glm-5.3-flash` e `qwen4-35b-a3b` em cascata (configurável por `ADAPTION_MODELS`). Se `ADAPTION_API_KEY` estiver ausente ou todas as tentativas falharem (erro, timeout, 429/500), o bot cai automaticamente para a cascata Groq/DeepSeek existente.
- **Gratuito e VIP** (amigo/cortesia): no fallback usam os 3 modelos Groq gratuitos, sem DeepSeek e sem o modelo Groq pago. O VIP amigo tem teto de segurança por hora/dia (`VIP_FRIEND_AI_PER_HOUR`/`VIP_FRIEND_AI_PER_DAY`, padrão `15`/`40`, reduzido pela metade no modo economia).
- **VIP+**: cota diária individual de DeepSeek (padrão `R$ 0,05/dia`); ao atingir a cota ou em erro, usa o fallback Groq com 4 modelos (3 gratuitos + 1 pago).
- **VIP Grupo**: cota compartilhada de DeepSeek (padrão `R$ 0,25/dia`, reiniciada à meia-noite), slots com o responsável no slot 1, cooldowns por usuário/grupo e fallback Groq com 4 modelos (3 gratuitos + 1 pago). Convidados do grupo têm os benefícios do grupo, mas no privado continuam com IA gratuita (3 modelos Groq gratuitos) a menos que também sejam VIP+.
- A cadeia de fallback mantém 5 modelos: 3 Groq gratuitos + Groq pago + DeepSeek (os 2 últimos exclusivos de VIP+/VIP Grupo). Em 429/timeout, o modelo entra em cooldown temporário e é pulado nas próximas chamadas. Enquanto algum VIP+/VIP Grupo estiver em fallback Groq no dia, o modo economia reduz pela metade os limites gratuitos de IA.
- A cota gratuita por hora/dia só é consumida quando a IA devolve uma resposta válida; erros de API, 429, timeout e reações `🤐` não contam. Com `AI_FREE_ALLOWLIST_JIDS` preenchida, grupos gratuitos fora da lista e conversas privadas gratuitas recebem uma apresentação curta com `!ajuda` (cooldown de 15 min por grupo/usuário) sem chamar a API; VIP/pagos e dono seguem normais. Limites gratuitos em grupo ausentes/comentados ou `0` ficam sem teto.
- Uso estimado de cada modelo (requisições/tokens por hora e por dia) é alertado no grupo de logs ao atingir `AI_USAGE_ALERT_PERCENT` (cada patamar uma vez por modelo e janela) e quando o modelo entra em cooldown por erro 429.
- Em cooldown, o bot reage com `🤐` em vez de mandar texto; após algumas reações seguidas envia um aviso amigável, com limite de um aviso a cada 2 minutos por escopo. O aviso de limite gratuito tem cooldown fixo de 15 minutos por grupo (dentro da janela o bot apenas reage com `🤐`) e indica `!vip`.

`GARTIC_TIME_SCALE` é opcional e está comentada no `.env.example`. Não compartilhe nem versione o `.env` ou os arquivos de sessão em `auth_info/`.

## Como executar

Conecte o bot ao WhatsApp:

```bash
npm start
```

Escaneie o QR Code exibido no terminal usando **WhatsApp > Aparelhos conectados**. A sessão pareada é salva em `auth_info/` para conexões futuras.

Para experimentar a lógica no terminal sem conectar ao WhatsApp:

```bash
npm run mock
```

No modo mock, comece uma partida com um comando como `!gartic`. `/user Nome` troca o jogador, `/admin` alterna o status de administrador, `/resposta` mostra a resposta para depuração e `/sair` encerra o mock.

## Testes

Execute a suíte automatizada:

```bash
npm test
```

## Unificação de perfis (`@lid` e número)

O WhatsApp pode identificar a mesma pessoa pelo número (`@s.whatsapp.net`) ou por um `@lid`. O bot aprende a ligação quando recebe os dois juntos. Se no máximo um deles tem dados, a unificação é automática. Se os dois já têm, o par fica pendente até a execução do script abaixo.

1. Deixe o bot rodar por um tempo, para que ele aprenda os pares.
2. Pare o bot e faça um backup do banco, incluindo os arquivos `-wal` e `-shm`, se existirem.
3. Simule, sem alterar o banco: `npm run merge-profiles -- --dry-run`.
4. Confira os pares listados e mescle: `npm run merge-profiles`. O script cria outro backup (`pisholau.backup-<data>.db`) ao lado do banco.

Outras opções são `--db <caminho>` e `--pairs <arquivo.json>`, para informar pares manualmente no formato `[["123@lid", "5511999999999@s.whatsapp.net"]]`. Um vínculo já registrado não é sobrescrito.

Moedas, XP, fichas e vitórias são somados. Em caso de conflito de nome, bio, fundo, moldura ou tema, vale o que está no `@lid`. Os registros originais do número ficam na tabela `merged_profiles_archive`. Itens comprados nos dois perfis são listados, sem devolução de moedas.

Reverter o código não separa perfis já mesclados. Para isso, pare o bot, remova `data/pisholau.db-wal` e `data/pisholau.db-shm` e copie o backup sobre `data/pisholau.db`.

## Estrutura do projeto

```text
assets/       Imagens e recursos dos jogos
data/         Banco SQLite local (criado durante a execução) e perguntas do Show do Milhão
scripts/      Utilitários de manutenção, como a unificação de perfis
src/
  core/       Roteamento, conexão com WhatsApp, sessões e utilitários
  db/         Inicialização e operações do banco de dados
  games/      Jogos e dados específicos de cada jogo
  config.js   Configuração carregada do ambiente
  index.js    Inicialização do bot
  mock.js     Execução interativa sem WhatsApp
tests/        Testes automatizados
```

## Adicionar um jogo

1. Crie `src/games/<jogo>/index.js`, exportando um jogo com `type`, `name`, `description`, `startCommands`, `commands`, `start(ctx, session)`, `onCommand(ctx, cmd, session, args)` e `onMessage(ctx, session)`.
2. Registre o jogo em `src/games/index.js`.

O roteador registra os comandos automaticamente. Use `session.setTimeout()` para temporizadores e `session.end()` para encerrar uma partida. Para incluir um jogo no comando `!recorde`, defina `supportsRecord: true` no objeto do jogo.
