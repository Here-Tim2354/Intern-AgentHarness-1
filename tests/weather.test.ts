import { describe, expect, it } from 'vitest';
import { ToolRegistry } from '../src/tools/registry.js';
import {
  createWeatherTool,
  describeWmoCode,
  type FetchLike,
  OpenMeteoWeatherProvider,
} from '../src/tools/weather.js';

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OpenMeteoWeatherProvider', () => {
  it('完成地理编码与实时天气两段式查询并映射 WMO 天气码', async () => {
    const requestedUrls: string[] = [];
    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes('geocoding-api')) {
        return mockJsonResponse({
          results: [
            {
              name: '广州',
              admin1: '广东',
              country: '中国',
              latitude: 23.1167,
              longitude: 113.25,
            },
          ],
        });
      }

      return mockJsonResponse({
        current: {
          time: '2026-12-21T21:45',
          temperature_2m: 9.3,
          apparent_temperature: 7.0,
          relative_humidity_2m: 73,
          weather_code: 61,
          wind_speed_10m: 6.9,
        },
      });
    };

    const provider = new OpenMeteoWeatherProvider({ fetchFn: fakeFetch });
    const data = await provider.getCurrentWeather('广州');

    expect(requestedUrls).toHaveLength(2);
    expect(data).toMatchObject({
      city: '广州',
      region: '广东',
      country: '中国',
      condition: '雨',
      weatherCode: 61,
      temperatureC: 9.3,
      apparentTemperatureC: 7.0,
      humidityPercent: 73,
      windSpeedKmh: 6.9,
      source: 'open-meteo',
    });
    expect(data.advice).toContain('带伞');
  });

  it('带「市」后缀未命中时自动去掉后缀重试地理编码', async () => {
    const queriedNames: string[] = [];
    const fakeFetch: FetchLike = async (input) => {
      const url = new URL(String(input));
      if (url.hostname.includes('geocoding')) {
        const name = url.searchParams.get('name') ?? '';
        queriedNames.push(name);
        if (name === '广州市') {
          return mockJsonResponse({});
        }
        return mockJsonResponse({
          results: [{ name: '广州', latitude: 23.1167, longitude: 113.25 }],
        });
      }

      return mockJsonResponse({
        current: { temperature_2m: 15, weather_code: 0 },
      });
    };

    const provider = new OpenMeteoWeatherProvider({ fetchFn: fakeFetch });
    const data = await provider.getCurrentWeather('广州市');

    expect(queriedNames).toEqual(['广州市', '广州']);
    expect(data.city).toBe('广州');
    expect(data.condition).toBe('晴');
  });

  it('查无此城或上游返回非 200 时抛出清晰错误，经 ToolRegistry 包装为 ok=false', async () => {
    const notFoundFetch: FetchLike = async () => mockJsonResponse({});
    const tool = createWeatherTool(new OpenMeteoWeatherProvider({ fetchFn: notFoundFetch }));
    const registry = new ToolRegistry().register(tool);

    const res = await registry.execute(
      {
        id: 'w1',
        name: 'weather',
        rawArguments: '{"city":"不存在的城市XYZ"}',
        arguments: { city: '不存在的城市XYZ' },
      },
      { sessionId: 's1', userId: 'user-test', step: 1 },
    );

    expect(res.ok).toBe(false);
    expect(res.error).toContain('未找到城市');

    const errorStatusFetch: FetchLike = async () => mockJsonResponse({ error: true }, 503);
    const provider503 = new OpenMeteoWeatherProvider({ fetchFn: errorStatusFetch });
    await expect(provider503.getCurrentWeather('广州')).rejects.toThrow('状态码 503');
  });

  it('支持 WMO 天气码常见区间映射', () => {
    expect(describeWmoCode(0).condition).toBe('晴');
    expect(describeWmoCode(3).condition).toBe('阴');
    expect(describeWmoCode(73).condition).toBe('雪');
    expect(describeWmoCode(95).condition).toBe('雷阵雨');
  });
});
