/**
 * Deterministic Weather Intelligence Engine (Phase W3).
 *
 * Accepts a `NormalizedWeatherBundle` (W1/W2) and produces a structured
 * `WeatherBrief` with rain windows, wind/temperature/humidity summaries,
 * data quality diagnostics, and rule-based weather signals.
 *
 * Boundaries:
 * - Pure weather intelligence only (NOT irrigation, pesticide, or soil advice).
 * - Never fabricates missing values or coerces `null` to `0`.
 * - Never claims official IMD alerts from Open-Meteo data.
 */

import type {
  DataFreshness,
  FarmLocation,
  HourlyForecastPoint,
  NormalizedWeatherBundle,
  QualityStatus,
  WeatherProviderId,
  WeatherVariableName,
  WeatherWarning,
} from "./types.ts";
import {
  DEFAULT_FORECAST_FRESHNESS,
  DEFAULT_OBSERVATION_FRESHNESS,
  evaluateDataFreshness,
  validateNormalizedWeatherBundle,
} from "./validate.ts";

export interface WeatherIntelligenceConfig {
  /** Minimum hourly precipitation (mm) to count as meaningful rain. */
  meaningfulRainMm: number;
  /** Minimum hourly precipitation probability (%) to count as meaningful rain. */
  meaningfulRainProbabilityPct: number;
  /** 24h max precipitation probability (%) triggering MODERATE_RAIN_PROBABILITY. */
  moderateRainProbabilityPct: number;
  /** 24h max precipitation probability (%) triggering HIGH_RAIN_PROBABILITY. */
  highRainProbabilityPct: number;
  /** 24h expected rainfall total (mm) triggering HEAVY_RAINFALL_EXPECTED. */
  heavyRainfall24hMm: number;
  /** Sustained wind speed (km/h) triggering HIGH_WIND. */
  highWindKmh: number;
  /** Air temperature (°C) triggering HIGH_TEMPERATURE. */
  highTemperatureC: number;
}

/**
 * Default configurable operational alert thresholds.
 * These are NOT universal agronomic standards or official IMD advisory criteria.
 */
export const DEFAULT_WEATHER_INTELLIGENCE_CONFIG: WeatherIntelligenceConfig = {
  meaningfulRainMm: 0.5,
  meaningfulRainProbabilityPct: 50,
  moderateRainProbabilityPct: 40,
  highRainProbabilityPct: 70,
  heavyRainfall24hMm: 25,
  highWindKmh: 30,
  highTemperatureC: 38,
};

export type WeatherSignalId =
  | "HIGH_RAIN_PROBABILITY"
  | "MODERATE_RAIN_PROBABILITY"
  | "HEAVY_RAINFALL_EXPECTED"
  | "HIGH_WIND"
  | "HIGH_TEMPERATURE"
  | "INSUFFICIENT_WEATHER_DATA";

export type WeatherSignalSeverity = "info" | "advisory" | "warning";

export interface WeatherSignalEvidence {
  metric: string;
  value: number | string | null;
  unit?: string;
  timestamp?: string;
}

export interface WeatherSignal {
  id: WeatherSignalId;
  severity: WeatherSignalSeverity;
  window: {
    start: string | null;
    end: string | null;
    label: string;
  };
  evidence: WeatherSignalEvidence[];
  explanation: string;
}

export interface RainWindowSummary {
  windowStart: string | null;
  windowEnd: string | null;
  hourCount: number;
  expectedHourCount: number;
  maxProbabilityPct: number | null;
  totalExpectedRainfallMm: number | null;
  missingHoursCount: number;
  isPartial: boolean;
}

export interface FirstMeaningfulRain {
  validAt: string;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
}

export interface SourceQualitySummary {
  provider: WeatherProviderId;
  fetchedAt: string;
  forecastIssuedAt: string | null;
  ageMinutes: number | null;
  freshness: DataFreshness;
}

