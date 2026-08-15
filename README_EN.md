# Lab Device Routing & Deployment Management System

> An equipment engineer submits a device declaration YAML. The system first validates it against a sample → then starts the edge protocol container → and routes data to the target HIS / LIS / EMR. If the target system is unreachable, roll back to the previous stable version in one click.

Turn the process of bringing a new device online into HIS/LIS from "ops engineers pulling packets at 3 a.m." into an engineered pipeline: "submit declaration → validate sample → go live → roll back on failure." This system targets laboratory equipment (LIS, clinical chemistry, hematology, microbiology, immunoassay analyzers, etc.) and the protocol boundaries of hospital-side HIS, EMR, and third-party LIS systems. It provides declaration-driven device protocol routing and deployment, with every action recorded, reversible, and auditable.

## Applicable Scenarios / Target Roles

| Role | When to use it | What you get |
|------|---------------|--------------|
| Equipment engineer | Adding a new analyzer or switching models to integrate with HIS/LIS; need "validate on a sample first, then go live" | Submit device declaration YAML → auto protocol recognition → sample push validates ACK → formal go-live + complete audit trail |
| Lab / LIS interface engineer | Lab results must be delivered to a new target system (e.g., new middleware / FHIR reporting) | Configure outbound adapter + sample validation → observable routing → local buffering and retry on outbound failure |
| IT / Ops | Protocol parsing fails or target system is unreachable; need to roll back to the stable version | One-click rollback to the previous stable snapshot → re-orchestrate → all audit events queryable |
| AI Agent (MCP client) | Ops / engineering Agent needs to help the equipment engineer complete fields or summarize audits | Use MCP tools to obtain protocol candidates, fill in fields, and summarize audits (drafts only, no direct writes) |

> **Table discipline**: This table only lists roles and operational moments. Protocol details such as HL7 v2 MLLP / ASTM E1394 / DICOM DIMSE / MQTT / Modbus TCP, REST paths, and status enums live in "Commands / API / Configuration".

## Key Capabilities

- **Declaration-driven onboarding**: For a new device, write one YAML (with `asset_id` / `model` / `protocol` / `endpoint` / `target_system` / `version` / `sample_payload`). The system handles parsing, freezing, building, running, routing, and rolling back.
- **Multi-protocol detection & routing**: Built-in detectors and parsers for HL7 v2 MLLP, ASTM E1394, DICOM DIMSE, MQTT, and Modbus TCP. Decisions are merged by priority + confidence.
- **Sample before production**: Run desensitized sample data through `detect → build → run → route → audit`. After the engineer confirms the ACK, go to production.
- **Rollback version chain**: Every freeze produces a version record with `parent_hash`. Rollback walks the chain back to the previous stable snapshot. When the target system's outbound side fails, the payload is locally buffered and retried.
- **Unified ledger across entry points**: CLI, REST API, and Dashboard share the same `deployment_audit` and `device_state`. The MCP endpoint exposes read-only tools (no direct writes to business state).
- **Four-eyes principle & confirmation queue**: High-risk actions such as rollback or target-system changes are first placed into `pending_audit`. They only become formal audit entries after an approver (≠ requester) explicitly confirms.

## Quick Start

```bash
# 1. Install dependencies
cd lab-route-deploy
npm install

# 2. Copy configuration
cp .env.example .env

# 3. Run unit tests
npm test

# 4. Run the golden end-to-end (detect → build → run → route → audit)
npm run demo:golden

# 5. Smoke test CLI (environment self-check)
npx tsx src/cli/index.ts device doctor

# 6. Smoke test REST API (start + list)
#    Terminal A:  npm run dev   (starts Hono API + Dashboard)
#    Terminal B:  curl http://127.0.0.1:8787/api/devices
```

> Subsequent tasks will progressively fill in specific behaviors for CLI subcommands, REST endpoints, Dashboard, MCP, etc. This README's section structure aligns with established release conventions; the final command/API table is finalized by the last task.

## Commands / API / Configuration

> Terminal entry has three modes (commander global options): `--json` (parseable by `jq`) / `--quiet` (event stream only) / `--db <path>` (ledger SQLite path, defaults to `./data/ledger/audit.sqlite`).

### CLI Command Table

