/**
 * Deterministic validation for normalized weather data (Phase W1).
 *
 * Validation is kept strictly separate from unit normalization:
 * - Never silently replaces missing values with 0.
 * - Never coerces invalid numbers or timestamps into valid ones.
 * - Returns explicit ValidationIssue lists when data fails integrity rules.
 */

import type {
  DailyForecastSummary,
  DataFreshness,
  FarmLocation,
  HourlyForecastPoint,
  NormalizedWeatherBundle,
  WeatherDataQuality,
  WeatherForecast,
  WeatherObservation,
  WeatherSourceMetadata,
  WeatherWarning,
} from "./types.ts";

export interface ValidationIssue {
  field: string;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: ValidationIssue[] };

export interface FreshnessThresholds {
  /** Max age in minutes for data to be considered "fresh". */
  freshMaxMinutes: number;
  /** Max age in minutes before data is considered "stale". */
  agingMaxMinutes: number;
}

export const DEFAULT_OBSERVATION_FRESHNESS: FreshnessThresholds = {
  freshMaxMinutes: 90,
  agingMaxMinutes: 240,
};

export const DEFAULT_FORECAST_FRESHNESS: FreshnessThresholds = {
  freshMaxMinutes: 360,
  agingMaxMinutes: 720,
};

const MIN_TEMP_C = -90;
const MAX_TEMP_C = 65;
const MAX_WIND_KMH = 450;
const ISO_WITH_TZ_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function pushError(
  errors: ValidationIssue[],
  field: string,
  message: string,
): void {
  errors.push({ field, message });
}

function isValidCalendarDate(dateStr: string): boolean {
  if (!DATE_ONLY_REGEX.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  return (
    utc.getUTCFullYear() === y &&
    utc.getUTCMonth() === m - 1 &&
    utc.getUTCDate() === d
  );
}

export function parseTimestampMs(
  value: string,
  field: string,
  errors: ValidationIssue[],
): number | null {
  if (typeof value !== "string" || !ISO_WITH_TZ_REGEX.test(value)) {
    pushError(
      errors,
      field,
      `Timestamp "${String(value)}" must be ISO-8601 with explicit timezone (Z or ±HH:MM).`,
    );
    return null;
  }
  const datePart = value.slice(0, 10);
  if (!isValidCalendarDate(datePart)) {
    pushError(errors, field, `Timestamp "${value}" is not a valid calendar date.`);
    return null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    pushError(errors, field, `Timestamp "${value}" is not a valid calendar date.`);
    return null;
  }
  return ms;
}

function validateNullablePercentage(
  value: number | null,
  field: string,
  errors: ValidationIssue[],
): void {
  if (value === null) return;
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    pushError(
      errors,
      field,
      `Percentage must be between 0 and 100 (received ${String(value)}).`,
    );
  }
}

function validateNullableRainfall(
  value: number | null,
  field: string,
  errors: ValidationIssue[],
): void {
  if (value === null) return;
  if (!Number.isFinite(value) || value < 0) {
    pushError(
      errors,
      field,
      `Rainfall/precipitation cannot be negative (received ${String(value)}).`,
    );
  }
}

function validateNullableEt0(
  value: number | null | undefined,
  field: string,
  errors: ValidationIssue[],
): void {
  if (value === null || value === undefined) return;
  if (!Number.isFinite(value) || value < 0) {
    pushError(
      errors,
      field,
      `ET0 cannot be negative or non-finite (received ${String(value)}).`,
    );
  }
}

function validateNullableTemperature(
  value: number | null,
  field: string,
  errors: ValidationIssue[],
): void {
  if (value === null) return;
  if (!Number.isFinite(value) || value < MIN_TEMP_C || value > MAX_TEMP_C) {
    pushError(
      errors,
      field,
      `Temperature ${String(value)}°C is outside plausible range [${MIN_TEMP_C}, ${MAX_TEMP_C}].`,
    );
  }
}

