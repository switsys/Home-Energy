import { describe, expect, it } from "vitest";
import { summarizeTelemetry, type TelemetrySample } from "../src/index.js";

function sample(
  recordedAt: string,
  powerW: number | null,
  energyKwh: number | null,
  electrical: { voltageV?: number | null; currentA?: number | null } = {},
): TelemetrySample {
  return {
    homeId: "home-1",
    source: "clamp-main",
    recordedAt,
    powerW,
    energyKwh,
    ...electrical,
  };
}

describe("summarizeTelemetry", () => {
  it("summarizes valid telemetry in chronological order", () => {
    const summary = summarizeTelemetry([
      sample("2026-10-09T10:15:00Z", 1800, 0.45),
      sample("2026-10-09T10:00:00Z", 1200, 0.3),
      sample("2026-10-09T10:30:00Z", 2400, 0.6),
    ]);

    expect(summary).toEqual({
      count: 3,
      from: "2026-10-09T10:00:00Z",
      to: "2026-10-09T10:30:00Z",
      latestPowerW: 2400,
      latestVoltageV: null,
      latestCurrentA: null,
      meanPowerW: 1800,
      maxPowerW: 2400,
      energyKwh: 1.35,
    });
  });

  it("retains the latest voltage and current measurements", () => {
    const summary = summarizeTelemetry([
      sample("2026-10-09T10:15:00Z", 180, 0.45, {
        voltageV: 229.8,
        currentA: 0.78,
      }),
      sample("2026-10-09T10:30:00Z", 0, 0.45, {
        voltageV: 230.6,
        currentA: 0,
      }),
    ]);

    expect(summary).toMatchObject({
      latestPowerW: 0,
      latestVoltageV: 230.6,
      latestCurrentA: 0,
    });
  });

  it("ignores invalid timestamps and tolerates missing measurements", () => {
    const summary = summarizeTelemetry([
      sample("not-a-date", 9999, 10),
      sample("2026-10-09T10:00:00Z", null, null),
    ]);

    expect(summary).toEqual({
      count: 1,
      from: "2026-10-09T10:00:00Z",
      to: "2026-10-09T10:00:00Z",
      latestPowerW: null,
      latestVoltageV: null,
      latestCurrentA: null,
      meanPowerW: null,
      maxPowerW: null,
      energyKwh: 0,
    });
  });
});