> Top-level `lab-route-deploy` is wired through `src/cli/index.ts`; `device` subcommand group + `device confirm-queue` subgroup.

| Command | Subcommand | Purpose | Main options | Permission |
|---------|-----------|---------|--------------|------------|
| `device deploy <asset_id>` | — | Reads `data/devices/<asset_id>.yaml` → validate → assertAssetIdInMasterView → orchestrate (detect → build → run → route → audit) | `--devices-dir`, `--master-view`, `--sample-base64`, `--stub-script`, `--skip-route` | Equipment engineer |
| `device rollback <asset_id>` | — | Writes `pending_audit` (`op_type=rollback`); **does not** roll back directly; awaits approver confirmation, then triggers orchestration by `previous_snapshot_hash` | `--reason`, `--requested-by` | IT ops (requester) |
| `device list [asset_id]` | — | LEFT JOIN `asset_master_view` + `device_state` + latest deploy; output format follows global `--json`/`--quiet` | (inherits global) | Equipment engineer |
| `device logs <asset_id>` | — | Parses `deployment_audit.extra_json.events`; replays `BuildLogger` output + `DeviceEvent` stream | — | Equipment engineer |
| `device doctor` | — | Concurrently probes 5 endpoints (docker / hl7v2-mllp / fhir-r5 / modbus-tcp / mqtt); outputs each endpoint's ok + latencyMs + error | — | IT ops |
| `device confirm-queue confirm <id>` | `confirm` | Approves a `pending_audit` entry; writes `deployment_audit` + returns `previous_snapshot_hash` | `--approver <name>` (must ≠ requester) | approver |
| `device confirm-queue cancel <id>` | `cancel` | Cancels a `pending_audit` entry (does not write `deployment_audit`) | `--reason` | approver |
| `device confirm-queue pending [asset_id]` | `pending` | Lists pending entries (optional filter by `asset_id`) | — | approver |

Total: **5 `device` main commands + 3 `confirm-queue` subcommands**; plus global `--json` / `--quiet` / `--db` and `--version` / `--help`.

### REST API Table

> Endpoint root: `/api/*` (Hono app); base address defaults to `http://127.0.0.1:${API_PORT}` (default `8781`). Auth: single token (`X-Token` header, env `API_TOKEN`) or multiple tokens (env `API_TOKENS=role:token,role:token`, `role ∈ {equipment-engineer, it-ops, lab-tech}`).

| Method | Path | Purpose | Permission |
|--------|------|---------|------------|
| GET | `/api/health` | Health check (no auth) | — |
| GET | `/api/version` | Service info (name / version / git_sha / build_time) | — |
| GET | `/api/devices` | Device list (includes model / protocol / status / last_heartbeat / last_data) | `device.list` |
| GET | `/api/devices/:asset_id` | Single ledger detail (state + latest 20 events) | `device.read` |
| POST | `/api/devices/:asset_id/deploy` | Trigger orchestration (equivalent to CLI `device deploy`) | `device.deploy` |
| POST | `/api/devices/:asset_id/rollback` | Enters `pending_audit` (202 Accepted + `pending_audit_id`) | `device.rollback` |
| GET | `/api/audit` | Audit query; supports `asset_id` / `snapshot_hash` / `action` / `status` / `since` / `until` / `limit` | `audit.read` |
| GET | `/api/audit/:asset_id` | Per-device audit (limit default 50) | `audit.read` |
| GET | `/api/confirm` | Pending entry list (optional `asset_id` filter) | `confirm.read` |
| GET | `/api/confirm/:id` | Single pending entry details | `confirm.read` |
| POST | `/api/confirm/:id` | confirm (body: `{approver}`, four-eyes check) | `confirm.write` |
| DELETE | `/api/confirm/:id` | cancel (body: `{reason?}`) | `confirm.write` |
| GET | `/api/mcp/tools` | MCP tool list (with `input_schema` summary) | `device.read` |
| POST | `/api/mcp/call/:toolName` | Call an MCP tool (body validated against JSON Schema) | `device.deploy` |

Total: **12 `/api/*` endpoints + 2 `/mcp/*` endpoints**; at startup `enforcePermissionScanAtBoot` verifies that all mutation routes have declared permission tags. Missing tags cause startup failure.

### Environment Variable Table (`.env.example` fields)