function validateWindFields(
  speedKmh: number | null,
  gustKmh: number | null,
  directionDeg: number | null,
  prefix: string,
  errors: ValidationIssue[],
): void {
  if (speedKmh !== null) {
    if (!Number.isFinite(speedKmh) || speedKmh < 0 || speedKmh > MAX_WIND_KMH) {
      pushError(
        errors,
        `${prefix}.windSpeedKmh`,
        `Wind speed must be in [0, ${MAX_WIND_KMH}] km/h (received ${String(speedKmh)}).`,
      );
    }
  }
  if (gustKmh !== null) {
    if (!Number.isFinite(gustKmh) || gustKmh < 0 || gustKmh > MAX_WIND_KMH) {
      pushError(
        errors,
        `${prefix}.windGustKmh`,
        `Wind gust must be in [0, ${MAX_WIND_KMH}] km/h (received ${String(gustKmh)}).`,
      );
    }
  }
  if (
    speedKmh !== null &&
    gustKmh !== null &&
    Number.isFinite(speedKmh) &&
    Number.isFinite(gustKmh) &&
    gustKmh < speedKmh
  ) {
    pushError(
      errors,
      `${prefix}.windGustKmh`,
      `Wind gust (${gustKmh} km/h) cannot be less than sustained wind speed (${speedKmh} km/h).`,
    );
  }
  if (directionDeg !== null) {
    if (
      !Number.isFinite(directionDeg) ||
      directionDeg < 0 ||
      directionDeg >= 360
    ) {
      pushError(
        errors,
        `${prefix}.windDirectionDeg`,
        `Wind direction must be in [0, 360) degrees (received ${String(directionDeg)}).`,
      );
    }
  }
}

export function evaluateDataFreshness(
  timestampIso: string | null,
  referenceNowIso: string,
  thresholds: FreshnessThresholds,
): DataFreshness {
  if (!timestampIso) return "unknown";
  if (!ISO_WITH_TZ_REGEX.test(timestampIso) || !ISO_WITH_TZ_REGEX.test(referenceNowIso)) {
    return "unknown";
  }
  const tsMs = Date.parse(timestampIso);
  const nowMs = Date.parse(referenceNowIso);
  if (!Number.isFinite(tsMs) || !Number.isFinite(nowMs)) return "unknown";

  const ageMinutes = (nowMs - tsMs) / 60_000;
  if (ageMinutes < 0) return "unknown";
  if (ageMinutes <= thresholds.freshMaxMinutes) return "fresh";
  if (ageMinutes <= thresholds.agingMaxMinutes) return "aging";
  return "stale";
}

export function validateFarmLocation(
  location: FarmLocation,
): ValidationResult<FarmLocation> {
  const errors: ValidationIssue[] = [];

  if (
    !Number.isFinite(location.latitude) ||
    location.latitude < -90 ||
    location.latitude > 90
  ) {
    pushError(
      errors,
      "location.latitude",
      `Latitude must be between -90 and 90 (received ${String(location.latitude)}).`,
    );
  }
  if (
    !Number.isFinite(location.longitude) ||
    location.longitude < -180 ||
    location.longitude > 180
  ) {
    pushError(
      errors,
      "location.longitude",
      `Longitude must be between -180 and 180 (received ${String(location.longitude)}).`,
    );
  }
  if (
    location.elevationMeters !== undefined &&
    location.elevationMeters !== null &&
    !Number.isFinite(location.elevationMeters)
  ) {
    pushError(
      errors,
      "location.elevationMeters",
      "Elevation must be a finite number when provided.",
    );
  }
  if (!location.locationSource || location.locationSource.trim() === "") {
    pushError(
      errors,
      "location.locationSource",
      "locationSource must be a non-empty string.",
    );
  }
  if (
    (location.precision === "village" || location.precision === "block") &&
    !location.village?.trim() &&
    !location.block?.trim()
  ) {
    pushError(
      errors,
      "location.precision",
      `Precision "${location.precision}" requires village or block name.`,
    );
  }

  return errors.length === 0 ? { ok: true, value: location } : { ok: false, errors };
}

