// Registro de jogos. Para adicionar um novo minigame: importe e inclua na lista.
import gartic from './gartic/index.js';
import { forcaGame } from './forca.js';
import { termoGame } from './termo.js';
import { bandeiraGame } from './bandeira.js';
import { milhaoGame } from './milhao.js';
import { akinatorGame } from './akinator.js';

export const games = [gartic, forcaGame, termoGame, bandeiraGame, milhaoGame, akinatorGame];