> Loader: `src/config/env.ts` (dotenv + zod validation); unset fields fall back to schema defaults.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HL7_MLLP_HOST` | `127.0.0.1` | Device-side HL7 v2 MLLP entry host |
| `HL7_MLLP_PORT` | `6661` | Device-side HL7 v2 MLLP entry port (valid 1-65535) |
| `FHIR_BASE_URL` | `http://127.0.0.1:8080/fhir` | FHIR R5 outbound base URL |
| `MODBUS_GATEWAY_HOST` | `127.0.0.1` | Modbus TCP gateway host |
| `MODBUS_GATEWAY_PORT` | `502` | Modbus TCP gateway port |
| `MQTT_BROKER_URL` | `mqtt://127.0.0.1:1883` | MQTT broker URL |
| `MODEL_BASE_URL` | (empty = model disabled) | OpenAI-compatible model base URL; empty triggers `ModelUnavailableError(not_configured)` |
| `MODEL_API_KEY` | (empty) | Same as above, API Key |
| `MODEL` | `gpt-4o-mini` | Same as above, model name |
| `MODEL_TIMEOUT_MS` | `15000` | Model call timeout (milliseconds) |
| `REDIS_URL` | (empty = in-memory queue) | Persistent buffer queue; empty falls back to in-memory BufferQueue |
| `DEVICE_MASTER_VIEW_PATH` | `./data/devices/asset-master.yaml` | Read-only asset master view |
| `DASHBOARD_PORT` | `8780` | Dashboard HTTP port |
| `API_PORT` | `8781` | Hono API port |
| `API_TOKEN` | (empty = auth off) | Single-token auth |
| `API_TOKENS` | (empty) | Multi-token auth, `role:token` comma-separated |
| `HEARTBEAT_INTERVAL_MS` | `10000` | Heartbeat reporting interval |
| `DEGRADED_THRESHOLD_MS` | `30000` | Missing-heartbeat threshold (→ degraded) |
| `OFFLINE_THRESHOLD_MS` | `120000` | Missing-heartbeat threshold (→ offline) |
| `BUFFER_QUEUE_MAX_ATTEMPTS` | `5` | Outbound retry limit (then DLQ) |
| `BUFFER_QUEUE_BASE_DELAY_MS` | `1000` | Outbound retry base backoff (milliseconds) |
| `BUFFER_QUEUE_MAX_DELAY_MS` | `300000` | Outbound retry max backoff (milliseconds) |
| `EDGE_RUNTIME_MODE` | `bare` | Edge runtime mode (`docker` / `bare`) |

Total: **23 environment variables**, in 6 groups: device endpoints 4 + model 4 + queue / view / port 4 + auth 2 + heartbeat 3 + retry 3 + runtime 1.

### MCP Tool Table

> Registry: `src/mcp/server.ts` → `createMcpServer()`; HTTP endpoints `/mcp/tools` (GET to list) / `/mcp/call/:toolName` (POST to call). Model unreachable / timeout / schema validation failure → `ModelUnavailableError` / `ModelSchemaInvalidError`; **does not** write to audit or advance business state.

| Tool | `input_schema` required fields | Purpose | Writes state? |
|------|-------------------------------|---------|---------------|
| `device.draft` | `asset_id` (EQ-YYYY-NNNN) / `description` / `protocol` (5 enums) / `endpoint.{host,port}` | Draft protocol-field completion → write `pending_audit` (`op_type=target_change`, `source=mcp`) → await human confirm | Yes (pending only) |
| `device.suggest_protocol` | `endpoint.{host,port}` | Based on protocol detector candidates + LLM commentary, output a plain-language interpretation per candidate | No (read-only) |
| `device.summarize_audit` | (`asset_id?` / `limit?`) | Deterministic aggregation of `deployment_audit` events (counts by_status / by_action + latest errors) | No (read-only) |

Total: **3 MCP tools**: `device.draft` writes `pending_audit` (must be human-confirmed before entering the pipeline); the other two are read-only.

### Outbound Adapter Configuration Examples

> Schema entry: `src/core/pipeline/outbound-config.ts` (zod discriminated union); the manifest's `target_adapter` field is required.

