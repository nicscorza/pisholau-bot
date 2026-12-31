// Comandos utilitários: clima, sorteio, enquete, cara ou coroa e dado.
import net from 'node:net';

// Em redes onde IPv6 está indisponível e a latência até a Open-Meteo (Europa) passa de 250 ms,
// o timeout padrão do Happy Eyeballs no Node.js (250 ms) causa AggregateError [ETIMEDOUT].
const MIN_FAMILY_ATTEMPT_TIMEOUT_MS = 3_000;
if (
  typeof net.getDefaultAutoSelectFamilyAttemptTimeout === 'function'
  && typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function'
  && net.getDefaultAutoSelectFamilyAttemptTimeout() < MIN_FAMILY_ATTEMPT_TIMEOUT_MS
) {
  net.setDefaultAutoSelectFamilyAttemptTimeout(MIN_FAMILY_ATTEMPT_TIMEOUT_MS);
}

const WEATHER_TIMEOUT_MS = 10_000;
const WEATHER_HEADERS = Object.freeze({
  'User-Agent': 'PisholauBot/1.0 (+https://github.com/zapgames/pisholau)',
  Accept: 'application/json',
});

const WEATHER_DESCRIPTIONS = new Map([
  [0, 'Céu limpo'],
  [1, 'Predominantemente limpo'],
  [2, 'Parcialmente nublado'],
  [3, 'Nublado'],
  [45, 'Neblina'],
  [48, 'Neblina com geada'],
  [51, 'Garoa leve'],
  [53, 'Garoa moderada'],
  [55, 'Garoa intensa'],
  [56, 'Garoa congelante leve'],
  [57, 'Garoa congelante intensa'],
  [61, 'Chuva leve'],
  [63, 'Chuva moderada'],
  [65, 'Chuva forte'],
  [66, 'Chuva congelante leve'],
  [67, 'Chuva congelante forte'],
  [71, 'Neve leve'],
  [73, 'Neve moderada'],
  [75, 'Neve forte'],
  [77, 'Grãos de neve'],
  [80, 'Pancadas de chuva leves'],
  [81, 'Pancadas de chuva moderadas'],
  [82, 'Pancadas de chuva fortes'],
  [85, 'Pancadas de neve leves'],
  [86, 'Pancadas de neve fortes'],
  [95, 'Tempestade'],
  [96, 'Tempestade com granizo leve'],
  [99, 'Tempestade com granizo forte'],
]);

function weatherEmoji(code) {
  if (code === 0) return '☀️';
  if (code <= 2) return '🌤️';
  if (code === 3) return '☁️';
  if (code <= 48) return '🌫️';
  if (code <= 67 || (code >= 80 && code <= 82)) return '🌧️';
  if (code <= 77 || (code >= 85 && code <= 86)) return '❄️';
  if (code >= 95) return '⛈️';
  return '🌡️';
}

