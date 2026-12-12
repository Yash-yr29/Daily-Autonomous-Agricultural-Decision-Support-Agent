/**
 * Normalized weather data model for Farmer Morning Advisor (Phase W1).
 *
 * Design invariants:
 * - Observations and forecasts are strictly separated.
 * - Forecast issue time, retrieval time, and valid time are tracked separately.
 * - Missing values are represented as `null` and never coerced to `0`.
 * - Two providers are never assumed to be independent.
 */

export type WeatherProviderId = "imd" | "open-meteo" | (string & {});

export type LocationPrecision = "gps" | "village" | "block";

export interface FarmLocation {
  latitude: number;
  longitude: number;
  village?: string | null;
  block?: string | null;
  district?: string | null;
  state?: string | null;
  elevationMeters?: number | null;
  precision: LocationPrecision;
  locationSource: string;
}

export type DataFreshness = "fresh" | "aging" | "stale" | "unknown";

export type WeatherVariableName =
  | "temperatureC"
  | "temperatureMinC"
  | "temperatureMaxC"
  | "rainfallMm"
  | "precipitationMm"
  | "precipitationProbabilityPct"
  | "relativeHumidityPct"
  | "windSpeedKmh"
  | "windGustKmh"
  | "windDirectionDeg"
  | "cloudCoverPct"
  | "solarRadiationWm2"
  | "et0Mm"
  | "hourlyEt0Mm"
  | "dailyEt0Mm";

export interface WeatherSourceMetadata {
  provider: WeatherProviderId;
  modelName: string | null;
  fetchedAt: string;
  forecastIssuedAt: string | null;
  sourceReference: string;
  freshness: DataFreshness;
  availableVariables: WeatherVariableName[];
  missingVariables: WeatherVariableName[];
}

export interface WeatherObservation {
  /** Actual observed air temperature in Celsius, or null if unavailable. */
  temperatureC: number | null;
  /** Actual observed rainfall in millimetres, or null if unavailable. */
  rainfallMm: number | null;
  /** Observed relative humidity (0–100%), or null if unavailable. */
  relativeHumidityPct: number | null;
  /** Observed sustained wind speed in km/h, or null if unavailable. */
  windSpeedKmh: number | null;
  /** Observed wind gust in km/h, or null if unavailable. */
  windGustKmh: number | null;
  /** Observed wind direction in degrees [0, 360), or null if unavailable. */
  windDirectionDeg: number | null;
  /** ISO-8601 timestamp with timezone offset when the observation was recorded. */
  observedAt: string;
  source: WeatherSourceMetadata;
}

export interface HourlyForecastPoint {
  /** ISO-8601 timestamp with timezone offset for which this hourly forecast is valid. */
  validAt: string;
  temperatureC: number | null;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  relativeHumidityPct: number | null;
  windSpeedKmh: number | null;
  windGustKmh: number | null;
  windDirectionDeg: number | null;
  cloudCoverPct: number | null;
  solarRadiationWm2: number | null;
  /** FAO-56 reference evapotranspiration (mm), or null if unavailable. */
  et0Mm?: number | null;
}

export interface DailyForecastSummary {
  /** Calendar date in YYYY-MM-DD format (farm local date). */
  date: string;
  /** ISO-8601 start of the daily validity period (inclusive). */
  validFrom: string;
  /** ISO-8601 end of the daily validity period (exclusive). */
  validTo: string;
  temperatureMinC: number | null;
  temperatureMaxC: number | null;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  relativeHumidityPct: number | null;
  windSpeedKmh: number | null;
  windGustKmh: number | null;
  windDirectionDeg: number | null;
  cloudCoverPct: number | null;
  solarRadiationWm2: number | null;
  /** FAO-56 reference evapotranspiration (mm), or null if unavailable. */
  et0Mm?: number | null;
}

export interface WeatherForecast {
  /** ISO-8601 timestamp when the forecast model run was issued/initialized. */
  issuedAt: string;
  /** ISO-8601 timestamp when the forecast was retrieved from the provider. */
  retrievedAt: string;
  /** ISO-8601 start of the overall forecast validity period. */
  validFrom: string;
  /** ISO-8601 end of the overall forecast validity period. */
  validTo: string;
  /** Detailed hourly forecast points covering the next 24 hours. */
  hourly24h: HourlyForecastPoint[];
  /** Daily forecast summaries covering the next 7 days. */
  daily7d: DailyForecastSummary[];
  source: WeatherSourceMetadata;
}

export type WarningSeverity = "advisory" | "watch" | "warning" | "extreme";

export interface WeatherWarning {
  warningType: string;
  severity: WarningSeverity;
  description: string;
  affectedArea: string;
  issuedAt: string;
  validFrom: string;
  validTo: string;
  issuingAuthority: string;
}

export type QualityStatus = "high" | "moderate" | "low" | "insufficient";

export interface SourceDisagreement {
  variable: WeatherVariableName;
  providers: WeatherProviderId[];
  detail: string;
  /** Explicitly tracks whether providers may share underlying NWP inputs. */
  assumedIndependent: false;
}

export interface WeatherDataQuality {
  status: QualityStatus;
  reasons: string[];
  missingVariables: WeatherVariableName[];
  sourceDisagreements: SourceDisagreement[];
}

export interface NormalizedWeatherBundle {
  location: FarmLocation;
  observation: WeatherObservation | null;
  forecast: WeatherForecast | null;
  warnings: WeatherWarning[];
  sources: WeatherSourceMetadata[];
  quality: WeatherDataQuality;
}
