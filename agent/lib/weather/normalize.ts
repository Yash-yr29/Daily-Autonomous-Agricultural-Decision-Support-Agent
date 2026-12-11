/**
 * Pure unit normalization utilities for weather data.
 *
 * Internal canonical units:
 * - Temperature: Celsius (°C)
 * - Rainfall / Precipitation: millimetres (mm)
 * - Wind speed / gust: kilometres per hour (km/h)
 * - Wind direction: degrees [0, 360)
 * - Relative humidity & precipitation probability: percentage [0, 100]
 *
 * Missing values (`null` or `undefined`) always return `null` and are never coerced to `0`.
 */

export type TemperatureUnit = "celsius" | "fahrenheit" | "kelvin";
export type PrecipitationUnit = "mm" | "cm" | "meters" | "inches";
export type WindSpeedUnit = "kmh" | "ms" | "mph" | "knots";
export type PercentageUnit = "percent" | "fraction";

const CARDINAL_DEGREES: Readonly<Record<string, number>> = {
  N: 0,
  NNE: 22.5,
  NE: 45,
  ENE: 67.5,
  E: 90,
  ESE: 112.5,
  SE: 135,
  SSE: 157.5,
  S: 180,
  SSW: 202.5,
  SW: 225,
  WSW: 247.5,
  W: 270,
  WNW: 292.5,
  NW: 315,
  NNW: 337.5,
};

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function normalizeTemperatureC(
  value: number | null | undefined,
  unit: TemperatureUnit = "celsius",
): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid temperature value: ${String(value)}`);
  }

  switch (unit) {
    case "celsius":
      return roundTo(value);
    case "fahrenheit":
      return roundTo(((value - 32) * 5) / 9);
    case "kelvin":
      return roundTo(value - 273.15);
  }
}

export function normalizeRainfallMm(
  value: number | null | undefined,
  unit: PrecipitationUnit = "mm",
): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid rainfall value: ${String(value)}`);
  }

  switch (unit) {
    case "mm":
      return roundTo(value);
    case "cm":
      return roundTo(value * 10);
    case "meters":
      return roundTo(value * 1000);
    case "inches":
      return roundTo(value * 25.4);
  }
}

export function normalizeWindSpeedKmh(
  value: number | null | undefined,
  unit: WindSpeedUnit = "kmh",
): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid wind speed value: ${String(value)}`);
  }

  switch (unit) {
    case "kmh":
      return roundTo(value);
    case "ms":
      return roundTo(value * 3.6);
    case "mph":
      return roundTo(value * 1.609344);
    case "knots":
      return roundTo(value * 1.852);
  }
}

export function normalizeWindDirectionDeg(
  value: number | string | null | undefined,
): number | null {
  if (value === null || value === undefined) return null;

  if (typeof value === "string") {
    const trimmed = value.trim().toUpperCase();
    if (trimmed === "") return null;
    if (trimmed in CARDINAL_DEGREES) {
      return CARDINAL_DEGREES[trimmed];
    }
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) {
      throw new Error(`Invalid wind direction string: "${value}"`);
    }
    return normalizeWindDirectionDeg(numeric);
  }

  if (!Number.isFinite(value)) {
    throw new Error(`Invalid wind direction value: ${String(value)}`);
  }

  // Wrap negative or >=360 angles into [0, 360) and round before clamping 360 -> 0
  const wrapped = ((value % 360) + 360) % 360;
  const rounded = roundTo(wrapped, 1);
  return rounded >= 360 ? 0 : rounded;
}

export function normalizePercentage(
  value: number | null | undefined,
  unit: PercentageUnit = "percent",
): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid percentage value: ${String(value)}`);
  }

  switch (unit) {
    case "percent":
      return roundTo(value);
    case "fraction":
      return roundTo(value * 100);
  }
}
