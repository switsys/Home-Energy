# Telemetry ingestion

Home-Energy accepts provider-neutral electrical measurements through its authenticated API. Device-specific adapters can submit readings without coupling the core data model to a vendor SDK or cloud service.

## Endpoints

Both endpoints require the existing `x-home-energy-key` header.

### Submit a measurement

`POST /api/energy/telemetry`

Example:

```json
{
  "homeId": "tibber-home-id",
  "source": "diinno-ss001",
  "deviceId": "plug-1",
  "deviceName": "Living room lamp",
  "recordedAt": "2026-12-14T12:00:00.000Z",
  "powerW": 42.5,
  "energyKwh": 4.2,
  "voltageV": 230.6,
  "currentA": 0.184
}
```

Required fields: `homeId`, `source`, `recordedAt`, `powerW`, and `energyKwh`. Electrical values may be `null` when unavailable. Optional identity fields are `deviceId` and `deviceName`; optional electrical fields are `voltageV` and `currentA`.

The endpoint returns HTTP 202 when the measurement has been accepted, HTTP 400 for invalid measurements, and HTTP 401 when authentication fails.

### Read measurements

`GET /api/energy/telemetry?homeId=...&source=...&limit=100`

All query parameters are optional. The maximum limit is 1,000. Results are returned in append order, with the most recent matching measurements selected.

## Local persistence

By default, measurements are appended to:

`~/.local/share/home-energy/telemetry.jsonl`

Override this path with `HOME_ENERGY_TELEMETRY_FILE`. The directory is created with owner-only permissions; newly created files use owner read/write permissions.

## Device adapters

The canonical source identifier for the DIINNO SS001 adapter is `diinno-ss001`. The API is ready to receive its readings, but the SS001 transport is deliberately not assumed: local LAN protocol support and DIINNO/Tuya cloud access still need model-specific verification before an adapter is selected.

The ingestion API does not expose plug switching. Control remains a separate capability with its own authorization boundary.