export interface WeatherBrief {
  generatedAt: string;
  location: FarmLocation;
  rainOutlook: {
    windows: {
      next6h: RainWindowSummary;
      next12h: RainWindowSummary;
      next24h: RainWindowSummary;
    };
    firstMeaningfulRain: FirstMeaningfulRain | null;
  };
  wind: {
    currentSpeedKmh: number | null;
    currentGustKmh: number | null;
    currentDirectionDeg: number | null;
    maxForecastSpeed24hKmh: number | null;
    maxForecastSpeedAt: string | null;
    maxForecastGust24hKmh: number | null;
    maxForecastGustAt: string | null;
  };
  temperature: {
    currentC: number | null;
    forecast24hMinC: { value: number; validAt: string } | null;
    forecast24hMaxC: { value: number; validAt: string } | null;
    forecast7dMinC: { value: number; date: string } | null;
    forecast7dMaxC: { value: number; date: string } | null;
  };
  humidity: {
    currentPct: number | null;
    forecast24hMinPct: number | null;
    forecast24hMaxPct: number | null;
    forecast24hAvgPct: number | null;
  };
  dataQuality: {
    status: QualityStatus;
    sources: SourceQualitySummary[];
    missingVariables: WeatherVariableName[];
    warnings: string[];
  };
  signals: WeatherSignal[];
  officialWarnings: WeatherWarning[];
}

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function summarizeRainWindow(
  points: HourlyForecastPoint[],
  startMs: number,
  hours: number,
): RainWindowSummary {
  const endMs = startMs + hours * 3_600_000;
  const inWindow = points.filter((p) => {
    const ms = Date.parse(p.validAt);
    return Number.isFinite(ms) && ms >= startMs && ms < endMs;
  });

  if (inWindow.length === 0) {
    return {
      windowStart: null,
      windowEnd: null,
      hourCount: 0,
      expectedHourCount: hours,
      maxProbabilityPct: null,
      totalExpectedRainfallMm: null,
      missingHoursCount: hours,
      isPartial: true,
    };
  }

  let maxProb: number | null = null;
  let rainSum = 0;
  let validRainCount = 0;

  for (const pt of inWindow) {
    if (pt.precipitationProbabilityPct !== null) {
      maxProb =
        maxProb === null
          ? pt.precipitationProbabilityPct
          : Math.max(maxProb, pt.precipitationProbabilityPct);
    }
    if (pt.precipitationMm !== null) {
      rainSum += pt.precipitationMm;
      validRainCount++;
    }
  }

  const missingHoursCount =
    Math.max(0, hours - inWindow.length) + (inWindow.length - validRainCount);

  return {
    windowStart: inWindow[0].validAt,
    windowEnd: inWindow[inWindow.length - 1].validAt,
    hourCount: inWindow.length,
    expectedHourCount: hours,
    maxProbabilityPct: maxProb,
    totalExpectedRainfallMm: validRainCount > 0 ? roundTo(rainSum) : null,
    missingHoursCount,
    isPartial: inWindow.length < hours || validRainCount < inWindow.length,
  };
}

function findFirstMeaningfulRain(
  points: HourlyForecastPoint[],
  config: WeatherIntelligenceConfig,
): FirstMeaningfulRain | null {
  for (const pt of points) {
    const byMm =
      pt.precipitationMm !== null &&
      pt.precipitationMm >= config.meaningfulRainMm;
    const byProb =
      pt.precipitationProbabilityPct !== null &&
      pt.precipitationProbabilityPct >= config.meaningfulRainProbabilityPct;
    if (byMm || byProb) {
      return {
        validAt: pt.validAt,
        precipitationMm: pt.precipitationMm,
        precipitationProbabilityPct: pt.precipitationProbabilityPct,
      };
    }
  }
  return null;
}

