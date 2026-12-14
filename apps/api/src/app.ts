import { createHash, timingSafeEqual } from "node:crypto";
import {
  buildDemandPeakReport,
  buildDeviceAutomationPreview,
  buildEnergyProperty,
  buildEnergyAdvice,
  buildLoadPlan,
  findGridConnection,
  resolveGridTariff,
  type DemandPeakReport,
  type EnergyDeviceProvider,
  type EnergyProperty,
  type EnergyProvider,
  type GridTariff,
  type HomeDeviceGateway,
  type PriceSchedule,
  type PriceSlot,
  type TelemetrySample,
} from "@home-energy/core";
import {
  isValidTelemetrySample,
  JsonlTelemetryStore,
  type TelemetryRepository,
} from "./telemetry-store.js";
import { TibberProvider } from "@home-energy/tibber";
import { DeviceBridge } from "./device-bridge.js";
import { homedir } from "node:os";
import { join } from "node:path";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";

const HOME_CACHE_MS = 60 * 60 * 1000;
// Tibber can revise preliminary Swedish prices after the first publication.
// Keep a modest refresh cadence so the dashboard converges with Tibber's own app
// without querying on every request.
const PRICE_CACHE_MS = 60 * 60 * 1000;
const PRICE_RETRY_CACHE_MS = 15 * 60 * 1000;

type TimedCache<T> = Readonly<{ expiresAt: number; value: T }>;

export type AppOptions = Readonly<{
  provider?: EnergyProvider | null;
  clock?: () => Date;
  apiKey?: string | null;
  defaultHomeId?: string | null;
  gridTariff?: GridTariff | null;
  deviceGateway?: HomeDeviceGateway | null;
  deviceBridge?: DeviceBridge | null;
  bridgeKey?: string | null;
  controlKey?: string | null;
  deviceProvider?: EnergyDeviceProvider | null;
  property?: EnergyProperty | null;
  telemetryStore?: TelemetryRepository | null;
}>;

function configured(value: string | null | undefined): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

function providerFromEnvironment(): EnergyProvider | null {
  const token = configured(process.env.TIBBER_TOKEN);
  if (token === null) return null;

  return new TibberProvider({
    token,
    endpoint: configured(process.env.TIBBER_API_URL) ?? undefined,
  });
}

function secretEqual(actual: string, expected: string): boolean {
  const actualDigest = createHash("sha256").update(actual).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

function accessGuard(apiKey: string | null) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (apiKey === null) {
      return reply.status(503).send({
        error: "api_key_not_configured",
      });
    }

    const supplied = request.headers["x-home-energy-key"];
    if (typeof supplied !== "string" || !secretEqual(supplied, apiKey)) {
      return reply.status(401).send({ error: "unauthenticated" });
    }
  };
}

function priceStartsAt(price: PriceSlot): number | null {
  if (price.startsAt === null) return null;
  const value = Date.parse(price.startsAt);
  return Number.isFinite(value) ? value : null;
}

function deriveCurrentPrice(
  schedule: PriceSchedule,
  now: Date,
): PriceSchedule {
  const entries = [...schedule.today, ...schedule.tomorrow]
    .map((price) => ({ price, startsAt: priceStartsAt(price) }))
    .filter(
      (entry): entry is Readonly<{ price: PriceSlot; startsAt: number }> =>
        entry.startsAt !== null,
    )
    .sort((left, right) => left.startsAt - right.startsAt);

  const nowMs = now.getTime();
  const current =
    entries.find((entry, index) => {
      const nextStart =
        entries[index + 1]?.startsAt ?? entry.startsAt + 15 * 60 * 1000;
      return entry.startsAt <= nowMs && nowMs < nextStart;
    })?.price ?? schedule.current;

  return { ...schedule, current };
}

function cacheLifetime(schedule: PriceSchedule): number {
  return schedule.tomorrow.length > 0 ? PRICE_CACHE_MS : PRICE_RETRY_CACHE_MS;
}