```yaml
# HL7 v2 MLLP → HIS/LIS
target_adapter: hl7v2-mllp
endpoint: { host: 192.168.10.20, port: 6661 }

# FHIR R5 → EMR (FHIR reporting)
target_adapter: fhir-r5
endpoint: { host: fhir.emr.local, port: 443, transport: https }
# Uses env FHIR_BASE_URL; does not build URL from endpoint

# Vendor LIS binary (placeholder realConnection=false in this round)
target_adapter: lis-binary
endpoint: { host: lis.local, port: 7001 }
# Push will throw not_implemented; real vendor binary is wired in T26+
```

## Typical Scenarios

> Phased filling: The two scenarios below are the main workflows for equipment engineering / IT ops. The lab-side LIS interface engineer workflow and detailed samples are finalized in T35.

### Scenario 1: Equipment engineer brings a new analyzer online (HL7 v2 MLLP → HIS)

1. Write the connection parameters from the vendor manual into `data/devices/EQ-2024-0001.yaml` (including `asset_id` / `model` / `protocol: hl7v2-mllp` / `endpoint` / `target_system: HIS` / `target_adapter: hl7v2-mllp` / `version` / `sample_payload` pointing to `data/samples/eq0001.hl7`).
2. At startup, `assertAssetIdInMasterView(asset_id)` verifies that `EQ-2024-0001` is registered in `data/devices/asset-master.yaml` (not in the view → startup fails).
3. Run `npx tsx src/cli/index.ts device deploy EQ-2024-0001 --devices-dir data/devices --master-view data/devices/asset-master.yaml`.
4. The platform automatically: detector identifies HL7 → freezes manifest into a snapshot hash → pushes the sample to the target MLLP endpoint (after receiving AA ACK) → writes a `deployment_audit` row with `action=deploy / status=ok / extra_json.events`.
5. IT staff see "+1 online" on the Dashboard; the audit page shows `snapshot_hash=abcd1234…` and the sample ACK event.

### Scenario 2: IT ops rolls back to the previous stable version in one click

1. After the target HIS upgrades and the protocol starts failing, the engineer runs `npx tsx src/cli/index.ts device rollback EQ-2024-0001 --reason "ACK field misalignment after target system upgrade" --requested-by ops.li`.
2. The platform **does not** roll back directly; instead it writes a row to `pending_audit` (`status=pending` / `op_type=rollback`), records `current_snapshot_hash`, and the CLI outputs `pending_audit_id=<uuid>`.
3. The reviewer (approver, must ≠ ops.li) runs `npx tsx src/cli/index.ts device confirm-queue confirm <pending_audit_id> --approver chief.wang`.
4. The platform: UPDATEs `pending_audit` → `confirmed`; locates the previous stable version (`status=ok / action=deploy`) by `previous_snapshot_hash`; re-triggers orchestration (same `detect → build → run → route` pipeline); writes a new `deployment_audit` row `action=rollback / status=ok / previous_snapshot_hash=<v1>`.
5. All 4 events of this flow (deploy×2 + rollback enqueue + rollback confirm) are queryable in `deployment_audit`. The Dashboard overview reverts to the "previous stable" status color.

### Scenario 3: Lab LIS interface engineer configures FHIR outbound + failure retry

1. To onboard the lab to the regional FHIR middleware for result reporting, first write `target_adapter: fhir-r5` and `endpoint: { host: fhir.emr.local, port: 443, transport: https }` into `data/devices/EQ-2024-0005.yaml`. The asset ID is registered in `asset-master.yaml`.
2. Run `npx tsx src/cli/index.ts device deploy EQ-2024-0005` — the detector identifies HL7 v2 MLLP → freezes manifest → starts the edge BareRuntime → the FHIR adapter POSTs a `Bundle` to `FHIR_BASE_URL` (injected via env).
3. When the regional FHIR middleware is briefly unreachable, the FHIR adapter throws on 5xx → the payload enters `route_queue` (idempotency key = `sha256(asset_id + ts + payload)`), `buffer-worker` retries with exponential backoff (1s/2s/4s/8s/10s with ±20% jitter).
4. After 5 failures, it enters the `route_dlq` table; `device logs EQ-2024-0005` shows the backoff sequence. After ops restores the middleware, manually `device rollback EQ-2024-0005` enters `pending_audit` → reviewer confirms → re-orchestration runs.
5. The entire outbound process leaves a trail in `deployment_audit` (one `action=route_retry / status=error` row per retry); `sample_payload` is always desensitized fixtures and never leaks real patient data.

