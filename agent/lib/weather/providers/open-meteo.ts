/**
 * Open-Meteo weather provider adapter (Phase W2).
 *
 * Uses Open-Meteo Forecast API (`/v1/forecast`) with:
 * - `timeformat=unixtime` + returned IANA `timezone` for DST-accurate ISO-8601 timestamps
 * - Metric units (`celsius`, `kmh`, `mm`) verified against response `*_units`
 * - Strict Zod structural validation and W1 `validateNormalizedWeatherBundle`
 * - Safe, sanitized error reporting (no raw HTTP bodies exposed to farmer/LLM)
 */

import { z } from "zod";
import {
  normalizePercentage,
  normalizeRainfallMm,
  normalizeTemperatureC,
  normalizeWindDirectionDeg,
  normalizeWindSpeedKmh,
  type PercentageUnit,
  type PrecipitationUnit,
  type TemperatureUnit,
  type WindSpeedUnit,
} from "../normalize.ts";
import type {
  DailyForecastSummary,
  FarmLocation,
  HourlyForecastPoint,
  NormalizedWeatherBundle,
  WeatherDataQuality,
  WeatherForecast,
  WeatherObservation,
  WeatherSourceMetadata,
  WeatherVariableName,
} from "../types.ts";
import {
  DEFAULT_FORECAST_FRESHNESS,
  evaluateDataFreshness,
  validateFarmLocation,
  validateNormalizedWeatherBundle,
  type ValidationIssue,
} from "../validate.ts";

const OPEN_METEO_ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const DEFAULT_TIMEOUT_MS = 10_000;
const FORECAST_DAYS = 7;
const MAX_HOURLY_POINTS = 24;

/**
 * Open-Meteo global NWP grids (e.g. ICON/GFS/ECMWF ~0.1°–0.25°) snap coordinates
 * to the nearest grid cell center (~28 km max half-diagonal). A 30 km Haversine
 * threshold catches genuine coordinate mismatches across latitudes without
 * rejecting valid grid snaps.
 */
export const MAX_GRID_SNAP_DISTANCE_KM = 30;

const CURRENT_VARIABLES = [
  "temperature_2m",
  "relative_humidity_2m",
  "precipitation",
  "wind_speed_10m",
  "wind_gusts_10m",
  "wind_direction_10m",
] as const;

const HOURLY_VARIABLES = [
  "temperature_2m",
  "relative_humidity_2m",
  "precipitation_probability",
  "precipitation",
  "wind_speed_10m",
  "wind_gusts_10m",
  "wind_direction_10m",
  "et0_fao_evapotranspiration",
] as const;

const DAILY_VARIABLES = [
  "temperature_2m_max",
  "temperature_2m_min",
  "precipitation_sum",
  "precipitation_probability_max",
  "wind_speed_10m_max",
  "wind_gusts_10m_max",
  "et0_fao_evapotranspiration",
] as const;

export type OpenMeteoErrorCode =
  | "INVALID_INPUT"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "HTTP_ERROR"
  | "INVALID_JSON"
  | "API_ERROR"
  | "INVALID_RESPONSE"
  | "COORDINATE_MISMATCH"
  | "VALIDATION_FAILED";

export interface OpenMeteoDiagnostics {
  httpStatus?: number;
  requestedCoordinates?: { latitude: number; longitude: number };
  returnedCoordinates?: { latitude: number; longitude: number };
  distanceKm?: number;
  issues?: ValidationIssue[];
}

export interface OpenMeteoError {
  code: OpenMeteoErrorCode;
  /** Safe, farmer/LLM-appropriate message without raw HTTP payloads or internal URLs. */
  userMessage: string;
  /** Internal diagnostics for logging/debugging only; never surface directly to farmer/LLM. */
  diagnostics?: OpenMeteoDiagnostics;
}

export type OpenMeteoFetchResult =
  | {
      ok: true;
      bundle: NormalizedWeatherBundle;
      diagnostics: OpenMeteoDiagnostics;
      hourlyExtended: HourlyForecastPoint[];
      /** Model/forecast-derived previous hour when past_hours=1 is returned; never a field observation. */
      previousHourForecastDerived: HourlyForecastPoint | null;
    }
  | { ok: false; error: OpenMeteoError };

