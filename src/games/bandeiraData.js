// 195 países reconhecidos pela ONU (193 membros + Vaticano e Palestina).
// code: ISO alpha-2 minúsculo | name: nome em pt-BR | aliases: variações aceitas | continent: continente
// difficulty: 1 = fácil · 2 = médio · 3 = difícil (todo país que não está em EASY/MEDIUM)
const AF = 'África', AS = 'Ásia', EU = 'Europa', AN = 'América do Norte', AC = 'América Central', AS_ = 'América do Sul', OC = 'Oceania';

const EASY = new Set(
  ('br us jp fr de it es pt ar gb ca mx cn kr au in ru ua cu il sa th id ir ve ma ng jm').split(' '),
);
const MEDIUM = new Set(
  ('se no nl ch gr tr eg cl co uy py pe za pl be ie nz at dk fi cz hu bo ec pk ph vn my sg ke gh dz tn hr ro').split(' '),
);
const difficultyOf = (code) => (EASY.has(code) ? 1 : MEDIUM.has(code) ? 2 : 3);
const c = (code, name, continent, aliases = []) => ({ code, name, aliases, continent, difficulty: difficultyOf(code) });

export const countries = [
  // ---- África (54) ----
  c('dz', 'Argélia', AF), c('ao', 'Angola', AF), c('bj', 'Benin', AF, ['benim']), c('bw', 'Botsuana', AF, ['botswana']),
  c('bf', 'Burkina Faso', AF), c('bi', 'Burundi', AF), c('cv', 'Cabo Verde', AF), c('cm', 'Camarões', AF),
  c('cf', 'República Centro-Africana', AF, ['rca', 'centro africana', 'republica centro africana']),
  c('td', 'Chade', AF), c('km', 'Comores', AF),
  c('cg', 'República do Congo', AF, ['congo', 'congo brazzaville']),
  c('cd', 'República Democrática do Congo', AF, ['rdc', 'rd congo', 'congo kinshasa', 'zaire']),
  c('ci', 'Costa do Marfim', AF, ['cote d ivoire']), c('dj', 'Djibuti', AF, ['jibuti']), c('eg', 'Egito', AF),
  c('gq', 'Guiné Equatorial', AF), c('er', 'Eritreia', AF), c('sz', 'Essuatíni', AF, ['suazilandia', 'eswatini']),
  c('et', 'Etiópia', AF), c('ga', 'Gabão', AF), c('gm', 'Gâmbia', AF), c('gh', 'Gana', AF), c('gn', 'Guiné', AF),
  c('gw', 'Guiné-Bissau', AF, ['guine bissau']), c('ke', 'Quênia', AF, ['quenia', 'kenya']), c('ls', 'Lesoto', AF),
  c('lr', 'Libéria', AF), c('ly', 'Líbia', AF), c('mg', 'Madagascar', AF), c('mw', 'Malawi', AF, ['malaui']),
  c('ml', 'Mali', AF), c('mr', 'Mauritânia', AF), c('mu', 'Maurício', AF, ['ilhas mauricio']), c('ma', 'Marrocos', AF),
  c('mz', 'Moçambique', AF), c('na', 'Namíbia', AF), c('ne', 'Níger', AF), c('ng', 'Nigéria', AF),
  c('rw', 'Ruanda', AF), c('st', 'São Tomé e Príncipe', AF, ['sao tome', 'sao tome e principe']),
  c('sn', 'Senegal', AF), c('sc', 'Seicheles', AF), c('sl', 'Serra Leoa', AF), c('so', 'Somália', AF),
  c('za', 'África do Sul', AF), c('ss', 'Sudão do Sul', AF), c('sd', 'Sudão', AF), c('tz', 'Tanzânia', AF),
  c('tg', 'Togo', AF), c('tn', 'Tunísia', AF), c('ug', 'Uganda', AF), c('zm', 'Zâmbia', AF), c('zw', 'Zimbábue', AF),

  // ---- Ásia (47 + Palestina) ----
  c('af', 'Afeganistão', AS), c('sa', 'Arábia Saudita', AS), c('am', 'Armênia', AS), c('az', 'Azerbaijão', AS),
  c('bh', 'Bahrein', AS), c('bd', 'Bangladesh', AS), c('bt', 'Butão', AS), c('mm', 'Mianmar', AS, ['birmania', 'myanmar']),
  c('bn', 'Brunei', AS), c('kh', 'Camboja', AS), c('kz', 'Cazaquistão', AS), c('qa', 'Catar', AS, ['qatar']),
  c('cn', 'China', AS), c('cy', 'Chipre', AS), c('sg', 'Singapura', AS), c('kp', 'Coreia do Norte', AS),
  c('kr', 'Coreia do Sul', AS, ['coreia']), c('ae', 'Emirados Árabes Unidos', AS, ['eau', 'emirados', 'emirados arabes']),
  c('ph', 'Filipinas', AS), c('ge', 'Geórgia', AS), c('ye', 'Iêmen', AS, ['iemen']), c('in', 'Índia', AS),
  c('id', 'Indonésia', AS), c('ir', 'Irã', AS, ['ira']), c('iq', 'Iraque', AS), c('il', 'Israel', AS),
  c('jp', 'Japão', AS, ['japan']), c('jo', 'Jordânia', AS), c('kw', 'Kuwait', AS, ['cuaite']), c('la', 'Laos', AS),
  c('lb', 'Líbano', AS), c('my', 'Malásia', AS), c('mv', 'Maldivas', AS), c('mn', 'Mongólia', AS),
  c('np', 'Nepal', AS), c('om', 'Omã', AS), c('pk', 'Paquistão', AS), c('kg', 'Quirguistão', AS),
  c('lk', 'Sri Lanka', AS), c('sy', 'Síria', AS), c('tj', 'Tajiquistão', AS), c('th', 'Tailândia', AS),
  c('tl', 'Timor-Leste', AS, ['timor leste', 'timor']), c('tm', 'Turcomenistão', AS), c('tr', 'Turquia', AS),
  c('uz', 'Uzbequistão', AS), c('vn', 'Vietnã', AS, ['vietna', 'vietnam']), c('ps', 'Palestina', AS),

  // ---- Europa (43 + Vaticano) ----
  c('al', 'Albânia', EU), c('de', 'Alemanha', EU, ['germany']), c('ad', 'Andorra', EU), c('at', 'Áustria', EU),
  c('be', 'Bélgica', EU), c('by', 'Bielorrússia', EU, ['belarus', 'bielorussia']),
  c('ba', 'Bósnia e Herzegovina', EU, ['bosnia']), c('bg', 'Bulgária', EU), c('hr', 'Croácia', EU),
  c('dk', 'Dinamarca', EU), c('sk', 'Eslováquia', EU), c('si', 'Eslovênia', EU), c('es', 'Espanha', EU),
  c('ee', 'Estônia', EU), c('fi', 'Finlândia', EU), c('fr', 'França', EU), c('gr', 'Grécia', EU),
  c('hu', 'Hungria', EU), c('ie', 'Irlanda', EU), c('is', 'Islândia', EU), c('it', 'Itália', EU),
  c('lv', 'Letônia', EU), c('li', 'Liechtenstein', EU), c('lt', 'Lituânia', EU), c('lu', 'Luxemburgo', EU),
  c('mk', 'Macedônia do Norte', EU, ['macedonia']), c('mt', 'Malta', EU), c('md', 'Moldávia', EU, ['moldova']),
  c('mc', 'Mônaco', EU), c('me', 'Montenegro', EU), c('no', 'Noruega', EU),
  c('nl', 'Países Baixos', EU, ['holanda', 'paises baixos']), c('pl', 'Polônia', EU), c('pt', 'Portugal', EU),
  c('gb', 'Reino Unido', EU, ['uk', 'inglaterra', 'gra bretanha', 'gra-bretanha', 'grã-bretanha']),
  c('cz', 'Tchéquia', EU, ['republica tcheca', 'tcheca', 'checa', 'republica checa']), c('ro', 'Romênia', EU),
  c('ru', 'Rússia', EU), c('sm', 'San Marino', EU), c('rs', 'Sérvia', EU), c('se', 'Suécia', EU),
  c('ch', 'Suíça', EU), c('ua', 'Ucrânia', EU), c('va', 'Vaticano', EU, ['cidade do vaticano', 'santa se']),

  // ---- América do Norte / Central / Caribe (23) ----
  c('ag', 'Antígua e Barbuda', AC, ['antigua']), c('bs', 'Bahamas', AC), c('bb', 'Barbados', AC),
  c('bz', 'Belize', AC), c('ca', 'Canadá', AN), c('cr', 'Costa Rica', AC), c('cu', 'Cuba', AC),
  c('dm', 'Dominica', AC), c('sv', 'El Salvador', AC), c('us', 'Estados Unidos', AN, ['eua', 'usa', 'america', 'estados unidos da america']),
  c('gd', 'Granada', AC), c('gt', 'Guatemala', AC), c('ht', 'Haiti', AC), c('hn', 'Honduras', AC),
  c('jm', 'Jamaica', AC), c('mx', 'México', AN), c('ni', 'Nicarágua', AC), c('pa', 'Panamá', AC),
  c('do', 'República Dominicana', AC), c('kn', 'São Cristóvão e Névis', AC, ['sao cristovao', 'saint kitts']),
  c('vc', 'São Vicente e Granadinas', AC, ['sao vicente']), c('lc', 'Santa Lúcia', AC), c('tt', 'Trinidad e Tobago', AC),

  // ---- América do Sul (12) ----
  c('ar', 'Argentina', AS_), c('bo', 'Bolívia', AS_), c('br', 'Brasil', AS_, ['brazil']), c('cl', 'Chile', AS_),
  c('co', 'Colômbia', AS_), c('ec', 'Equador', AS_), c('gy', 'Guiana', AS_), c('py', 'Paraguai', AS_),
  c('pe', 'Peru', AS_), c('sr', 'Suriname', AS_), c('uy', 'Uruguai', AS_), c('ve', 'Venezuela', AS_),

  // ---- Oceania (14) ----
  c('au', 'Austrália', OC), c('fj', 'Fiji', OC, ['fiji']), c('sb', 'Ilhas Salomão', OC, ['salomao']),
  c('ki', 'Kiribati', OC), c('mh', 'Ilhas Marshall', OC, ['marshall']), c('fm', 'Micronésia', OC),
  c('nr', 'Nauru', OC), c('nz', 'Nova Zelândia', OC), c('pw', 'Palau', OC), c('pg', 'Papua-Nova Guiné', OC, ['papua nova guine', 'papua']),
  c('ws', 'Samoa', OC), c('to', 'Tonga', OC), c('tv', 'Tuvalu', OC), c('vu', 'Vanuatu', OC),
];

export default countries;