## Output Samples

> Phased filling: The following are desensitized excerpts; the final `data/samples/` references and complete `list --json` output are finalized in T35.

### Device List (`device list`, table mode)

```
┌──────────────────┬───────────────┬──────────────┬────────┬─────────────┬─────────────┐
│ asset_id         │ model         │ protocol     │ status │ last_data   │ last_heart  │
├──────────────────┼───────────────┼──────────────┼────────┼─────────────┼─────────────┤
│ EQ-2024-0001     │ ACME-AU5800   │ hl7v2-mllp   │ online │ 12:24:51    │ 12:25:02    │
│ EQ-2024-0002     │ Mindray-BS2000│ hl7v2-mllp   │ online │ 12:24:53    │ 12:25:02    │
│ EQ-2024-0003     │ Abbott-AxSYM  │ astm-e1394   │ online │ 12:24:48    │ 12:25:02    │
└──────────────────┴───────────────┴──────────────┴────────┴─────────────┴─────────────┘
```

### Audit Event Sequence (`GET /api/audit?asset_id=EQ-2024-0001&limit=5`, JSON excerpt)

```json
[
  { "id": 42, "ts": "2026-08-15T12:24:51.103Z", "asset_id": "EQ-2024-0001",
    "snapshot_hash": "9f3c1a…b7e2", "action": "sample_ack", "status": "ok" },
  { "id": 41, "ts": "2026-08-15T12:24:51.018Z", "asset_id": "EQ-2024-0001",
    "snapshot_hash": "9f3c1a…b7e2", "action": "deploy", "status": "ok" },
  { "id": 38, "ts": "2026-08-15T12:21:09.477Z", "asset_id": "EQ-2024-0001",
    "snapshot_hash": "6c8d40…1f5a", "action": "rollback", "status": "ok",
    "extra_json": { "previous_snapshot_hash": "6c8d40…1f5a", "approver": "chief.wang" } }
]
```

### Smoke Test References

- 5 protocol desensitized samples: `data/samples/{eq0001.hl7, eq0002.hl7, astm.bin, dicom.bin, mqtt.bin, modbus-tcp.bin}` (HL7 v2 MLLP ×2 + ASTM + DICOM + MQTT + Modbus TCP)
- Read-only asset master view: `data/devices/asset-master.yaml` (desensitized 10 entries EQ-2024-0001..0010)
- Device declaration samples: `data/devices/EQ-2024-0001.yaml` / `EQ-2024-0002.yaml` / `EQ-2024-0003.yaml`

## Architecture & Data Flow

```mermaid
flowchart LR
    subgraph Authoring["Device Declarations (YAML)"]
        Y[devices/<asset_id>.yaml]
        V[asset-master.yaml<br/>read-only view]
    end

    subgraph Entry["Multiple Entry Points"]
        CLI[CLI<br/>device deploy/rollback/list/logs/doctor]
        API[REST API<br/>/api/devices/*]
        DASH[Dashboard<br/>static pages + i18n]
        MCP[MCP endpoint<br/>device.draft / suggest_protocol / summarize_audit]
    end

    subgraph Pipeline["Orchestration Pipeline (orchestrate)"]
        DETECT[detect<br/>5 protocol detectors<br/>priority + confidence merge]
        BUILD[build<br/>freezeSnapshot<br/>sha256 hash]
        RUN[run<br/>EdgeRuntime<br/>Docker / Bare]
        ROUTE[route<br/>HL7v2-MLLP / FHIR-R5 / LIS-binary]
        RETRY[buffer-queue<br/>exponential backoff + DLQ]
    end

    subgraph Ledger["SQLite (journal_mode=WAL)"]
        DA[deployment_audit<br/>confirmed events]
        PA[pending_audit<br/>confirmation queue]
        DS[device_state<br/>online/degraded/offline]
        SV[snapshot_versions<br/>parent_hash chain]
        RQ[route_queue / route_dlq]
    end

    subgraph AI["ModelGateway (OpenAI-compatible)"]
        MG[base_url / api_key / model / timeout]
        ERR[unreachable/timeout<br/>ModelUnavailableError]
    end

    Y --> CLI
    Y --> API
    V -. assertAssetIdInMasterView .-> CLI
    V -. assertAssetIdInMasterView .-> API

    CLI --> DETECT
    API --> DETECT
    DETECT --> BUILD --> RUN --> ROUTE
    ROUTE -->|failure| RETRY
    RETRY -->|N failures| RQ
    ROUTE --> DA
    RUN --> DS
    BUILD --> SV

    CLI -->|rollback| PA
    API -->|rollback| PA
    PA -->|confirm four-eyes| DA

    MCP -->|device.draft| MG
    MG -->|timeout/unreachable| ERR
    MG --> PA

    DA --> DASH
    DS --> DASH
    PA --> DASH
```