// A schedule's "today" stops being valid when its next calendar day begins.
// Limit the cache to that boundary even when Tibber has supplied tomorrow's prices.
function priceCacheExpiresAt(schedule: PriceSchedule, now: Date): number {
  const tomorrowStarts = schedule.tomorrow
    .map(priceStartsAt)
    .filter((start): start is number => start !== null);
  const todayStarts = schedule.today
    .map(priceStartsAt)
    .filter((start): start is number => start !== null);
  const rollover =
    tomorrowStarts.length > 0
      ? Math.min(...tomorrowStarts)
      : todayStarts.length > 0
        ? Math.max(...todayStarts) + 15 * 60 * 1000
        : Number.POSITIVE_INFINITY;

  return Math.min(now.getTime() + cacheLifetime(schedule), rollover);
}

function sumComplete(values: readonly (number | null)[]): number | null {
  if (values.some((value) => value === null)) return null;
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function commonCurrency(values: readonly (string | null)[]): string | null {
  const known = values.filter((value): value is string => value !== null);
  if (known.length !== values.length || known.length === 0) return null;
  return known.every((value) => value === known[0]) ? known[0] ?? null : null;
}

export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  const provider =
    options.provider === undefined ? providerFromEnvironment() : options.provider;
  const clock = options.clock ?? (() => new Date());
  const apiKey =
    options.apiKey === undefined
      ? configured(process.env.HOME_ENERGY_API_KEY)
      : configured(options.apiKey);
  const defaultHomeId =
    options.defaultHomeId === undefined
      ? configured(process.env.HOME_ENERGY_HOME_ID) ??
        configured(process.env.TIBBER_HOME_ID)
      : configured(options.defaultHomeId);
  const gridTariff =
    options.gridTariff === undefined
      ? resolveGridTariff(configured(process.env.HOME_ENERGY_GRID_TARIFF))
      : options.gridTariff;
  const bridgeKey = configured(options.bridgeKey === undefined
    ? process.env.HOME_ENERGY_DEVICE_BRIDGE_KEY : options.bridgeKey);
  const controlKey = configured(options.controlKey === undefined
    ? process.env.HOME_ENERGY_CONTROL_KEY : options.controlKey);
  const deviceBridge = options.deviceBridge === undefined
    ? bridgeKey ? new DeviceBridge(
        configured(process.env.HOME_ENERGY_DEVICE_STATE_FILE) ??
        join(homedir(), ".local", "share", "home-energy", "device-bridge.json"),
        clock,
      ) : null
    : options.deviceBridge;
  const deviceGateway = options.deviceGateway ?? deviceBridge ?? null;
  const deviceProvider = options.deviceProvider ??
    (deviceBridge === null ? null : {
      id: deviceBridge.id,
      devices: (propertyId: string) => deviceBridge.energyDevices(propertyId),
    });
  const explicitProperty = options.property ?? null;
  const telemetryStore = options.telemetryStore === undefined
    ? new JsonlTelemetryStore(
        configured(process.env.HOME_ENERGY_TELEMETRY_FILE) ??
        join(homedir(), ".local", "share", "home-energy", "telemetry.jsonl"),
      )
    : options.telemetryStore;
  const propertyId =
    configured(process.env.HOME_ENERGY_PROPERTY_ID) ?? "home";
  const propertyName =
    configured(process.env.HOME_ENERGY_PROPERTY_NAME) ?? "Home";
  const requireAccess = accessGuard(apiKey);
  const requireBridge = async (request: FastifyRequest, reply: FastifyReply) => {
    const candidate = request.headers["x-home-energy-bridge-key"];
    if (bridgeKey === null || typeof candidate !== "string" ||
        !secretEqual(candidate, bridgeKey)) {
      return reply.status(401).send({ error: "bridge_unauthorized" });
    }
  };
  const controlAuthorized = (request: FastifyRequest) => {
    const candidate = request.headers["x-home-energy-control-key"];
    return controlKey !== null && typeof candidate === "string" &&
      secretEqual(candidate, controlKey);
  };

  let homesCache: TimedCache<Awaited<ReturnType<EnergyProvider["homes"]>>> | null =
    null;
  const priceCache = new Map<string, TimedCache<PriceSchedule>>();

  async function homes() {
    if (provider === null) throw new Error("No energy provider is configured");
    const nowMs = clock().getTime();
    if (homesCache !== null && homesCache.expiresAt > nowMs) {
      return homesCache.value;
    }
    const value = await provider.homes();
    homesCache = { expiresAt: nowMs + HOME_CACHE_MS, value };
    return value;
  }

  async function resolveHomeId(requested?: string): Promise<string> {
    const explicit = configured(requested);
    if (explicit !== null) return explicit;
    if (defaultHomeId !== null) return defaultHomeId;

    const first = (await homes())[0];
    if (first === undefined) throw new Error("No homes are visible to provider");
    return first.id;
  }

  async function energyProperty(): Promise<EnergyProperty> {
    if (explicitProperty !== null) return explicitProperty;
    if (provider === null) throw new Error("No energy provider is configured");

    const providerHomes = await homes();
    return buildEnergyProperty({
      id: propertyId,
      name:
        propertyName === "Home" && providerHomes.length === 1
          ? providerHomes[0]?.name?.trim() || propertyName
          : propertyName,
      providerId: provider.id,
      homes: providerHomes,
      gridTariffId: gridTariff?.id ?? null,
    });
  }

  async function prices(homeId: string): Promise<PriceSchedule> {
    if (provider === null) throw new Error("No energy provider is configured");

    const now = clock();
    const cached = priceCache.get(homeId);
    if (cached !== undefined && cached.expiresAt > now.getTime()) {
      return deriveCurrentPrice(cached.value, now);
    }

    const value = await provider.prices(homeId);
    priceCache.set(homeId, {
      expiresAt: priceCacheExpiresAt(value, now),
      value,
    });
    return deriveCurrentPrice(value, now);
  }

  function unavailable(reply: FastifyReply, error: unknown) {
    return reply.status(502).send({
      error: "energy_provider_unavailable",
      message: error instanceof Error ? error.message : "Unknown provider error",
    });
  }

  async function peakReportForPlanning(
    homeId: string,
  ): Promise<DemandPeakReport | null> {
    if (gridTariff === null) return null;

    const now = clock();
    const emptyReport = buildDemandPeakReport([], gridTariff, now);
    if (emptyReport.status === "inactive") return emptyReport;

    if (provider === null || provider.hourlyConsumption === undefined) {
      return null;
    }

    try {
      const report = await provider.hourlyConsumption(homeId, 31 * 24);
      return buildDemandPeakReport(report.samples, gridTariff, now);
    } catch {
      return null;
    }
  }

  app.get("/api/energy/status", async () => ({
    configured: provider !== null,
    protected: apiKey !== null,
    provider: provider?.id ?? null,
    gridTariff: gridTariff?.id ?? null,
    deviceGateway: deviceGateway?.id ?? null,
  }));

  app.get(
    "/api/energy/property",
    { preHandler: requireAccess },
    async (_request, reply) => {
      try {
        return await energyProperty();
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get<{ Querystring: { days?: string } }>(
    "/api/energy/property/consumption",
    { preHandler: requireAccess },
    async (request, reply) => {
      const days =
        request.query.days === undefined ? 7 : Number(request.query.days);
      if (!Number.isInteger(days) || days < 1 || days > 31) {
        return reply.status(400).send({
          error: "invalid_days",
          message: "days must be an integer from 1 to 31",
        });
      }

      try {
        if (provider === null) throw new Error("No energy provider is configured");
        const property = await energyProperty();
        const connections = await Promise.all(
          property.gridConnections.map(async (connection) => {
            const report = await provider.consumption(
              connection.providerHomeId,
              days,
            );
            return {
              gridConnectionId: connection.id,
              name: connection.name,
              providerHomeId: connection.providerHomeId,
              totalConsumption: report.totalConsumption,
              totalCost: report.totalCost,
              currency: report.currency,
            };
          }),
        );

        return {
          propertyId: property.id,
          days,
          gridConnectionCount: connections.length,
          totalConsumption: sumComplete(
            connections.map((connection) => connection.totalConsumption),
          ),
          totalCost: sumComplete(
            connections.map((connection) => connection.totalCost),
          ),
          currency: commonCurrency(
            connections.map((connection) => connection.currency),
          ),
          connections,
        };
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get(
    "/api/energy/property/grid-peaks",
    { preHandler: requireAccess },
    async (_request, reply) => {
      if (gridTariff === null) {
        return reply.status(503).send({
          error: "grid_tariff_not_configured",
        });
      }

      try {
        if (provider === null) throw new Error("No energy provider is configured");

        const property = await energyProperty();
        const now = clock();
        const emptyReport = buildDemandPeakReport([], gridTariff, now);

        if (
          emptyReport.status !== "inactive" &&
          provider.hourlyConsumption === undefined
        ) {
          return reply.status(501).send({
            error: "hourly_consumption_unsupported",
          });
        }

        const connections = await Promise.all(
          property.gridConnections.map(async (connection) => {
            const report =
              emptyReport.status === "inactive"
                ? emptyReport
                : buildDemandPeakReport(
                    (
                      await provider.hourlyConsumption!(
                        connection.providerHomeId,
                        31 * 24,
                      )
                    ).samples,
                    gridTariff,
                    now,
                  );

            return {
              gridConnectionId: connection.id,
              billingScopeId: connection.billingScopeId,
              name: connection.name,
              providerHomeId: connection.providerHomeId,
              ...report,
            };
          }),
        );

        const complete = connections.every(
          (connection) =>
            connection.status === "inactive" ||
            (connection.status === "estimated" &&
              connection.estimatedDemandCharge !== null),
        );

        return {
          propertyId: property.id,
          billingMode: "per_connection",
          currency: commonCurrency(
            connections.map((connection) => connection.currency),
          ),
          estimatedDemandChargeTotal: complete
            ? connections.reduce(
                (sum, connection) =>
                  sum + (connection.estimatedDemandCharge ?? 0),
                0,
              )
            : null,
          connections,
        };
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get(
    "/api/energy/homes",
    { preHandler: requireAccess },
    async (_request, reply) => {
      try {
        return { homes: await homes() };
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get<{ Querystring: { homeId?: string } }>(
    "/api/energy/prices",
    { preHandler: requireAccess },
    async (request, reply) => {
      try {
        const homeId = await resolveHomeId(request.query.homeId);
        return await prices(homeId);
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get<{ Querystring: { homeId?: string } }>(
    "/api/energy/grid-schedule",
    { preHandler: requireAccess },
    async (request, reply) => {
      if (gridTariff === null) {
        return reply.status(503).send({
          error: "grid_tariff_not_configured",
        });
      }

      try {
        const homeId = await resolveHomeId(request.query.homeId);
        const schedule = await prices(homeId);
        const quoteSlots = (slots: readonly PriceSlot[]) =>
          slots.flatMap((slot) => {
            if (slot.startsAt === null) return [];
            const startsAt = new Date(slot.startsAt);
            if (!Number.isFinite(startsAt.getTime())) return [];
            const quote = gridTariff.quote(startsAt);
            return [
              {
                startsAt: slot.startsAt,
                currency: quote.currency,
                transferPerKwh: quote.transferPerKwh,
                energyTaxPerKwh: quote.energyTaxPerKwh ?? 0,
                variableGridPerKwh: quote.transferPerKwh + (quote.energyTaxPerKwh ?? 0),
                loadPeriod: quote.loadPeriod,
                season: quote.season,
                demandRatePerKwMonth: quote.demandRatePerKwMonth,
              },
            ];
          });

        return {
          provider: provider?.id ?? null,
          homeId,
          tariffId: gridTariff.id,
          label: gridTariff.label,
          today: quoteSlots(schedule.today),
          tomorrow: quoteSlots(schedule.tomorrow),
        };
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get<{ Querystring: { homeId?: string } }>(
    "/api/energy/advice",
    { preHandler: requireAccess },
    async (request, reply) => {
      try {
        const homeId = await resolveHomeId(request.query.homeId);
        return buildEnergyAdvice(await prices(homeId), clock(), gridTariff);
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get<{
    Querystring: { homeId?: string; minutes?: string; powerKw?: string };
  }>(
    "/api/energy/load-plan",
    { preHandler: requireAccess },
    async (request, reply) => {
      const minutes = Number(request.query.minutes);
      if (!Number.isInteger(minutes) || minutes < 15 || minutes > 24 * 60) {
        return reply.status(400).send({
          error: "invalid_minutes",
          message: "minutes must be an integer from 15 to 1440",
        });
      }

      const powerKw = Number(request.query.powerKw);
      if (!Number.isFinite(powerKw) || powerKw <= 0 || powerKw > 100) {
        return reply.status(400).send({
          error: "invalid_power_kw",
          message: "powerKw must be greater than 0 and no more than 100",
        });
      }

      try {
        const homeId = await resolveHomeId(request.query.homeId);
        const peakReport = await peakReportForPlanning(homeId);
        return buildLoadPlan(
          await prices(homeId),
          { durationMinutes: minutes, powerKw },
          clock(),
          gridTariff,
          peakReport,
        );
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get<{ Querystring: { homeId?: string } }>(
    "/api/energy/grid-peaks",
    { preHandler: requireAccess },
    async (request, reply) => {
      if (gridTariff === null) {
        return reply.status(503).send({
          error: "grid_tariff_not_configured",
        });
      }

      if (provider === null || provider.hourlyConsumption === undefined) {
        return reply.status(501).send({
          error: "hourly_consumption_unsupported",
        });
      }

      try {
        const homeId = await resolveHomeId(request.query.homeId);
        const now = clock();
        const emptyReport = buildDemandPeakReport([], gridTariff, now);
        if (emptyReport.status === "inactive") {
          return {
            provider: provider.id,
            homeId,
            ...emptyReport,
          };
        }

        const report = await provider.hourlyConsumption(homeId, 31 * 24);
        return {
          provider: provider.id,
          homeId,
          ...buildDemandPeakReport(report.samples, gridTariff, now),
        };
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  // Google Home's Android/iOS companion uses its own scoped bridge credential.
  // Neither the dashboard nor the electricity provider receives that secret.
  app.post<{ Body: { scopeId?: string; devices?: unknown[] } }>(
    "/api/bridge/devices/sync", { preHandler: requireBridge },
    async (request, reply) => {
      if (!deviceBridge) return reply.status(503).send({ error: "bridge_disabled" });
      try {
        return deviceBridge.sync(request.body?.scopeId ?? "", request.body?.devices ?? []);
      } catch (error) {
        return reply.status(400).send({ error: error instanceof Error ? error.message : "invalid_snapshot" });
      }
    },
  );

  app.get<{ Querystring: { scopeId?: string } }>(
    "/api/bridge/commands/claim", { preHandler: requireBridge },
    async (request, reply) => {
      if (!deviceBridge) return reply.status(503).send({ error: "bridge_disabled" });
      try { return { command: deviceBridge.claim(request.query.scopeId ?? "") }; }
      catch { return reply.status(400).send({ error: "invalid_scope" }); }
    },
  );

  app.post<{ Params: { commandId: string }; Body: {
    scopeId?: string; succeeded?: boolean; message?: string;
  } }>(
    "/api/bridge/commands/:commandId/ack", { preHandler: requireBridge },
    async (request, reply) => {
      if (!deviceBridge) return reply.status(503).send({ error: "bridge_disabled" });
      if (typeof request.body?.succeeded !== "boolean")
        return reply.status(400).send({ error: "invalid_ack" });
      try {
        return deviceBridge.ack(request.body.scopeId ?? "",
          request.params.commandId, request.body.succeeded, request.body.message);
      } catch {
        return reply.status(409).send({ error: "command_not_claimed" });
      }
    },
  );

  app.get("/api/home/commands", { preHandler: requireAccess }, async () => ({
    commands: deviceBridge?.commands() ?? [], controlEnabled: controlKey !== null,
  }));

  app.patch<{ Params: { deviceId: string }; Body: {
    gridConnectionId?: string | null; nominalPowerKw?: number | null;
    confirmed?: boolean;
  } }>("/api/home/devices/:deviceId/config", { preHandler: requireAccess },
    async (request, reply) => {
      if (!deviceBridge || !controlAuthorized(request) || request.body?.confirmed !== true)
        return reply.status(403).send({ error: "control_approval_required" });
      const property = await energyProperty();
      const connection = request.body.gridConnectionId ?? null;
      if (connection !== null && !property.gridConnections.some(c => c.id === connection))
        return reply.status(400).send({ error: "unknown_grid_connection" });
      try {
        const device = deviceBridge.configure(request.params.deviceId, connection,
          request.body.nominalPowerKw ?? null);
        return { device };
      } catch (error) {
        return reply.status(400).send({ error: error instanceof Error ? error.message : "invalid_device_config" });
      }
    },
  );

  app.get(
    "/api/home/devices",
    { preHandler: requireAccess },
    async (_request, reply) => {
      if (deviceGateway === null) {
        return reply.status(501).send({
          error: "device_gateway_not_configured",
        });
      }

      try {
        return {
          gateway: deviceGateway.id,
          devices: await deviceGateway.devices(),
        };
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get<{ Params: { deviceId: string } }>(
    "/api/home/devices/:deviceId/state",
    { preHandler: requireAccess },
    async (request, reply) => {
      if (deviceGateway === null) {
        return reply.status(501).send({
          error: "device_gateway_not_configured",
        });
      }

      try {
        const state = await deviceGateway.state(request.params.deviceId);
        if (state === null) {
          return reply.status(404).send({ error: "device_not_found" });
        }
        return state;
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.post<{
    Params: { deviceId: string };
    Body: {
      trait?: string;
      command?: string;
      params?: Record<string, boolean | number | string | null>;
      confirmed?: boolean;
    };
  }>(
    "/api/home/devices/:deviceId/commands",
    { preHandler: requireAccess },
    async (request, reply) => {
      if (deviceGateway === null) {
        return reply.status(501).send({
          error: "device_gateway_not_configured",
        });
      }

      if (!controlAuthorized(request) || request.body?.confirmed !== true) {
        return reply.status(403).send({ error: "control_approval_required" });
      }
      const trait = configured(request.body?.trait);
      const command = configured(request.body?.command);
      if (trait !== "on-off" || (command !== "on" && command !== "off") ||
          request.body?.params !== undefined) {
        return reply.status(400).send({
          error: "unsupported_device_command",
          message: "Only confirmed on/off commands are supported.",
        });
      }

      try {
        return await deviceGateway.execute({
          deviceId: request.params.deviceId,
          trait,
          command,
          params: request.body.params,
        });
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.get(
    "/api/energy/devices",
    { preHandler: requireAccess },
    async (_request, reply) => {
      if (deviceProvider === null) {
        return reply.status(501).send({
          error: "device_provider_not_configured",
        });
      }

      try {
        const property = await energyProperty();
        return {
          provider: deviceProvider.id,
          propertyId: property.id,
          devices: await deviceProvider.devices(property.id),
        };
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  async function planDevice(deviceId: string, minutes: number) {
    if (deviceProvider === null) throw new Error("device_provider_not_configured");
    const property = await energyProperty();
    const devices = await deviceProvider.devices(property.id);
    const device = devices.find((item) => item.id === deviceId);
    if (device === undefined) throw new Error("device_not_found");

    if (device.gridConnectionId === null) {
      throw new Error("device_grid_connection_not_configured");
    }

    const connection = findGridConnection(
      property,
      device.gridConnectionId,
    );
    if (connection === null) {
      throw new Error("device_grid_connection_not_found");
    }

    if (
      device.nominalPowerKw === null ||
      !Number.isFinite(device.nominalPowerKw) ||
      device.nominalPowerKw <= 0
    ) {
      throw new Error("device_power_not_configured");
    }

    const homeId = connection.providerHomeId;
    const peakReport = await peakReportForPlanning(homeId);
    const plan = buildLoadPlan(
      await prices(homeId),
      {
        durationMinutes: minutes,
        powerKw: device.nominalPowerKw,
      },
      clock(),
      gridTariff,
      peakReport,
    );

    return {
      provider: deviceProvider.id,
      propertyId: property.id,
      gridConnectionId: connection.id,
      homeId,
      plan,
      automation: buildDeviceAutomationPreview(plan, device),
    };
  }

  app.post<{
    Body: { deviceId?: string; minutes?: number };
  }>(
    "/api/energy/automation/preview",
    { preHandler: requireAccess },
    async (request, reply) => {
      if (deviceProvider === null) {
        return reply.status(501).send({
          error: "device_provider_not_configured",
        });
      }

      const deviceId = configured(request.body?.deviceId);
      if (deviceId === null) {
        return reply.status(400).send({
          error: "invalid_device_id",
        });
      }

      const minutes = request.body?.minutes ?? 120;
      if (!Number.isInteger(minutes) || minutes < 15 || minutes > 24 * 60) {
        return reply.status(400).send({
          error: "invalid_minutes",
          message: "minutes must be an integer from 15 to 1440",
        });
      }

      try {
        return await planDevice(deviceId, minutes);
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  app.post<{ Body: {
    deviceId?: string; minutes?: number; confirmed?: boolean;
  } }>(
    "/api/energy/automation/approve", { preHandler: requireAccess },
    async (request, reply) => {
      if (!deviceBridge || !controlAuthorized(request) || request.body?.confirmed !== true)
        return reply.status(403).send({ error: "control_approval_required" });
      const deviceId = configured(request.body.deviceId);
      const minutes = request.body.minutes ?? 120;
      if (!deviceId || !Number.isInteger(minutes) || minutes < 15 || minutes > 24 * 60)
        return reply.status(400).send({ error: "invalid_automation_parameters" });
      try {
        const planned = await planDevice(deviceId, minutes);
        if (!planned.automation.controlAvailable)
          return reply.status(409).send({ error: "device_not_controllable" });
        const schedule = deviceBridge.schedule(deviceId,
          planned.automation.startsAt, planned.automation.endsAt);
        return reply.status(202).send({ automation: planned.automation, schedule });
      } catch (error) {
        return reply.status(409).send({
          error: error instanceof Error ? error.message : "automation_failed",
        });
      }
    },
  );

  app.post<{ Body: { automationId?: string; confirmed?: boolean } }>(
    "/api/energy/automation/cancel", { preHandler: requireAccess },
    async (request, reply) => {
      if (!deviceBridge || !controlAuthorized(request) || request.body?.confirmed !== true)
        return reply.status(403).send({ error: "control_approval_required" });
      try { return deviceBridge.cancel(request.body.automationId ?? ""); }
      catch { return reply.status(409).send({ error: "automation_not_cancellable" }); }
    },
  );

  app.post<{ Body: TelemetrySample }>(
    "/api/energy/telemetry",
    { preHandler: requireAccess },
    async (request, reply) => {
      if (telemetryStore === null) {
        return reply.status(503).send({ error: "telemetry_store_not_configured" });
      }
      if (!isValidTelemetrySample(request.body)) {
        return reply.status(400).send({ error: "invalid_telemetry_sample" });
      }
      try {
        await telemetryStore.append(request.body);
        return reply.status(202).send({ accepted: true });
      } catch (error) {
        if (error instanceof Error && error.message === "invalid_telemetry_sample") {
          return reply.status(400).send({ error: "invalid_telemetry_sample" });
        }
        return reply.status(500).send({ error: "telemetry_write_failed" });
      }
    },
  );

  app.get<{
    Querystring: { homeId?: string; source?: string; limit?: string };
  }>(
    "/api/energy/telemetry",
    { preHandler: requireAccess },
    async (request, reply) => {
      if (telemetryStore === null) {
        return reply.status(503).send({ error: "telemetry_store_not_configured" });
      }
      const limit = request.query.limit === undefined ? 100 : Number(request.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        return reply.status(400).send({ error: "invalid_limit" });
      }
      try {
        const samples = await telemetryStore.list({
          homeId: configured(request.query.homeId) ?? undefined,
          source: configured(request.query.source) ?? undefined,
          limit,
        });
        return { count: samples.length, samples };
      } catch {
        return reply.status(500).send({ error: "telemetry_read_failed" });
      }
    },
  );

  app.get<{ Querystring: { days?: string; homeId?: string } }>(
    "/api/energy/consumption",
    { preHandler: requireAccess },
    async (request, reply) => {
      const days =
        request.query.days === undefined ? 7 : Number(request.query.days);
      if (!Number.isInteger(days) || days < 1 || days > 31) {
        return reply.status(400).send({
          error: "invalid_days",
          message: "days must be an integer from 1 to 31",
        });
      }

      try {
        if (provider === null) throw new Error("No energy provider is configured");
        const homeId = await resolveHomeId(request.query.homeId);
        return await provider.consumption(homeId, days);
      } catch (error) {
        return unavailable(reply, error);
      }
    },
  );

  return app;
}