export function validateSourceMetadata(
  source: WeatherSourceMetadata,
  prefix = "source",
  referenceNowIso?: string,
  thresholds: FreshnessThresholds = DEFAULT_FORECAST_FRESHNESS,
): ValidationResult<WeatherSourceMetadata> {
  const errors: ValidationIssue[] = [];

  if (!source.provider || source.provider.trim() === "") {
    pushError(errors, `${prefix}.provider`, "Provider name is required.");
  }
  if (!source.sourceReference || source.sourceReference.trim() === "") {
    pushError(
      errors,
      `${prefix}.sourceReference`,
      "Source reference (station ID, URL, or dataset) is required.",
    );
  }

  const fetchedMs = parseTimestampMs(
    source.fetchedAt,
    `${prefix}.fetchedAt`,
    errors,
  );
  const issuedMs =
    source.forecastIssuedAt !== null
      ? parseTimestampMs(
          source.forecastIssuedAt,
          `${prefix}.forecastIssuedAt`,
          errors,
        )
      : null;

  if (fetchedMs !== null && issuedMs !== null && issuedMs > fetchedMs) {
    pushError(
      errors,
      `${prefix}.forecastIssuedAt`,
      "forecastIssuedAt cannot be later than fetchedAt.",
    );
  }

  if (referenceNowIso) {
    const computedFreshness = evaluateDataFreshness(
      source.forecastIssuedAt ?? source.fetchedAt,
      referenceNowIso,
      thresholds,
    );
    if (computedFreshness === "stale" && source.freshness === "fresh") {
      pushError(
        errors,
        `${prefix}.freshness`,
        "Source freshness is marked 'fresh' but timestamp exceeds staleness threshold.",
      );
    }
  }

  return errors.length === 0 ? { ok: true, value: source } : { ok: false, errors };
}

export function validateWeatherObservation(
  observation: WeatherObservation,
  referenceNowIso?: string,
): ValidationResult<WeatherObservation> {
  const errors: ValidationIssue[] = [];

  parseTimestampMs(observation.observedAt, "observation.observedAt", errors);
  validateNullableTemperature(
    observation.temperatureC,
    "observation.temperatureC",
    errors,
  );
  validateNullableRainfall(
    observation.rainfallMm,
    "observation.rainfallMm",
    errors,
  );
  validateNullablePercentage(
    observation.relativeHumidityPct,
    "observation.relativeHumidityPct",
    errors,
  );
  validateWindFields(
    observation.windSpeedKmh,
    observation.windGustKmh,
    observation.windDirectionDeg,
    "observation",
    errors,
  );

  const sourceRes = validateSourceMetadata(
    observation.source,
    "observation.source",
    referenceNowIso,
    DEFAULT_OBSERVATION_FRESHNESS,
  );
  if (!sourceRes.ok) errors.push(...sourceRes.errors);

  return errors.length === 0
    ? { ok: true, value: observation }
    : { ok: false, errors };
}

function validateHourlyPoint(
  point: HourlyForecastPoint,
  index: number,
  forecastFromMs: number | null,
  forecastToMs: number | null,
  previousMs: number | null,
  errors: ValidationIssue[],
): number | null {
  const prefix = `forecast.hourly24h[${index}]`;
  const validMs = parseTimestampMs(point.validAt, `${prefix}.validAt`, errors);

  if (validMs !== null) {
    if (previousMs !== null && validMs <= previousMs) {
      pushError(
        errors,
        `${prefix}.validAt`,
        "Hourly forecast timestamps must be strictly increasing.",
      );
    }
    if (forecastFromMs !== null && validMs < forecastFromMs) {
      pushError(
        errors,
        `${prefix}.validAt`,
        "Hourly forecast timestamp precedes forecast.validFrom.",
      );
    }
    if (forecastToMs !== null && validMs > forecastToMs) {
      pushError(
        errors,
        `${prefix}.validAt`,
        "Hourly forecast timestamp exceeds forecast.validTo.",
      );
    }
  }

  validateNullableTemperature(point.temperatureC, `${prefix}.temperatureC`, errors);
  validateNullableRainfall(point.precipitationMm, `${prefix}.precipitationMm`, errors);
  validateNullablePercentage(
    point.precipitationProbabilityPct,
    `${prefix}.precipitationProbabilityPct`,
    errors,
  );
  validateNullablePercentage(
    point.relativeHumidityPct,
    `${prefix}.relativeHumidityPct`,
    errors,
  );
  validateNullablePercentage(point.cloudCoverPct, `${prefix}.cloudCoverPct`, errors);
  validateWindFields(
    point.windSpeedKmh,
    point.windGustKmh,
    point.windDirectionDeg,
    prefix,
    errors,
  );
  if (
    point.solarRadiationWm2 !== null &&
    (!Number.isFinite(point.solarRadiationWm2) || point.solarRadiationWm2 < 0)
  ) {
    pushError(
      errors,
      `${prefix}.solarRadiationWm2`,
      `Solar radiation cannot be negative (received ${String(point.solarRadiationWm2)}).`,
    );
  }
  validateNullableEt0(point.et0Mm, `${prefix}.et0Mm`, errors);

  return validMs;
}

