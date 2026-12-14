import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlTelemetryStore } from "../src/telemetry-store.js";

let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("JsonlTelemetryStore", () => {
  it("persists smart-plug measurements and filters by home and source", async () => {
    directory = await mkdtemp(join(tmpdir(), "home-energy-telemetry-"));
    const path = join(directory, "nested", "telemetry.jsonl");
    const store = new JsonlTelemetryStore(path);
    const first = {
      homeId: "home-1",
      source: "diinno-ss001",
      deviceId: "plug-1",
      deviceName: "DiPlug1",
      recordedAt: "2026-12-14T12:00:00.000Z",
      powerW: 42.5,
      energyKwh: 4.2,
      voltageV: 230.6,
      currentA: 0.184,
    };
    const second = { ...first, homeId: "home-2", deviceId: "plug-2" };

    await store.append(first);
    await store.append(second);

    expect(await store.list({ homeId: "home-1", source: "diinno-ss001" }))
      .toEqual([first]);
    expect(await store.list({ limit: 1 })).toEqual([second]);
    expect((await readFile(path, "utf8")).trim().split("\n")).toHaveLength(2);
  });

  it("rejects malformed or physically impossible negative readings", async () => {
    directory = await mkdtemp(join(tmpdir(), "home-energy-telemetry-"));
    const store = new JsonlTelemetryStore(join(directory, "telemetry.jsonl"));
    await expect(store.append({
      homeId: "home-1",
      source: "diinno-ss001",
      recordedAt: "2026-12-14T12:00:00.000Z",
      powerW: -5,
      energyKwh: 0,
    })).rejects.toThrow("invalid_telemetry_sample");
  });

  it("returns an empty history when no store exists yet", async () => {
    directory = await mkdtemp(join(tmpdir(), "home-energy-telemetry-"));
    const store = new JsonlTelemetryStore(join(directory, "not-created.jsonl"));
    expect(await store.list()).toEqual([]);
  });
});