function computeSourceQuality(
  bundle: NormalizedWeatherBundle,
  nowMs: number,
  nowIso: string,
): {
  sources: SourceQualitySummary[];
  hasStale: boolean;
  warnings: string[];
} {
  const warnings: string[] = [];
  let hasStale = false;

  const allSources =
    bundle.sources.length > 0
      ? bundle.sources
      : [
          ...(bundle.observation ? [bundle.observation.source] : []),
          ...(bundle.forecast ? [bundle.forecast.source] : []),
        ];

  const sources: SourceQualitySummary[] = allSources.map((src) => {
    const refTs = src.forecastIssuedAt ?? src.fetchedAt;
    const refMs = Date.parse(refTs);
    const ageMinutes = Number.isFinite(refMs)
      ? Math.round(((nowMs - refMs) / 60_000) * 10) / 10
      : null;

    const thresholds =
      src.forecastIssuedAt === null
        ? DEFAULT_OBSERVATION_FRESHNESS
        : DEFAULT_FORECAST_FRESHNESS;
    const freshness = evaluateDataFreshness(refTs, nowIso, thresholds);

    if (freshness === "stale") {
      hasStale = true;
      warnings.push(
        `Source "${src.provider}" data is stale (age ${String(ageMinutes)} min).`,
      );
    } else if (freshness === "aging") {
      warnings.push(
        `Source "${src.provider}" data is aging (age ${String(ageMinutes)} min).`,
      );
    }

    return {
      provider: src.provider,
      fetchedAt: src.fetchedAt,
      forecastIssuedAt: src.forecastIssuedAt,
      ageMinutes,
      freshness,
    };
  });

  if (bundle.observation === null) {
    warnings.push("Current weather observation is unavailable.");
  }
  if (bundle.forecast === null) {
    warnings.push("Weather forecast is unavailable.");
  } else if (bundle.forecast.hourly24h.length === 0) {
    warnings.push("Hourly 24-hour forecast is empty.");
  }

  return { sources, hasStale, warnings };
}

