import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { TelemetrySample } from "@home-energy/core";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_SAMPLES = 10_000;

export type TelemetryQuery = Readonly<{
  homeId?: string;
  source?: string;
  limit?: number;
}>;

export interface TelemetryRepository {
  append(sample: TelemetrySample): Promise<void>;
  list(query?: TelemetryQuery): Promise<readonly TelemetrySample[]>;
}

export function isValidTelemetrySample(value: unknown): value is TelemetrySample {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const sample = value as Record<string, unknown>;
  if (typeof sample.homeId !== "string" || sample.homeId.length < 1 || sample.homeId.length > 120) return false;
  if (typeof sample.source !== "string" || sample.source.length < 1 || sample.source.length > 120) return false;
  if (typeof sample.recordedAt !== "string" || !Number.isFinite(Date.parse(sample.recordedAt))) return false;
  for (const key of ["powerW", "energyKwh", "voltageV", "currentA"] as const) {
    const reading = sample[key];
    if (reading !== undefined && reading !== null &&
        (typeof reading !== "number" || !Number.isFinite(reading) || reading < 0)) return false;
  }
  if (sample.powerW === undefined || sample.energyKwh === undefined) return false;
  if (sample.deviceId !== undefined &&
      (typeof sample.deviceId !== "string" || sample.deviceId.length < 1 || sample.deviceId.length > 120)) return false;
  if (sample.deviceName !== undefined &&
      (typeof sample.deviceName !== "string" || sample.deviceName.length > 120)) return false;
  return true;
}

export class JsonlTelemetryStore implements TelemetryRepository {
  constructor(private readonly path: string) {}

  async append(sample: TelemetrySample): Promise<void> {
    if (!isValidTelemetrySample(sample)) throw new Error("invalid_telemetry_sample");
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await appendFile(this.path, JSON.stringify(sample) + "\n", { encoding: "utf8", mode: 0o600 });
  }

  async list(query: TelemetryQuery = {}): Promise<readonly TelemetrySample[]> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new Error("telemetry_store_too_large");
    }
    const rows = content.split("\n").filter(Boolean).slice(-MAX_SAMPLES);
    const samples = rows.flatMap((row) => {
      try {
        const value: unknown = JSON.parse(row);
        return isValidTelemetrySample(value) ? [value] : [];
      } catch {
        return [];
      }
    });
    const filtered = samples.filter((sample) =>
      (query.homeId === undefined || sample.homeId === query.homeId) &&
      (query.source === undefined || sample.source === query.source),
    );
    const limit = Math.min(1000, Math.max(1, Math.trunc(query.limit ?? 100)));
    return filtered.slice(-limit);
  }
}