**Key synchronization points**

- **asset-master read-only view**: Every orchestrated device must first be registered in `data/devices/asset-master.yaml` (unique `asset_id`). Missing entries are rejected at startup by `assertAssetIdInMasterView`.
- **snapshot_versions chain**: `freezeSnapshot` writes a row with `parent_hash`; rollback walks the chain back to the previous `is_stable=true` version.
- **pending_audit → deployment_audit**: Rollback / target-system changes / MCP drafts all enter `pending_audit` first; they only enter the formal audit after an approver explicitly confirms.
- **MCP side-channel**: `device.draft` calls the `ModelGateway` and produces structured JSON; it **only** writes `pending_audit` (`source=mcp`) and never directly calls `orchestrate`.
- **Multi-entry convergence**: CLI / REST / Dashboard / MCP share the same SQLite (journal_mode=WAL); any entry's writes are immediately visible to all other entries.

## Security & Compliance Boundaries

- This system processes device protocol data (HL7 v2 / ASTM / DICOM / MQTT / Modbus) and integrates with hospital systems; it does **not** involve patient diagnosis/treatment decisions or clinical document generation.
- It does **not** auto-write into EMR / HIS business tables. Protocol-layer data is pushed to the target system only on explicitly confirmed deployment actions. All outbound actions leave a trail in `deployment_audit`.
- MCP tools (`device.draft` / `device.suggest_protocol` / `device.summarize_audit`) are **read-only** or **draft-only**; they never advance pipeline state directly.
- Rollback / target-system changes go through the `pending_audit` queue; the approver must be ≠ requester (four-eyes principle placeholder).
- The model interface (if enabled) routes through a single OpenAI-compatible gateway. On timeout / unreachable / protocol error it safely degrades and does not silently advance business state.

## Project Structure

```
lab-route-deploy/
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── .gitignore
├── .env.example
├── Dockerfile
├── docker-compose.yml
├── qrcode.jpg
├── README.md
├── LICENSE
├── data/
│   ├── devices/         # Device declaration YAMLs + asset-master.yaml read-only master view
│   └── samples/         # Desensitized protocol sample byte streams
├── scripts/
│   ├── gen-sample.ts    # Desensitized sample generator
│   ├── regen-samples.ts # Regenerate fixtures from asset-master
│   └── demo.sh          # End-to-end demo script
├── src/
│   ├── cli/             # commander CLI + device subcommand group
│   ├── api/             # Hono REST API + boot hooks + permission scan
│   ├── dashboard/       # Static pages + i18n namespace
│   ├── mcp/             # MCP HTTP endpoints + tool registry
│   ├── core/
│   │   ├── manifest/    # DeviceManifest zod schema + snapshot
│   │   ├── protocols/   # Detector registry + 5 protocol detectors/parsers/fixtures
│   │   ├── pipeline/    # build / orchestrate / route / buffer-queue
│   │   ├── ledger/      # SQLite + deployment_audit + device_state + pending_audit
│   │   └── ai/          # ModelGateway (OpenAI-compatible) + prompt
│   ├── adapters/
│   │   └── outbound/    # HL7 v2 MLLP / FHIR R5 / LIS binary placeholder
│   ├── runtime/         # EdgeRuntime + DockerRuntime + BareRuntime + healthcheck
│   └── config/          # env loader + zod validation
└── tests/
    ├── unit/            # Unit tests
    ├── integration/     # API / CLI / Dashboard / MCP / golden end-to-end
    ├── bench/           # vitest bench performance baselines
    └── golden/          # Golden data / snapshots
```

## License

MIT

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)