export function buildWeatherBrief(
  bundle: NormalizedWeatherBundle,
  configOverrides: Partial<WeatherIntelligenceConfig> = {},
  now: Date = new Date(),
): WeatherBrief {
  const config: WeatherIntelligenceConfig = {
    ...DEFAULT_WEATHER_INTELLIGENCE_CONFIG,
    ...configOverrides,
  };
  const nowIso = now.toISOString();
  const nowMs = now.getTime();

  const validation = validateNormalizedWeatherBundle(bundle, nowIso);
  const { sources, hasStale, warnings: qualityWarnings } = computeSourceQuality(
    bundle,
    nowMs,
    nowIso,
  );

  if (!validation.ok) {
    qualityWarnings.unshift(
      ...validation.errors.map((e) => `${e.field}: ${e.message}`),
    );
    return {
      generatedAt: nowIso,
      location: bundle.location,
      rainOutlook: {
        windows: {
          next6h: summarizeRainWindow([], nowMs, 6),
          next12h: summarizeRainWindow([], nowMs, 12),
          next24h: summarizeRainWindow([], nowMs, 24),
        },
        firstMeaningfulRain: null,
      },
      wind: {
        currentSpeedKmh: null,
        currentGustKmh: null,
        currentDirectionDeg: null,
        maxForecastSpeed24hKmh: null,
        maxForecastSpeedAt: null,
        maxForecastGust24hKmh: null,
        maxForecastGustAt: null,
      },
      temperature: {
        currentC: null,
        forecast24hMinC: null,
        forecast24hMaxC: null,
        forecast7dMinC: null,
        forecast7dMaxC: null,
      },
      humidity: {
        currentPct: null,
        forecast24hMinPct: null,
        forecast24hMaxPct: null,
        forecast24hAvgPct: null,
      },
      dataQuality: {
        status: "insufficient",
        sources,
        missingVariables: bundle.quality.missingVariables,
        warnings: qualityWarnings,
      },
      signals: [
        {
          id: "INSUFFICIENT_WEATHER_DATA",
          severity: "warning",
          window: { start: null, end: null, label: "validation" },
          evidence: validation.errors.map((e) => ({
            metric: e.field,
            value: e.message,
          })),
          explanation:
            "Weather bundle failed integrity validation; metrics are withheld rather than estimated.",
        },
      ],
      officialWarnings: bundle.warnings,
    };
  }

  const hourly = bundle.forecast?.hourly24h ?? [];
  const daily = bundle.forecast?.daily7d ?? [];
  const anchorMs =
    hourly.length > 0 ? Date.parse(hourly[0].validAt) : nowMs;

  const next6h = summarizeRainWindow(hourly, anchorMs, 6);
  const next12h = summarizeRainWindow(hourly, anchorMs, 12);
  const next24h = summarizeRainWindow(hourly, anchorMs, 24);
  const firstMeaningfulRain = findFirstMeaningfulRain(hourly, config);

  // Wind calculations (gusts only when actual gust data exists)
  let maxSpeed: { value: number; validAt: string } | null = null;
  let maxGust: { value: number; validAt: string } | null = null;
  let temp24hMin: { value: number; validAt: string } | null = null;
  let temp24hMax: { value: number; validAt: string } | null = null;
  let hum24hMin: number | null = null;
  let hum24hMax: number | null = null;
  let humSum = 0;
  let humCount = 0;

  for (const pt of hourly) {
    if (
      pt.windSpeedKmh !== null &&
      (maxSpeed === null || pt.windSpeedKmh > maxSpeed.value)
    ) {
      maxSpeed = { value: pt.windSpeedKmh, validAt: pt.validAt };
    }
    if (
      pt.windGustKmh !== null &&
      (maxGust === null || pt.windGustKmh > maxGust.value)
    ) {
      maxGust = { value: pt.windGustKmh, validAt: pt.validAt };
    }
    if (pt.temperatureC !== null) {
      if (temp24hMin === null || pt.temperatureC < temp24hMin.value) {
        temp24hMin = { value: pt.temperatureC, validAt: pt.validAt };
      }
      if (temp24hMax === null || pt.temperatureC > temp24hMax.value) {
        temp24hMax = { value: pt.temperatureC, validAt: pt.validAt };
      }
    }
    if (pt.relativeHumidityPct !== null) {
      hum24hMin =
        hum24hMin === null
          ? pt.relativeHumidityPct
          : Math.min(hum24hMin, pt.relativeHumidityPct);
      hum24hMax =
        hum24hMax === null
          ? pt.relativeHumidityPct
          : Math.max(hum24hMax, pt.relativeHumidityPct);
      humSum += pt.relativeHumidityPct;
      humCount++;
    }
  }

  let temp7dMin: { value: number; date: string } | null = null;
  let temp7dMax: { value: number; date: string } | null = null;
  for (const day of daily) {
    if (
      day.temperatureMinC !== null &&
      (temp7dMin === null || day.temperatureMinC < temp7dMin.value)
    ) {
      temp7dMin = { value: day.temperatureMinC, date: day.date };
    }
    if (
      day.temperatureMaxC !== null &&
      (temp7dMax === null || day.temperatureMaxC > temp7dMax.value)
    ) {
      temp7dMax = { value: day.temperatureMaxC, date: day.date };
    }
  }

  const signals: WeatherSignal[] = [];
  const window24h = {
    start: next24h.windowStart,
    end: next24h.windowEnd,
    label: "next_24h",
  };

  if (
    (bundle.observation === null && bundle.forecast === null) ||
    hourly.length === 0 ||
    hasStale ||
    bundle.quality.status === "insufficient"
  ) {
    signals.push({
      id: "INSUFFICIENT_WEATHER_DATA",
      severity: "warning",
      window: window24h,
      evidence: [
        { metric: "qualityStatus", value: bundle.quality.status },
        { metric: "hourlyCount", value: hourly.length },
        { metric: "hasStaleSource", value: String(hasStale) },
      ],
      explanation:
        "Weather data is incomplete, missing, or stale; review data quality warnings before relying on this brief.",
    });
  }

  if (
    next24h.maxProbabilityPct !== null &&
    next24h.maxProbabilityPct >= config.highRainProbabilityPct
  ) {
    signals.push({
      id: "HIGH_RAIN_PROBABILITY",
      severity: "warning",
      window: window24h,
      evidence: [
        {
          metric: "maxProbabilityPct",
          value: next24h.maxProbabilityPct,
          unit: "%",
          timestamp: firstMeaningfulRain?.validAt,
        },
        {
          metric: "totalExpectedRainfallMm",
          value: next24h.totalExpectedRainfallMm,
          unit: "mm",
        },
      ],
      explanation: `Forecast rain probability reaches ${next24h.maxProbabilityPct}% in the next 24 hours (threshold ${config.highRainProbabilityPct}%).`,
    });
  } else if (
    next24h.maxProbabilityPct !== null &&
    next24h.maxProbabilityPct >= config.moderateRainProbabilityPct
  ) {
    signals.push({
      id: "MODERATE_RAIN_PROBABILITY",
      severity: "advisory",
      window: window24h,
      evidence: [
        {
          metric: "maxProbabilityPct",
          value: next24h.maxProbabilityPct,
          unit: "%",
        },
        {
          metric: "totalExpectedRainfallMm",
          value: next24h.totalExpectedRainfallMm,
          unit: "mm",
        },
      ],
      explanation: `Forecast rain probability reaches ${next24h.maxProbabilityPct}% in the next 24 hours (threshold ${config.moderateRainProbabilityPct}%).`,
    });
  }

  if (
    next24h.totalExpectedRainfallMm !== null &&
    next24h.totalExpectedRainfallMm >= config.heavyRainfall24hMm
  ) {
    signals.push({
      id: "HEAVY_RAINFALL_EXPECTED",
      severity: "warning",
      window: window24h,
      evidence: [
        {
          metric: "totalExpectedRainfallMm",
          value: next24h.totalExpectedRainfallMm,
          unit: "mm",
        },
      ],
      explanation: `Expected 24-hour rainfall total is ${next24h.totalExpectedRainfallMm} mm (threshold ${config.heavyRainfall24hMm} mm).`,
    });
  }

  const currentWind = bundle.observation?.windSpeedKmh ?? null;
  const peakWind =
    maxSpeed !== null && (currentWind === null || maxSpeed.value >= currentWind)
      ? { value: maxSpeed.value, timestamp: maxSpeed.validAt }
      : currentWind !== null && bundle.observation
        ? { value: currentWind, timestamp: bundle.observation.observedAt }
        : null;

  if (peakWind !== null && peakWind.value >= config.highWindKmh) {
    signals.push({
      id: "HIGH_WIND",
      severity: "advisory",
      window: window24h,
      evidence: [
        {
          metric: "windSpeedKmh",
          value: peakWind.value,
          unit: "km/h",
          timestamp: peakWind.timestamp,
        },
      ],
      explanation: `Wind speed reaches ${peakWind.value} km/h (configured alert threshold ${config.highWindKmh} km/h).`,
    });
  }

  const currentTemp = bundle.observation?.temperatureC ?? null;
  const peakTemp =
    temp24hMax !== null && (currentTemp === null || temp24hMax.value >= currentTemp)
      ? { value: temp24hMax.value, timestamp: temp24hMax.validAt }
      : currentTemp !== null && bundle.observation
        ? { value: currentTemp, timestamp: bundle.observation.observedAt }
        : null;

  if (peakTemp !== null && peakTemp.value >= config.highTemperatureC) {
    signals.push({
      id: "HIGH_TEMPERATURE",
      severity: "advisory",
      window: window24h,
      evidence: [
        {
          metric: "temperatureC",
          value: peakTemp.value,
          unit: "°C",
          timestamp: peakTemp.timestamp,
        },
      ],
      explanation: `Temperature reaches ${peakTemp.value}°C (configured alert threshold ${config.highTemperatureC}°C).`,
    });
  }

  const effectiveStatus: QualityStatus =
    hasStale && bundle.quality.status === "high"
      ? "low"
      : hourly.length === 0 && bundle.quality.status === "high"
        ? "moderate"
        : bundle.quality.status;

  return {
    generatedAt: nowIso,
    location: bundle.location,
    rainOutlook: {
      windows: { next6h, next12h, next24h },
      firstMeaningfulRain,
    },
    wind: {
      currentSpeedKmh: bundle.observation?.windSpeedKmh ?? null,
      currentGustKmh: bundle.observation?.windGustKmh ?? null,
      currentDirectionDeg: bundle.observation?.windDirectionDeg ?? null,
      maxForecastSpeed24hKmh: maxSpeed?.value ?? null,
      maxForecastSpeedAt: maxSpeed?.validAt ?? null,
      maxForecastGust24hKmh: maxGust?.value ?? null,
      maxForecastGustAt: maxGust?.validAt ?? null,
    },
    temperature: {
      currentC: bundle.observation?.temperatureC ?? null,
      forecast24hMinC: temp24hMin,
      forecast24hMaxC: temp24hMax,
      forecast7dMinC: temp7dMin,
      forecast7dMaxC: temp7dMax,
    },
    humidity: {
      currentPct: bundle.observation?.relativeHumidityPct ?? null,
      forecast24hMinPct: hum24hMin,
      forecast24hMaxPct: hum24hMax,
      forecast24hAvgPct: humCount > 0 ? roundTo(humSum / humCount) : null,
    },
    dataQuality: {
      status: effectiveStatus,
      sources,
      missingVariables: bundle.quality.missingVariables,
      warnings: qualityWarnings,
    },
    signals,
    officialWarnings: bundle.warnings,
  };
}
