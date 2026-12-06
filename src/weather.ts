/** Open-Meteo: free, no API key. https://open-meteo.com/en/docs */

import { withTimeout } from "./timeout";

export interface Place {
  name: string;
  admin1?: string;
  country?: string;
  latitude: number;
  longitude: number;
  timezone: string;
}

export interface DayForecast {
  date: string;
  min: number;
  max: number;
  code: number;
  precipitationChance: number | null;
}

export interface Forecast {
  currentTemp: number | null;
  currentCode: number | null;
  today: DayForecast | null;
  tomorrow: DayForecast | null;
}

const TIMEOUT_MS = 5000;

export async function geocode(city: string, fetchImpl: typeof fetch = fetch): Promise<Place[]> {
  const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
  url.searchParams.set("name", city.trim().slice(0, 100));
  url.searchParams.set("count", "5");
  url.searchParams.set("language", "en");
  url.searchParams.set("format", "json");
  const data = await withTimeout(TIMEOUT_MS, async (signal) => {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) throw new Error(`geocoding failed: ${res.status}`);
    return (await res.json()) as { results?: Place[] };
  });
  return (data.results ?? []).filter((p) => p.timezone);
}

export function placeLabel(p: Pick<Place, "name" | "admin1" | "country">): string {
  return [p.name, p.admin1 !== p.name ? p.admin1 : undefined, p.country].filter(Boolean).join(", ");
}

export async function forecast(lat: number, lon: number, tz: string, fetchImpl: typeof fetch = fetch): Promise<Forecast> {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(lat));
  url.searchParams.set("longitude", String(lon));
  url.searchParams.set("timezone", tz);
  url.searchParams.set("current", "temperature_2m,weather_code");
  url.searchParams.set("daily", "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max");
  url.searchParams.set("forecast_days", "2");
  const data = await withTimeout(TIMEOUT_MS, async (signal) => {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) throw new Error(`forecast failed: ${res.status}`);
    return (await res.json()) as {
      current?: { temperature_2m?: number; weather_code?: number };
      daily?: {
        time: string[];
        weather_code: number[];
        temperature_2m_max: number[];
        temperature_2m_min: number[];
        precipitation_probability_max?: (number | null)[];
      };
    };
  });
  const day = (i: number): DayForecast | null => {
    const d = data.daily;
    if (!d || d.time[i] === undefined) return null;
    return {
      date: d.time[i]!,
      min: d.temperature_2m_min[i]!,
      max: d.temperature_2m_max[i]!,
      code: d.weather_code[i]!,
      precipitationChance: d.precipitation_probability_max?.[i] ?? null,
    };
  };
  return {
    currentTemp: data.current?.temperature_2m ?? null,
    currentCode: data.current?.weather_code ?? null,
    today: day(0),
    tomorrow: day(1),
  };
}

/** WMO weather interpretation codes. */
export function describeWeatherCode(code: number): string {
  if (code === 0) return "clear";
  if (code <= 2) return "partly cloudy";
  if (code === 3) return "overcast";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 57) return "drizzle";
  if (code >= 61 && code <= 67) return "rain";
  if (code >= 71 && code <= 77) return "snow";
  if (code >= 80 && code <= 82) return "rain showers";
  if (code === 85 || code === 86) return "snow showers";
  if (code >= 95) return "thunderstorms";
  return "mixed";
}

export function formatDay(label: string, d: DayForecast): string {
  const rain = d.precipitationChance !== null && d.precipitationChance >= 20 ? `, ${d.precipitationChance}% chance of rain` : "";
  return `${label}: ${Math.round(d.min)}–${Math.round(d.max)}°C, ${describeWeatherCode(d.code)}${rain}`;
}