export interface OpenMeteoClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: Date;
}

const nullableNumberArray = z.array(z.number().finite().nullable());

const OpenMeteoErrorBodySchema = z.object({
  error: z.literal(true),
  reason: z.string().optional(),
});

const OpenMeteoSuccessSchema = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  timezone: z.string().min(1),
  utc_offset_seconds: z.number().finite().int().min(-43_200).max(50_400),
  current_units: z.object({
    time: z.string(),
    temperature_2m: z.string(),
    relative_humidity_2m: z.string(),
    precipitation: z.string(),
    wind_speed_10m: z.string(),
    wind_gusts_10m: z.string().optional(),
    wind_direction_10m: z.string(),
  }),
  current: z.object({
    time: z.number().finite().int(),
    temperature_2m: z.number().finite().nullable(),
    relative_humidity_2m: z.number().finite().nullable(),
    precipitation: z.number().finite().nullable(),
    wind_speed_10m: z.number().finite().nullable(),
    wind_gusts_10m: z.number().finite().nullable().optional(),
    wind_direction_10m: z.number().finite().nullable(),
  }),
  hourly_units: z.object({
    time: z.string(),
    temperature_2m: z.string(),
    relative_humidity_2m: z.string(),
    precipitation_probability: z.string(),
    precipitation: z.string(),
    wind_speed_10m: z.string(),
    wind_gusts_10m: z.string().optional(),
    wind_direction_10m: z.string(),
    et0_fao_evapotranspiration: z.string().optional(),
  }),
  hourly: z.object({
    time: z.array(z.number().finite().int()),
    temperature_2m: nullableNumberArray,
    relative_humidity_2m: nullableNumberArray,
    precipitation_probability: nullableNumberArray,
    precipitation: nullableNumberArray,
    wind_speed_10m: nullableNumberArray,
    wind_gusts_10m: nullableNumberArray.optional(),
    wind_direction_10m: nullableNumberArray,
    et0_fao_evapotranspiration: nullableNumberArray.optional(),
  }),
  daily_units: z.object({
    time: z.string(),
    temperature_2m_max: z.string(),
    temperature_2m_min: z.string(),
    precipitation_sum: z.string(),
    precipitation_probability_max: z.string(),
    wind_speed_10m_max: z.string(),
    wind_gusts_10m_max: z.string(),
    et0_fao_evapotranspiration: z.string().optional(),
  }),
  daily: z.object({
    time: z.array(z.number().finite().int()),
    temperature_2m_max: nullableNumberArray,
    temperature_2m_min: nullableNumberArray,
    precipitation_sum: nullableNumberArray,
    precipitation_probability_max: nullableNumberArray,
    wind_speed_10m_max: nullableNumberArray,
    wind_gusts_10m_max: nullableNumberArray,
    et0_fao_evapotranspiration: nullableNumberArray.optional(),
  }),
});

type OpenMeteoSuccessPayload = z.infer<typeof OpenMeteoSuccessSchema>;

function haversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const rKm = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * rKm * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isValidIanaTimezone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats a Unix epoch timestamp (seconds) into ISO-8601 with the exact DST-aware
 * offset for the given IANA timezone (e.g. `2026-12-11T08:00:00+05:30`).
 */
function formatUnixInTimezone(
  unixSeconds: number,
  timeZone: string,
): { iso: string; date: string } {
  const date = new Date(unixSeconds * 1000);
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });

  const parts = formatter.formatToParts(date);
  const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";

  const yyyy = getPart("year");
  const mm = getPart("month");
  const dd = getPart("day");
  const hh = getPart("hour");
  const min = getPart("minute");
  const ss = getPart("second");
  const tzName = getPart("timeZoneName");

  const offset =
    tzName === "GMT" || tzName === "UTC"
      ? "Z"
      : tzName.replace(/^GMT/, "");

  const dateStr = `${yyyy}-${mm}-${dd}`;
  return {
    date: dateStr,
    iso: `${dateStr}T${hh}:${min}:${ss}${offset}`,
  };
}