function validateDailySummary(
  day: DailyForecastSummary,
  index: number,
  previousFromMs: number | null,
  errors: ValidationIssue[],
): number | null {
  const prefix = `forecast.daily7d[${index}]`;
  if (!isValidCalendarDate(day.date)) {
    pushError(errors, `${prefix}.date`, `Date "${day.date}" must be a valid YYYY-MM-DD calendar date.`);
  }
  const fromMs = parseTimestampMs(day.validFrom, `${prefix}.validFrom`, errors);
  const toMs = parseTimestampMs(day.validTo, `${prefix}.validTo`, errors);
  if (fromMs !== null && previousFromMs !== null && fromMs <= previousFromMs) {
    pushError(
      errors,
      `${prefix}.validFrom`,
      "Daily summary validFrom timestamps must be strictly increasing.",
    );
  }
  if (fromMs !== null && toMs !== null && fromMs >= toMs) {
    pushError(
      errors,
      `${prefix}.validTo`,
      "Daily summary validTo must be strictly after validFrom.",
    );
  }

  validateNullableTemperature(day.temperatureMinC, `${prefix}.temperatureMinC`, errors);
  validateNullableTemperature(day.temperatureMaxC, `${prefix}.temperatureMaxC`, errors);
  if (
    day.temperatureMinC !== null &&
    day.temperatureMaxC !== null &&
    day.temperatureMinC > day.temperatureMaxC
  ) {
    pushError(
      errors,
      `${prefix}.temperatureMinC`,
      `temperatureMinC (${day.temperatureMinC}) cannot exceed temperatureMaxC (${day.temperatureMaxC}).`,
    );
  }

  validateNullableRainfall(day.precipitationMm, `${prefix}.precipitationMm`, errors);
  validateNullablePercentage(
    day.precipitationProbabilityPct,
    `${prefix}.precipitationProbabilityPct`,
    errors,
  );
  validateNullablePercentage(
    day.relativeHumidityPct,
    `${prefix}.relativeHumidityPct`,
    errors,
  );
  validateNullablePercentage(day.cloudCoverPct, `${prefix}.cloudCoverPct`, errors);
  validateWindFields(
    day.windSpeedKmh,
    day.windGustKmh,
    day.windDirectionDeg,
    prefix,
    errors,
  );
  if (
    day.solarRadiationWm2 !== null &&
    (!Number.isFinite(day.solarRadiationWm2) || day.solarRadiationWm2 < 0)
  ) {
    pushError(
      errors,
      `${prefix}.solarRadiationWm2`,
      `Solar radiation cannot be negative (received ${String(day.solarRadiationWm2)}).`,
    );
  }
  validateNullableEt0(day.et0Mm, `${prefix}.et0Mm`, errors);

  return fromMs;
}

export function validateWeatherForecast(
  forecast: WeatherForecast,
  referenceNowIso?: string,
): ValidationResult<WeatherForecast> {
  const errors: ValidationIssue[] = [];

  const issuedMs = parseTimestampMs(forecast.issuedAt, "forecast.issuedAt", errors);
  const retrievedMs = parseTimestampMs(
    forecast.retrievedAt,
    "forecast.retrievedAt",
    errors,
  );
  const validFromMs = parseTimestampMs(
    forecast.validFrom,
    "forecast.validFrom",
    errors,
  );
  const validToMs = parseTimestampMs(forecast.validTo, "forecast.validTo", errors);

  if (validFromMs !== null && validToMs !== null && validFromMs >= validToMs) {
    pushError(
      errors,
      "forecast.validTo",
      "forecast.validTo must be strictly after forecast.validFrom.",
    );
  }
  if (issuedMs !== null && retrievedMs !== null && issuedMs > retrievedMs) {
    pushError(
      errors,
      "forecast.issuedAt",
      "forecast.issuedAt cannot be later than forecast.retrievedAt.",
    );
  }
  if (issuedMs !== null && validToMs !== null && issuedMs > validToMs) {
    pushError(
      errors,
      "forecast.issuedAt",
      "forecast.issuedAt cannot be later than forecast.validTo.",
    );
  }

  if (forecast.hourly24h.length > 24) {
    pushError(
      errors,
      "forecast.hourly24h",
      `hourly24h cannot exceed 24 entries (received ${forecast.hourly24h.length}).`,
    );
  }
  if (forecast.daily7d.length > 7) {
    pushError(
      errors,
      "forecast.daily7d",
      `daily7d cannot exceed 7 entries (received ${forecast.daily7d.length}).`,
    );
  }

  let prevHourMs: number | null = null;
  forecast.hourly24h.forEach((point, idx) => {
    prevHourMs = validateHourlyPoint(
      point,
      idx,
      validFromMs,
      validToMs,
      prevHourMs,
      errors,
    );
  });

  let prevDayFromMs: number | null = null;
  forecast.daily7d.forEach((day, idx) => {
    prevDayFromMs = validateDailySummary(day, idx, prevDayFromMs, errors);
  });

  const sourceRes = validateSourceMetadata(
    forecast.source,
    "forecast.source",
    referenceNowIso,
    DEFAULT_FORECAST_FRESHNESS,
  );
  if (!sourceRes.ok) errors.push(...sourceRes.errors);

  return errors.length === 0 ? { ok: true, value: forecast } : { ok: false, errors };
}

