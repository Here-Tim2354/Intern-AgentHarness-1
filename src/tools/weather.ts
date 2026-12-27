import type { Tool } from '../types/index.js';

export interface WeatherData {
  city: string;
  region?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  condition: string;
  weatherCode?: number;
  temperatureC: number;
  apparentTemperatureC?: number;
  humidityPercent?: number;
  windSpeedKmh?: number;
  advice: string;
  observedAt?: string;
  source: string;
}

export interface WeatherProvider {
  getCurrentWeather(city: string, signal?: AbortSignal): Promise<WeatherData>;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenMeteoProviderOptions {
  geocodingBaseUrl?: string;
  forecastBaseUrl?: string;
  timeoutMs?: number;
  fetchFn?: FetchLike;
}

interface GeocodingResultItem {
  name: string;
  latitude: number;
  longitude: number;
  country?: string;
  admin1?: string;
}

interface GeocodingResponse {
  results?: GeocodingResultItem[];
}

interface ForecastResponse {
  current?: {
    time?: string;
    temperature_2m?: number;
    relative_humidity_2m?: number;
    apparent_temperature?: number;
    weather_code?: number;
    wind_speed_10m?: number;
  };
}

export function describeWmoCode(code: number): { condition: string; advice: string } {
  if (code === 0) return { condition: '晴', advice: '天气晴朗，适合出行' };
  if (code === 1) return { condition: '晴间少云', advice: '天气较好，正常着装即可' };
  if (code === 2) return { condition: '多云', advice: '体感较为舒适' };
  if (code === 3) return { condition: '阴', advice: '云层较厚，可备一件薄外套' };
  if (code === 45 || code === 48)
    return { condition: '雾', advice: '能见度较低，出行注意交通安全' };
  if (code >= 51 && code <= 57) return { condition: '毛毛雨', advice: '出门建议携带雨具' };
  if (code >= 61 && code <= 67) return { condition: '雨', advice: '降水较明显，出门请带伞' };
  if (code >= 71 && code <= 77) return { condition: '雪', advice: '路面易滑，注意防寒防滑' };
  if (code >= 80 && code <= 82) return { condition: '阵雨', advice: '可能有短时降雨，建议带伞' };
  if (code === 85 || code === 86) return { condition: '阵雪', advice: '注意保暖与防滑' };
  if (code >= 95 && code <= 99)
    return { condition: '雷阵雨', advice: '避免户外滞留，注意防雷防雨' };
  return { condition: `未知天气(WMO:${code})`, advice: '请关注当地实时气象提示' };
}

function stripChineseAdminSuffix(city: string): string | null {
  const stripped = city.replace(/(市|区|县)$/, '');
  if (stripped !== city && stripped.length >= 2) {
    return stripped;
  }
  return null;
}

export class OpenMeteoWeatherProvider implements WeatherProvider {
  private readonly geocodingBaseUrl: string;
  private readonly forecastBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(options: OpenMeteoProviderOptions = {}) {
    this.geocodingBaseUrl =
      options.geocodingBaseUrl ?? 'https://geocoding-api.open-meteo.com/v1/search';
    this.forecastBaseUrl = options.forecastBaseUrl ?? 'https://api.open-meteo.com/v1/forecast';
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async fetchJson<T>(url: string, externalSignal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        throw new Error('天气查询已被取消');
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`天气接口返回异常状态码 ${response.status}`);
      }
      return (await response.json()) as T;
    } catch (err) {
      if (externalSignal?.aborted) {
        throw new Error('天气查询已被取消');
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`天气接口请求超时（>${this.timeoutMs}ms）`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async geocode(city: string, signal?: AbortSignal): Promise<GeocodingResultItem | null> {
    const query = async (name: string): Promise<GeocodingResultItem | null> => {
      const params = new URLSearchParams({
        name,
        count: '1',
        language: 'zh',
        format: 'json',
      });
      const data = await this.fetchJson<GeocodingResponse>(
        `${this.geocodingBaseUrl}?${params.toString()}`,
        signal,
      );
      return data.results?.[0] ?? null;
    };

    const direct = await query(city);
    if (direct) {
      return direct;
    }

    const fallbackName = stripChineseAdminSuffix(city);
    if (fallbackName) {
      return query(fallbackName);
    }
    return null;
  }

  async getCurrentWeather(city: string, signal?: AbortSignal): Promise<WeatherData> {
    const cleanCity = city.trim();
    if (!cleanCity) {
      throw new Error('城市名称 city 不能为空');
    }

    const location = await this.geocode(cleanCity, signal);
    if (!location) {
      throw new Error(`未找到城市 "${cleanCity}" 的地理位置信息`);
    }

    const params = new URLSearchParams({
      latitude: String(location.latitude),
      longitude: String(location.longitude),
      current:
        'temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m',
      timezone: 'auto',
    });

    const forecast = await this.fetchJson<ForecastResponse>(
      `${this.forecastBaseUrl}?${params.toString()}`,
      signal,
    );
    const current = forecast.current;
    if (!current || typeof current.temperature_2m !== 'number') {
      throw new Error(`未能获取城市 "${location.name}" 的实时气象数据`);
    }

    const weatherCode = typeof current.weather_code === 'number' ? current.weather_code : -1;
    const { condition, advice } = describeWmoCode(weatherCode);

    return {
      city: location.name,
      region: location.admin1,
      country: location.country,
      latitude: location.latitude,
      longitude: location.longitude,
      condition,
      weatherCode,
      temperatureC: current.temperature_2m,
      apparentTemperatureC: current.apparent_temperature,
      humidityPercent: current.relative_humidity_2m,
      windSpeedKmh: current.wind_speed_10m,
      advice,
      observedAt: current.time,
      source: 'open-meteo',
    };
  }
}

const DEFAULT_MOCK_WEATHER: Record<
  string,
  { condition: string; temperatureC: number; advice: string }
> = {
  广州: { condition: '多云转小雨', temperatureC: 21, advice: '出门建议带伞' },
  北京: { condition: '晴间多云', temperatureC: 4, advice: '早晚偏冷，注意保暖' },
  上海: { condition: '阴', temperatureC: 12, advice: '微风，适合穿薄外套' },
  深圳: { condition: '晴', temperatureC: 23, advice: '体感舒适' },
  杭州: { condition: '小雨', temperatureC: 10, advice: '路面湿滑，建议带伞' },
};

export class MockWeatherProvider implements WeatherProvider {
  private readonly fixtures: Record<
    string,
    { condition: string; temperatureC: number; advice: string }
  >;

  constructor(
    fixtures: Record<
      string,
      { condition: string; temperatureC: number; advice: string }
    > = DEFAULT_MOCK_WEATHER,
  ) {
    this.fixtures = fixtures;
  }

  async getCurrentWeather(city: string): Promise<WeatherData> {
    const cleanCity = city.trim();
    if (!cleanCity) {
      throw new Error('城市名称 city 不能为空');
    }
    const matched = this.fixtures[cleanCity];
    if (matched) {
      return { city: cleanCity, ...matched, source: 'mock' };
    }
    return {
      city: cleanCity,
      condition: '晴',
      temperatureC: 18,
      advice: '返回默认模拟天气',
      source: 'mock_default',
    };
  }
}

export function createWeatherTool(
  provider: WeatherProvider = new OpenMeteoWeatherProvider(),
): Tool {
  return {
    name: 'weather',
    description: '查询指定城市的实时天气信息（温度、体感、湿度、风速、天气状况与出行建议）。',
    parameters: {
      type: 'object',
      properties: {
        city: {
          type: 'string',
          description: '城市名称，例如 "广州"、"上海"、"Beijing"',
        },
      },
      required: ['city'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const city = String(args.city).trim();
      const data = await provider.getCurrentWeather(city, context.signal);
      return { ...data };
    },
  };
}