function mapTemperatureUnit(raw: string): TemperatureUnit | null {
  switch (raw) {
    case "°C":
      return "celsius";
    case "°F":
      return "fahrenheit";
    case "K":
      return "kelvin";
    default:
      return null;
  }
}

function mapPrecipitationUnit(raw: string): PrecipitationUnit | null {
  switch (raw) {
    case "mm":
      return "mm";
    case "cm":
      return "cm";
    case "inch":
    case "in":
      return "inches";
    default:
      return null;
  }
}

function mapWindSpeedUnit(raw: string): WindSpeedUnit | null {
  switch (raw) {
    case "km/h":
      return "kmh";
    case "m/s":
      return "ms";
    case "mp/h":
    case "mph":
      return "mph";
    case "kn":
    case "knots":
      return "knots";
    default:
      return null;
  }
}

function mapPercentageUnit(raw: string): PercentageUnit | null {
  return raw === "%" ? "percent" : null;
}

function validateResponseUnitsAndLengths(
  payload: OpenMeteoSuccessPayload,
): {
  ok: true;
  units: {
    currentTemp: TemperatureUnit;
    currentPrecip: PrecipitationUnit;
    currentHumidity: PercentageUnit;
    currentWind: WindSpeedUnit;
    currentWindGust: WindSpeedUnit | null;
    hourlyTemp: TemperatureUnit;
    hourlyPrecip: PrecipitationUnit;
    hourlyHumidity: PercentageUnit;
    hourlyProb: PercentageUnit;
    hourlyWind: WindSpeedUnit;
    hourlyWindGust: WindSpeedUnit | null;
    hourlyEt0: PrecipitationUnit | null;
    dailyTemp: TemperatureUnit;
    dailyPrecip: PrecipitationUnit;
    dailyProb: PercentageUnit;
    dailyWind: WindSpeedUnit;
    dailyEt0: PrecipitationUnit | null;
  };
} | { ok: false; reason: string } {
  if (!isValidIanaTimezone(payload.timezone)) {
    return { ok: false, reason: `Unsupported IANA timezone: ${payload.timezone}` };
  }

  if (
    payload.current_units.time !== "unixtime" ||
    payload.hourly_units.time !== "unixtime" ||
    payload.daily_units.time !== "unixtime"
  ) {
    return { ok: false, reason: "Expected unixtime format in Open-Meteo response." };
  }

  if (
    payload.current_units.wind_direction_10m !== "°" ||
    payload.hourly_units.wind_direction_10m !== "°"
  ) {
    return { ok: false, reason: "Unexpected wind direction unit in Open-Meteo response." };
  }

  const currentTemp = mapTemperatureUnit(payload.current_units.temperature_2m);
  const currentPrecip = mapPrecipitationUnit(payload.current_units.precipitation);
  const currentHumidity = mapPercentageUnit(payload.current_units.relative_humidity_2m);
  const currentWind = mapWindSpeedUnit(payload.current_units.wind_speed_10m);

  const hourlyTemp = mapTemperatureUnit(payload.hourly_units.temperature_2m);
  const hourlyPrecip = mapPrecipitationUnit(payload.hourly_units.precipitation);
  const hourlyHumidity = mapPercentageUnit(payload.hourly_units.relative_humidity_2m);
  const hourlyProb = mapPercentageUnit(payload.hourly_units.precipitation_probability);
  const hourlyWind = mapWindSpeedUnit(payload.hourly_units.wind_speed_10m);

  const dailyTemp = mapTemperatureUnit(payload.daily_units.temperature_2m_max);
  const dailyTempMin = mapTemperatureUnit(payload.daily_units.temperature_2m_min);
  const dailyPrecip = mapPrecipitationUnit(payload.daily_units.precipitation_sum);
  const dailyProb = mapPercentageUnit(payload.daily_units.precipitation_probability_max);
  const dailyWind = mapWindSpeedUnit(payload.daily_units.wind_speed_10m_max);
  const dailyGust = mapWindSpeedUnit(payload.daily_units.wind_gusts_10m_max);

  if (
    !currentTemp ||
    !currentPrecip ||
    !currentHumidity ||
    !currentWind ||
    !hourlyTemp ||
    !hourlyPrecip ||
    !hourlyHumidity ||
    !hourlyProb ||
    !hourlyWind ||
    !dailyTemp ||
    dailyTemp !== dailyTempMin ||
    !dailyPrecip ||
    !dailyProb ||
    !dailyWind ||
    dailyWind !== dailyGust
  ) {
    return { ok: false, reason: "Unexpected measurement unit in Open-Meteo response." };
  }

  const hourlyLen = payload.hourly.time.length;
  if (
    hourlyLen === 0 ||
    payload.hourly.temperature_2m.length !== hourlyLen ||
    payload.hourly.relative_humidity_2m.length !== hourlyLen ||
    payload.hourly.precipitation_probability.length !== hourlyLen ||
    payload.hourly.precipitation.length !== hourlyLen ||
    payload.hourly.wind_speed_10m.length !== hourlyLen ||
    payload.hourly.wind_direction_10m.length !== hourlyLen ||
    (payload.hourly.wind_gusts_10m !== undefined &&
      payload.hourly.wind_gusts_10m.length !== hourlyLen) ||
    (payload.hourly.et0_fao_evapotranspiration !== undefined &&
      payload.hourly.et0_fao_evapotranspiration.length !== hourlyLen)
  ) {
    return { ok: false, reason: "Hourly arrays are empty or have unequal lengths." };
  }

  let currentWindGust: WindSpeedUnit | null = null;
  if (payload.current_units.wind_gusts_10m !== undefined) {
    currentWindGust = mapWindSpeedUnit(payload.current_units.wind_gusts_10m);
    if (!currentWindGust) {
      return {
        ok: false,
        reason: `Unsupported current wind gust unit: ${payload.current_units.wind_gusts_10m}`,
      };
    }
  } else if (payload.current.wind_gusts_10m !== undefined) {
    currentWindGust = currentWind;
  }

  let hourlyWindGust: WindSpeedUnit | null = null;
  if (payload.hourly_units.wind_gusts_10m !== undefined) {
    hourlyWindGust = mapWindSpeedUnit(payload.hourly_units.wind_gusts_10m);
    if (!hourlyWindGust) {
      return {
        ok: false,
        reason: `Unsupported hourly wind gust unit: ${payload.hourly_units.wind_gusts_10m}`,
      };
    }
  } else if (payload.hourly.wind_gusts_10m !== undefined) {
    hourlyWindGust = hourlyWind;
  }

  let hourlyEt0: PrecipitationUnit | null = null;
  if (payload.hourly_units.et0_fao_evapotranspiration !== undefined) {
    hourlyEt0 = mapPrecipitationUnit(payload.hourly_units.et0_fao_evapotranspiration);
    if (!hourlyEt0) {
      return {
        ok: false,
        reason: `Unsupported hourly ET0 unit: ${payload.hourly_units.et0_fao_evapotranspiration}`,
      };
    }
  } else if (payload.hourly.et0_fao_evapotranspiration !== undefined) {
    hourlyEt0 = hourlyPrecip;
  }

  const dailyLen = payload.daily.time.length;
  if (
    dailyLen === 0 ||
    dailyLen > FORECAST_DAYS ||
    payload.daily.temperature_2m_max.length !== dailyLen ||
    payload.daily.temperature_2m_min.length !== dailyLen ||
    payload.daily.precipitation_sum.length !== dailyLen ||
    payload.daily.precipitation_probability_max.length !== dailyLen ||
    payload.daily.wind_speed_10m_max.length !== dailyLen ||
    payload.daily.wind_gusts_10m_max.length !== dailyLen ||
    (payload.daily.et0_fao_evapotranspiration !== undefined &&
      payload.daily.et0_fao_evapotranspiration.length !== dailyLen)
  ) {
    return { ok: false, reason: "Daily arrays are empty, exceed 7 days, or have unequal lengths." };
  }

  let dailyEt0: PrecipitationUnit | null = null;
  if (payload.daily_units.et0_fao_evapotranspiration !== undefined) {
    dailyEt0 = mapPrecipitationUnit(payload.daily_units.et0_fao_evapotranspiration);
    if (!dailyEt0) {
      return {
        ok: false,
        reason: `Unsupported daily ET0 unit: ${payload.daily_units.et0_fao_evapotranspiration}`,
      };
    }
  } else if (payload.daily.et0_fao_evapotranspiration !== undefined) {
    dailyEt0 = dailyPrecip;
  }

  return {
    ok: true,
    units: {
      currentTemp,
      currentPrecip,
      currentHumidity,
      currentWind,
      currentWindGust,
      hourlyTemp,
      hourlyPrecip,
      hourlyHumidity,
      hourlyProb,
      hourlyWind,
      hourlyWindGust,
      hourlyEt0,
      dailyTemp,
      dailyPrecip,
      dailyProb,
      dailyWind,
      dailyEt0,
    },
  };
}