function stripAccents(value) {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const BRAZIL_STATE_ABBRS = new Set([
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG',
  'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
]);
const BRAZIL_STATE_NAMES = [
  'acre', 'alagoas', 'amapa', 'amazonas', 'bahia', 'ceara', 'distrito federal',
  'espirito santo', 'goias', 'maranhao', 'mato grosso', 'mato grosso do sul',
  'minas gerais', 'para', 'paraiba', 'parana', 'pernambuco', 'piaui',
  'rio de janeiro', 'rio grande do norte', 'rio grande do sul', 'rondonia',
  'roraima', 'santa catarina', 'sao paulo', 'sergipe', 'tocantins',
].sort((a, b) => b.split(' ').length - a.split(' ').length);
const normalizeStateTail = (value) =>
  stripAccents(String(value ?? '').trim()).toLowerCase().replace(/[.,]/g, '').replace(/\s+/g, ' ').trim();

function stripTrailingBrazilState(rawCity) {
  // Formas aceitas: "Cidade - UF", "Cidade, UF", "Cidade/UF" e "Cidade UF".
  const separated = rawCity.match(/^(.*?)\s*[,–—|/\-]\s*(.+)$/u);
  if (separated) {
    const base = separated[1].trim();
    const tail = separated[2].trim();
    const normTail = normalizeStateTail(tail);
    if (base && (BRAZIL_STATE_ABBRS.has(normTail.toUpperCase()) || BRAZIL_STATE_NAMES.includes(normTail))) {
      return base;
    }
  }
  const spacedAbbr = rawCity.match(/^(.*\S)\s+([A-Za-z]{2})\.?$/u);
  if (spacedAbbr && BRAZIL_STATE_ABBRS.has(spacedAbbr[2].toUpperCase())) {
    return spacedAbbr[1].trim();
  }
  const tokens = rawCity.split(/\s+/);
  for (const stateName of BRAZIL_STATE_NAMES) {
    const stateTokens = stateName.split(' ');
    if (tokens.length <= stateTokens.length) continue;
    const tail = tokens.slice(-stateTokens.length).map(normalizeStateTail).join(' ');
    if (tail === stateName) return tokens.slice(0, tokens.length - stateTokens.length).join(' ').trim();
  }
  return rawCity;
}

function buildGeocodingQueries(rawCity) {
  const cleaned = String(rawCity ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const candidates = [cleaned];
  const withoutStateSuffix = stripTrailingBrazilState(cleaned).trim();
  if (withoutStateSuffix && withoutStateSuffix !== cleaned) candidates.push(withoutStateSuffix);
  const unaccented = stripAccents(withoutStateSuffix || cleaned);
  if (unaccented && !candidates.includes(unaccented)) candidates.push(unaccented);
  return candidates;
}

async function fetchWeatherJson(fetchFn, url, label) {
  const res = await fetchFn(url, {
    headers: WEATHER_HEADERS,
    signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data || typeof data !== 'object') {
    throw new Error(`${label} retornou resposta vazia ou inválida`);
  }
  return data;
}

/**
 * Consulta temperatura e previsão atual usando Open-Meteo (API gratuita sem chave).
 */
export async function fetchWeather(city, { fetchFn = globalThis.fetch } = {}) {
  const queries = buildGeocodingQueries(city);
  if (!queries.length) return { ok: false, error: 'empty_city' };

  let place = null;
  for (const query of queries) {
    const geoParams = new URLSearchParams({
      name: query,
      count: '1',
      language: 'pt',
      format: 'json',
    });
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?${geoParams.toString()}`;
    const geoData = await fetchWeatherJson(fetchFn, geoUrl, 'geocoding');
    if (Array.isArray(geoData.results) && geoData.results.length > 0) {
      place = geoData.results[0];
      break;
    }
  }
  if (!place || place.latitude == null || place.longitude == null) {
    return { ok: false, error: 'not_found' };
  }

  const params = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m',
    daily: 'temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    timezone: 'auto',
    forecast_days: '1',
  });
  const wxUrl = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
  const wx = await fetchWeatherJson(fetchFn, wxUrl, 'forecast');

  if (!wx.current || typeof wx.current !== 'object') {
    throw new Error('forecast sem dados atuais (current ausente)');
  }
  const current = wx.current;
  const daily = wx.daily && typeof wx.daily === 'object' ? wx.daily : {};
  const code = Number(current.weather_code ?? 0);
  const locationParts = [place.name, place.admin1, place.country].filter(Boolean);
  const location = locationParts.join(', ');

  return {
    ok: true,
    location,
    emoji: weatherEmoji(code),
    description: WEATHER_DESCRIPTIONS.get(code) ?? 'Condição variável',
    temperature: Math.round(Number(current.temperature_2m ?? 0)),
    feelsLike: Math.round(Number(current.apparent_temperature ?? current.temperature_2m ?? 0)),
    humidity: Math.round(Number(current.relative_humidity_2m ?? 0)),
    wind: Math.round(Number(current.wind_speed_10m ?? 0)),
    precipitation: Number(current.precipitation ?? 0),
    tempMin: daily.temperature_2m_min?.[0] != null ? Math.round(Number(daily.temperature_2m_min[0])) : null,
    tempMax: daily.temperature_2m_max?.[0] != null ? Math.round(Number(daily.temperature_2m_max[0])) : null,
    rainChance: daily.precipitation_probability_max?.[0] != null
      ? Math.round(Number(daily.precipitation_probability_max[0]))
      : null,
  };
}

export function formatWeatherMessage(data) {
  const lines = [
    `${data.emoji} *Clima em ${data.location}*`,
    `Condição: *${data.description}*`,
    `🌡️ Agora: *${data.temperature}°C* (sensação: *${data.feelsLike}°C*)`,
  ];
  if (data.tempMin != null && data.tempMax != null) {
    lines.push(`📊 Hoje: mín. *${data.tempMin}°C* · máx. *${data.tempMax}°C*`);
  }
  lines.push(`💧 Umidade: *${data.humidity}%* · 💨 Vento: *${data.wind} km/h*`);
  if (data.rainChance != null) {
    lines.push(`☔ Chance de chuva: *${data.rainChance}%*`);
  }
  return lines.join('\n');
}

/**
 * Sorteia um número aleatório ou uma opção entre itens separados por vírgula ou espaço.
 */
export function parseAndDrawLottery(rawInput, { randomFn = Math.random } = {}) {
  const input = String(rawInput ?? '').trim();
  if (!input) return { ok: false, error: 'empty' };

  // Intervalo tipo "1-100" ou "1 100"
  const rangeDash = input.match(/^(-?\d+)\s*[-–]\s*(-?\d+)$/);
  if (rangeDash) {
    const a = Number(rangeDash[1]);
    const b = Number(rangeDash[2]);
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    const value = min + Math.floor(randomFn() * (max - min + 1));
    return { ok: true, kind: 'number', min, max, result: value };
  }

  const tokens = input.includes(',')
    ? input.split(',').map((item) => item.trim()).filter(Boolean)
    : input.split(/\s+/).filter(Boolean);

  if (tokens.length === 1 && /^-?\d+$/.test(tokens[0])) {
    const max = Number(tokens[0]);
    if (max < 1) return { ok: false, error: 'invalid_number' };
    const value = 1 + Math.floor(randomFn() * max);
    return { ok: true, kind: 'number', min: 1, max, result: value };
  }

  if (tokens.length === 2 && /^-?\d+$/.test(tokens[0]) && /^-?\d+$/.test(tokens[1])) {
    const a = Number(tokens[0]);
    const b = Number(tokens[1]);
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    const value = min + Math.floor(randomFn() * (max - min + 1));
    return { ok: true, kind: 'number', min, max, result: value };
  }

  if (tokens.length < 2) {
    return { ok: false, error: 'need_more_options' };
  }

  const index = Math.min(Math.floor(randomFn() * tokens.length), tokens.length - 1);
  return { ok: true, kind: 'item', options: tokens, result: tokens[index] };
}

/**
 * Parseia entrada de enquete no formato: "Pergunta | Opção 1 | Opção 2 | ..."
 */
export function parsePollInput(rawInput) {
  const parts = String(rawInput ?? '')
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 3) {
    return { ok: false, error: 'invalid_format' };
  }
  const [name, ...values] = parts;
  if (values.length > 12) {
    return { ok: false, error: 'too_many_options' };
  }
  return { ok: true, name, values, selectableCount: 1 };
}

export function flipCoin({ randomFn = Math.random } = {}) {
  return randomFn() < 0.5 ? 'Cara' : 'Coroa';
}

export function rollDice(sidesArg, { randomFn = Math.random } = {}) {
  if (sidesArg === undefined || sidesArg === null || String(sidesArg).trim() === '') {
    return { ok: true, sides: 6, result: 1 + Math.floor(randomFn() * 6) };
  }
  const sides = Number(sidesArg);
  if (!Number.isInteger(sides) || sides < 2 || sides > 1000) {
    return { ok: false, error: 'invalid_sides' };
  }
  return { ok: true, sides, result: 1 + Math.floor(randomFn() * sides) };
}