export function validateWeatherWarning(
  warning: WeatherWarning,
  index = 0,
): ValidationResult<WeatherWarning> {
  const errors: ValidationIssue[] = [];
  const prefix = `warnings[${index}]`;

  if (!warning.warningType.trim()) {
    pushError(errors, `${prefix}.warningType`, "warningType is required.");
  }
  if (!warning.description.trim()) {
    pushError(errors, `${prefix}.description`, "description is required.");
  }
  if (!warning.affectedArea.trim()) {
    pushError(errors, `${prefix}.affectedArea`, "affectedArea is required.");
  }
  if (!warning.issuingAuthority.trim()) {
    pushError(
      errors,
      `${prefix}.issuingAuthority`,
      "issuingAuthority is required.",
    );
  }

  parseTimestampMs(warning.issuedAt, `${prefix}.issuedAt`, errors);
  const fromMs = parseTimestampMs(warning.validFrom, `${prefix}.validFrom`, errors);
  const toMs = parseTimestampMs(warning.validTo, `${prefix}.validTo`, errors);

  if (fromMs !== null && toMs !== null && fromMs >= toMs) {
    pushError(
      errors,
      `${prefix}.validTo`,
      "Warning validTo must be strictly after validFrom.",
    );
  }

  return errors.length === 0 ? { ok: true, value: warning } : { ok: false, errors };
}

export function validateNormalizedWeatherBundle(
  bundle: NormalizedWeatherBundle,
  referenceNowIso?: string,
): ValidationResult<NormalizedWeatherBundle> {
  const errors: ValidationIssue[] = [];

  const locRes = validateFarmLocation(bundle.location);
  if (!locRes.ok) errors.push(...locRes.errors);

  if (bundle.observation !== null) {
    const obsRes = validateWeatherObservation(bundle.observation, referenceNowIso);
    if (!obsRes.ok) errors.push(...obsRes.errors);
  }

  if (bundle.forecast !== null) {
    const fcRes = validateWeatherForecast(bundle.forecast, referenceNowIso);
    if (!fcRes.ok) errors.push(...fcRes.errors);
  }

  bundle.warnings.forEach((warning, idx) => {
    const warnRes = validateWeatherWarning(warning, idx);
    if (!warnRes.ok) errors.push(...warnRes.errors);
  });

  bundle.sources.forEach((source, idx) => {
    const srcRes = validateSourceMetadata(
      source,
      `sources[${idx}]`,
      referenceNowIso,
    );
    if (!srcRes.ok) errors.push(...srcRes.errors);
  });

  const quality: WeatherDataQuality = bundle.quality;
  if (quality.reasons.length === 0) {
    pushError(
      errors,
      "quality.reasons",
      "WeatherDataQuality must include at least one reason explaining the assigned status.",
    );
  }
  if (
    bundle.observation === null &&
    bundle.forecast === null &&
    quality.status !== "insufficient"
  ) {
    pushError(
      errors,
      "quality.status",
      "quality.status must be 'insufficient' when both observation and forecast are null.",
    );
  }

  return errors.length === 0 ? { ok: true, value: bundle } : { ok: false, errors };
}