function buildRequestUrl(location: FarmLocation): string {
  const params = new URLSearchParams({
    latitude: String(location.latitude),
    longitude: String(location.longitude),
    timezone: "auto",
    timeformat: "unixtime",
    forecast_days: String(FORECAST_DAYS),
    past_hours: "1",
    temperature_unit: "celsius",
    wind_speed_unit: "kmh",
    precipitation_unit: "mm",
    current: CURRENT_VARIABLES.join(","),
    hourly: HOURLY_VARIABLES.join(","),
    daily: DAILY_VARIABLES.join(","),
  });
  return `${OPEN_METEO_ENDPOINT}?${params.toString()}`;
}

export async function fetchOpenMeteoWeather(
  location: FarmLocation,
  options: OpenMeteoClientOptions = {},
): Promise<OpenMeteoFetchResult> {
  const locValidation = validateFarmLocation(location);
  if (!locValidation.ok) {
    return {
      ok: false,
      error: {
        code: "INVALID_INPUT",
        userMessage: "Farm location coordinates or metadata are invalid.",
        diagnostics: {
          requestedCoordinates: {
            latitude: location.latitude,
            longitude: location.longitude,
          },
          issues: locValidation.errors,
        },
      },
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? new Date();
  const retrievedAt = now.toISOString();
  const requestUrl = buildRequestUrl(location);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(requestUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      controller.signal.aborted;
    return {
      ok: false,
      error: {
        code: isAbort ? "TIMEOUT" : "NETWORK_ERROR",
        userMessage: isAbort
          ? "Weather service request timed out."
          : "Unable to reach the weather service.",
        diagnostics: {
          requestedCoordinates: {
            latitude: location.latitude,
            longitude: location.longitude,
          },
        },
      },
    };
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: "HTTP_ERROR",
        userMessage: "Weather service returned an unsuccessful response.",
        diagnostics: {
          httpStatus: response.status,
          requestedCoordinates: {
            latitude: location.latitude,
            longitude: location.longitude,
          },
        },
      },
    };
  }

  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch {
    return {
      ok: false,
      error: {
        code: "INVALID_JSON",
        userMessage: "Weather service returned unreadable data.",
        diagnostics: {
          httpStatus: response.status,
          requestedCoordinates: {
            latitude: location.latitude,
            longitude: location.longitude,
          },
        },
      },
    };
  }

  const apiError = OpenMeteoErrorBodySchema.safeParse(rawJson);
  if (apiError.success) {
    return {
      ok: false,
      error: {
        code: "API_ERROR",
        userMessage: "Weather service rejected the forecast request.",
        diagnostics: {
          httpStatus: response.status,
          requestedCoordinates: {
            latitude: location.latitude,
            longitude: location.longitude,
          },
        },
      },
    };
  }

  const parsed = OpenMeteoSuccessSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: "INVALID_RESPONSE",
        userMessage: "Weather service returned an unexpected data structure.",
        diagnostics: {
          requestedCoordinates: {
            latitude: location.latitude,
            longitude: location.longitude,
          },
          issues: parsed.error.issues.map((issue) => ({
            field: issue.path.join(".") || "response",
            message: issue.message,
          })),
        },
      },
    };
  }

  const payload = parsed.data;
  const distanceKm = haversineDistanceKm(
    location.latitude,
    location.longitude,
    payload.latitude,
    payload.longitude,
  );
  const diagnostics: OpenMeteoDiagnostics = {
    httpStatus: response.status,
    requestedCoordinates: {
      latitude: location.latitude,
      longitude: location.longitude,
    },
    returnedCoordinates: {
      latitude: payload.latitude,
      longitude: payload.longitude,
    },
    distanceKm: Math.round(distanceKm * 100) / 100,
  };

  if (distanceKm > MAX_GRID_SNAP_DISTANCE_KM) {
    return {
      ok: false,
      error: {
        code: "COORDINATE_MISMATCH",
        userMessage:
          "Weather service returned coordinates too far from the requested farm location.",
        diagnostics,
      },
    };
  }

  const unitCheck = validateResponseUnitsAndLengths(payload);
  if (!unitCheck.ok) {
    return {
      ok: false,
      error: {
        code: "INVALID_RESPONSE",
        userMessage: "Weather service returned incompatible units or incomplete arrays.",
        diagnostics: {
          ...diagnostics,
          issues: [{ field: "response", message: unitCheck.reason }],
        },
      },
    };
  }

  const { units } = unitCheck;
  const tz = payload.timezone;

  const observedAt = formatUnixInTimezone(payload.current.time, tz).iso;
  const issuedAt = payload.current.time * 1000 <= now.getTime() ? observedAt : retrievedAt;

  const obsAvailable: WeatherVariableName[] = [];
  const obsMissing: WeatherVariableName[] = ["cloudCoverPct", "solarRadiationWm2"];

  const obsTemp = normalizeTemperatureC(payload.current.temperature_2m, units.currentTemp);
  const obsRain = normalizeRainfallMm(payload.current.precipitation, units.currentPrecip);
  const obsHum = normalizePercentage(payload.current.relative_humidity_2m, units.currentHumidity);
  const obsWind = normalizeWindSpeedKmh(payload.current.wind_speed_10m, units.currentWind);
  const obsGust =
    payload.current.wind_gusts_10m !== undefined &&
    payload.current.wind_gusts_10m !== null &&
    units.currentWindGust !== null
      ? normalizeWindSpeedKmh(payload.current.wind_gusts_10m, units.currentWindGust)
      : null;
  const obsDir = normalizeWindDirectionDeg(payload.current.wind_direction_10m);

  (obsTemp !== null ? obsAvailable : obsMissing).push("temperatureC");
  (obsRain !== null ? obsAvailable : obsMissing).push("rainfallMm");
  (obsHum !== null ? obsAvailable : obsMissing).push("relativeHumidityPct");
  (obsWind !== null ? obsAvailable : obsMissing).push("windSpeedKmh");
  (obsGust !== null ? obsAvailable : obsMissing).push("windGustKmh");
  (obsDir !== null ? obsAvailable : obsMissing).push("windDirectionDeg");

  const obsSource: WeatherSourceMetadata = {
    provider: "open-meteo",
    modelName: null,
    fetchedAt: retrievedAt,
    forecastIssuedAt: null,
    sourceReference: "open-meteo:/v1/forecast#current",
    freshness: evaluateDataFreshness(
      observedAt,
      retrievedAt,
      DEFAULT_FORECAST_FRESHNESS,
    ),
    availableVariables: obsAvailable,
    missingVariables: obsMissing,
  };

  const observation: WeatherObservation = {
    temperatureC: obsTemp,
    rainfallMm: obsRain,
    relativeHumidityPct: obsHum,
    windSpeedKmh: obsWind,
    windGustKmh: obsGust,
    windDirectionDeg: obsDir,
    observedAt,
    source: obsSource,
  };

  // Build extended hourly points from current observation hour across retrieved horizon,
  // while keeping NormalizedWeatherBundle.forecast.hourly24h capped at MAX_HOURLY_POINTS (24).
  const startIdx = payload.hourly.time.findIndex((t) => t >= payload.current.time);
  const effectiveStart = startIdx >= 0 ? startIdx : 0;

  let previousHourForecastDerived: HourlyForecastPoint | null = null;
  if (effectiveStart > 0) {
    const prevIdx = effectiveStart - 1;
    const rawPrevGust = payload.hourly.wind_gusts_10m?.[prevIdx] ?? null;
    const rawPrevEt0 = payload.hourly.et0_fao_evapotranspiration?.[prevIdx] ?? null;
    previousHourForecastDerived = {
      validAt: formatUnixInTimezone(payload.hourly.time[prevIdx], tz).iso,
      temperatureC: normalizeTemperatureC(payload.hourly.temperature_2m[prevIdx], units.hourlyTemp),
      precipitationMm: normalizeRainfallMm(payload.hourly.precipitation[prevIdx], units.hourlyPrecip),
      precipitationProbabilityPct: normalizePercentage(
        payload.hourly.precipitation_probability[prevIdx],
        units.hourlyProb,
      ),
      relativeHumidityPct: normalizePercentage(
        payload.hourly.relative_humidity_2m[prevIdx],
        units.hourlyHumidity,
      ),
      windSpeedKmh: normalizeWindSpeedKmh(payload.hourly.wind_speed_10m[prevIdx], units.hourlyWind),
      windGustKmh:
        rawPrevGust !== null && units.hourlyWindGust !== null
          ? normalizeWindSpeedKmh(rawPrevGust, units.hourlyWindGust)
          : null,
      windDirectionDeg: normalizeWindDirectionDeg(payload.hourly.wind_direction_10m[prevIdx]),
      cloudCoverPct: null,
      solarRadiationWm2: null,
      et0Mm:
        rawPrevEt0 !== null && units.hourlyEt0 !== null
          ? normalizeRainfallMm(rawPrevEt0, units.hourlyEt0)
          : null,
    };
  }

  const hourlyExtended: HourlyForecastPoint[] = [];
  for (let i = effectiveStart; i < payload.hourly.time.length; i++) {
    const rawGust = payload.hourly.wind_gusts_10m?.[i] ?? null;
    const rawHourlyEt0 = payload.hourly.et0_fao_evapotranspiration?.[i] ?? null;
    hourlyExtended.push({
      validAt: formatUnixInTimezone(payload.hourly.time[i], tz).iso,
      temperatureC: normalizeTemperatureC(payload.hourly.temperature_2m[i], units.hourlyTemp),
      precipitationMm: normalizeRainfallMm(payload.hourly.precipitation[i], units.hourlyPrecip),
      precipitationProbabilityPct: normalizePercentage(
        payload.hourly.precipitation_probability[i],
        units.hourlyProb,
      ),
      relativeHumidityPct: normalizePercentage(
        payload.hourly.relative_humidity_2m[i],
        units.hourlyHumidity,
      ),
      windSpeedKmh: normalizeWindSpeedKmh(payload.hourly.wind_speed_10m[i], units.hourlyWind),
      windGustKmh:
        rawGust !== null && units.hourlyWindGust !== null
          ? normalizeWindSpeedKmh(rawGust, units.hourlyWindGust)
          : null,
      windDirectionDeg: normalizeWindDirectionDeg(payload.hourly.wind_direction_10m[i]),
      cloudCoverPct: null,
      solarRadiationWm2: null,
      et0Mm:
        rawHourlyEt0 !== null && units.hourlyEt0 !== null
          ? normalizeRainfallMm(rawHourlyEt0, units.hourlyEt0)
          : null,
    });
  }

  const hourly24h = hourlyExtended.slice(0, MAX_HOURLY_POINTS);

  const daily7d: DailyForecastSummary[] = [];
  for (let i = 0; i < payload.daily.time.length; i++) {
    const startUnix = payload.daily.time[i];
    const endUnix =
      i + 1 < payload.daily.time.length ? payload.daily.time[i + 1] : startUnix + 86_400;
    const startFmt = formatUnixInTimezone(startUnix, tz);
    const endFmt = formatUnixInTimezone(endUnix, tz);
    const rawDailyEt0 = payload.daily.et0_fao_evapotranspiration?.[i] ?? null;

    daily7d.push({
      date: startFmt.date,
      validFrom: startFmt.iso,
      validTo: endFmt.iso,
      temperatureMinC: normalizeTemperatureC(payload.daily.temperature_2m_min[i], units.dailyTemp),
      temperatureMaxC: normalizeTemperatureC(payload.daily.temperature_2m_max[i], units.dailyTemp),
      precipitationMm: normalizeRainfallMm(payload.daily.precipitation_sum[i], units.dailyPrecip),
      precipitationProbabilityPct: normalizePercentage(
        payload.daily.precipitation_probability_max[i],
        units.dailyProb,
      ),
      relativeHumidityPct: null,
      windSpeedKmh: normalizeWindSpeedKmh(payload.daily.wind_speed_10m_max[i], units.dailyWind),
      windGustKmh: normalizeWindSpeedKmh(payload.daily.wind_gusts_10m_max[i], units.dailyWind),
      windDirectionDeg: null,
      cloudCoverPct: null,
      solarRadiationWm2: null,
      et0Mm:
        rawDailyEt0 !== null && units.dailyEt0 !== null
          ? normalizeRainfallMm(rawDailyEt0, units.dailyEt0)
          : null,
    });
  }

  const forecastValidFrom = daily7d[0].validFrom;
  const forecastValidTo = daily7d[daily7d.length - 1].validTo;

  const hasHourlyEt0 =
    payload.hourly.et0_fao_evapotranspiration !== undefined &&
    hourly24h.some((h) => h.et0Mm !== null);
  const hasDailyEt0 =
    payload.daily.et0_fao_evapotranspiration !== undefined &&
    daily7d.some((d) => d.et0Mm !== null);

  const forecastMissing: WeatherVariableName[] = ["cloudCoverPct", "solarRadiationWm2"];
  const forecastAvailable: WeatherVariableName[] = [
    "temperatureC",
    "temperatureMinC",
    "temperatureMaxC",
    "precipitationMm",
    "precipitationProbabilityPct",
    "relativeHumidityPct",
    "windSpeedKmh",
    "windGustKmh",
    "windDirectionDeg",
  ];
  if (hasHourlyEt0) {
    forecastAvailable.push("hourlyEt0Mm");
  } else {
    forecastMissing.push("hourlyEt0Mm");
  }
  if (hasDailyEt0) {
    forecastAvailable.push("dailyEt0Mm");
  } else {
    forecastMissing.push("dailyEt0Mm");
  }
  if (hasHourlyEt0 || hasDailyEt0) {
    forecastAvailable.push("et0Mm");
  } else {
    forecastMissing.push("et0Mm");
  }

  const forecastSource: WeatherSourceMetadata = {
    provider: "open-meteo",
    modelName: null,
    fetchedAt: retrievedAt,
    forecastIssuedAt: issuedAt,
    sourceReference: "open-meteo:/v1/forecast#hourly+daily",
    freshness: evaluateDataFreshness(
      issuedAt,
      retrievedAt,
      DEFAULT_FORECAST_FRESHNESS,
    ),
    availableVariables: forecastAvailable,
    missingVariables: forecastMissing,
  };

  const forecast: WeatherForecast = {
    issuedAt,
    retrievedAt,
    validFrom: forecastValidFrom,
    validTo: forecastValidTo,
    hourly24h,
    daily7d,
    source: forecastSource,
  };

  const hasNullInCoreHourly = hourly24h.some(
    (h) =>
      h.temperatureC === null ||
      h.precipitationMm === null ||
      h.windSpeedKmh === null,
  );
  const quality: WeatherDataQuality = {
    status: hasNullInCoreHourly || obsTemp === null ? "moderate" : "high",
    reasons: [
      `Open-Meteo forecast retrieved for ${tz}; cloudCoverPct and solarRadiationWm2 were not requested.`,
      ...(hasNullInCoreHourly
        ? ["Some hourly forecast values are null and preserved as missing."]
        : []),
    ],
    missingVariables: Array.from(new Set([...obsMissing, ...forecastMissing])),
    sourceDisagreements: [],
  };

  const bundle: NormalizedWeatherBundle = {
    location,
    observation,
    forecast,
    warnings: [],
    sources: [obsSource, forecastSource],
    quality,
  };

  const bundleValidation = validateNormalizedWeatherBundle(bundle, retrievedAt);
  if (!bundleValidation.ok) {
    return {
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        userMessage: "Weather data failed integrity validation checks.",
        diagnostics: {
          ...diagnostics,
          issues: bundleValidation.errors,
        },
      },
    };
  }

  return {
    ok: true,
    bundle: bundleValidation.value,
    diagnostics,
    hourlyExtended,
    previousHourForecastDerived,
  };
}
