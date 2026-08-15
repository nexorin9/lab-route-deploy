# 检验业务设备路由发布管理系统

> 设备科工程师提交一份设备声明 YAML，系统先试通样本 → 再启动边缘协议容器 → 把数据路由到目标 HIS / LIS / EMR；目标系统不可达时一键回滚到上一个稳定版本。

把新设备接入 HIS/LIS 的过程从「运维熬夜抓包排错」变成「提交声明 → 试样本 → 上线 → 出问题可回滚」的工程化流水线。本系统面向检验业务（医技 LIS、临床生化、血球、微生物、免疫等仪器）以及医院侧 HIS、EMR 与第三方 LIS 的协议边界，提供声明驱动的设备协议路由发布能力，所有动作留痕、可回滚、可审计。

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 设备科工程师 | 新增一台仪器或换型号接入 HIS/LIS，需要"先试通样本再上线" | 提交设备声明 YAML → 协议自动识别 → 样本推送验证 ACK → 正式上线 + 完整审计 |
| 检验科 / LIS 接口工程师 | 检验结果数据要送到新目标系统（如新增中台 / FHIR 上报） | 配置出站 adapter + 样本验证 → 路由可观测 → 出站失败本地缓冲重试 |
| 信息科 / 运维 | 协议解析失败或目标系统不可达，需要回滚到稳定版 | 一键 rollback 到上一稳定 snapshot → 重新编排 → 审计事件全程可查 |
| AI Agent（MCP 客户端） | 运维 / 工程 Agent 需要协助设备工程师补全字段或汇总审计 | 通过 MCP 工具获取协议候选、补全字段、汇总审计（仅草稿，不直接写入） |

> **表格纪律**：本表只写岗位口语与业务时刻；HL7 v2 MLLP / ASTM E1394 / DICOM DIMSE / MQTT / Modbus TCP 等协议细节、REST 路径、状态枚举放到「命令 / API / 配置说明」。

## 能力要点

- **声明驱动接入**：一台新设备写一份 YAML（含 asset_id / model / protocol / endpoint / target_system / version / sample_payload），系统负责解析、冻结、构建、运行、路由、回滚
- **多协议识别与路由**：内置 HL7 v2 MLLP、ASTM E1394、DICOM DIMSE、MQTT、Modbus TCP 五种协议的探测器与解析器，按优先级 + 置信度合并判定
- **样本先于上线**：用脱敏样本数据跑通 detect → build → run → route → audit，工程师确认 ACK 后再正式投产
- **可回滚版本链**：每次冻结生成带 parent_hash 的版本链；rollback 沿链回退到上一稳定 snapshot，目标系统出站失败自动本地缓冲重试
- **多入口统一台账**：CLI、REST API、Dashboard 三种入口共享同一份 deployment_audit 与 device_state；MCP 端点提供只读工具（不直接写入业务状态）
- **四眼原则与待确认队列**：rollback、目标系统变更等高风险动作先入 pending_audit，由 approver（≠ requester）显式确认后才落正式审计

## 快速开始

```bash
# 1. 安装依赖
cd lab-route-deploy
npm install

# 2. 复制配置
cp .env.example .env

# 3. 跑通单元测试
npm test

# 4. 跑通金标端到端（detect → build → run → route → audit）
npm run demo:golden

# 5. 烟测 CLI（环境自检）
npx tsx src/cli/index.ts device doctor

# 6. 烟测 REST API（启动 + 列表）
#    终端 A:  npm run dev   （启动 Hono API + Dashboard）
#    终端 B:  curl http://127.0.0.1:8787/api/devices
```

> 后续 Task 会逐步补齐 CLI 子命令、REST 端点、Dashboard、MCP 等具体行为；本 README 章节结构按已发布惯例对齐，最终命令/API 表在末段 task 落定。

## 命令 / API / 配置说明

> 终端入口三态（commander 全局选项）：`--json`（可被 `jq` 解析）/ `--quiet`（仅事件流）/ `--db <path>`（ledger SQLite 路径，默认 `./data/ledger/audit.sqlite`）。

### CLI 命令表

> 顶层 `lab-route-deploy` 走 `src/cli/index.ts`；`device` 子命令组 + `device confirm-queue` 子组。

| 命令 | 子命令 | 用途 | 主要选项 | 权限 |
|------|--------|------|----------|------|
| `device deploy <asset_id>` | — | 读取 `data/devices/<asset_id>.yaml` → validate → assertAssetIdInMasterView → orchestrate（detect→build→run→route→audit） | `--devices-dir`、`--master-view`、`--sample-base64`、`--stub-script`、`--skip-route` | 设备科工程师 |
| `device rollback <asset_id>` | — | 写 pending_audit（op_type=`rollback`），**不**直接回滚；待 approver confirm 后按 `previous_snapshot_hash` 触发编排 | `--reason`、`--requested-by` | 信息科运维（requester） |
| `device list [asset_id]` | — | LEFT JOIN asset_master_view + device_state + 最近 deploy；输出格式走全局 `--json`/`--quiet` | （继承全局） | 设备科工程师 |
| `device logs <asset_id>` | — | 解析 `deployment_audit.extra_json.events`，回放 BuildLogger 输出 + DeviceEvent 流 | — | 设备科工程师 |
| `device doctor` | — | 并发探测 5 端点（docker / hl7v2-mllp / fhir-r5 / modbus-tcp / mqtt），输出每端点 ok + latencyMs + error | — | 信息科运维 |
| `device confirm-queue confirm <id>` | `confirm` | 批准 pending_audit 项，写 deployment_audit + 返回 `previous_snapshot_hash` | `--approver <name>`（必须 ≠ requester） | approver |
| `device confirm-queue cancel <id>` | `cancel` | 取消 pending_audit 项（不写 deployment_audit） | `--reason` | approver |
| `device confirm-queue pending [asset_id]` | `pending` | 列出待确认条目（可选按 asset_id 过滤） | — | approver |

合计 **5 device 主命令 + 3 confirm-queue 子命令**；再加全局 `--json`/`--quiet`/`--db` 与 `--version`/`--help`。

### REST API 表

> 端点根：`/api/*`（Hono 应用）；基地址默认 `http://127.0.0.1:${API_PORT}`（默认 `8781`）。鉴权：单 token（`X-Token` 头，env `API_TOKEN`）或多 token（env `API_TOKENS=role:token,role:token`，`role ∈ {equipment-engineer, it-ops, lab-tech}`）。

| 方法 | 路径 | 用途 | 权限 |
|------|------|------|------|
| GET | `/api/health` | 健康检查（无鉴权） | — |
| GET | `/api/version` | 服务信息（name / version / git_sha / build_time） | — |
| GET | `/api/devices` | 设备列表（含 model / protocol / status / last_heartbeat / last_data） | `device.list` |
| GET | `/api/devices/:asset_id` | 单台账详情（state + 最近 20 events） | `device.read` |
| POST | `/api/devices/:asset_id/deploy` | 触发编排（与 CLI `device deploy` 等价） | `device.deploy` |
| POST | `/api/devices/:asset_id/rollback` | 入 pending_audit（202 Accepted + `pending_audit_id`） | `device.rollback` |
| GET | `/api/audit` | 审计查询，支持 `asset_id`/`snapshot_hash`/`action`/`status`/`since`/`until`/`limit` | `audit.read` |
| GET | `/api/audit/:asset_id` | 单设备审计（limit 缺省 50） | `audit.read` |
| GET | `/api/confirm` | 待确认条目列表（可选 `asset_id` 过滤） | `confirm.read` |
| GET | `/api/confirm/:id` | 单条 pending 详情 | `confirm.read` |
| POST | `/api/confirm/:id` | confirm（body: `{approver}`，四眼原则校验） | `confirm.write` |
| DELETE | `/api/confirm/:id` | cancel（body: `{reason?}`） | `confirm.write` |
| GET | `/api/mcp/tools` | MCP 工具清单（含 input_schema 摘要） | `device.read` |
| POST | `/api/mcp/call/:toolName` | 调用 MCP 工具（body 走 JSON Schema 校验） | `device.deploy` |

合计 **12 个 `/api/*` 端点 + 2 个 `/mcp/*` 端点**；启动期 `enforcePermissionScanAtBoot` 校验所有 mutation 路由已声明权限标签，缺失则启动失败。

### 环境变量表（.env.example 字段）

> 加载入口：`src/config/env.ts`（dotenv + zod 校验）；未设置字段走 schema 默认值。

| 变量 | 默认 | 用途 |
|------|------|------|
| `HL7_MLLP_HOST` | `127.0.0.1` | 设备侧 HL7 v2 MLLP 入口 |
| `HL7_MLLP_PORT` | `6661` | 同上端口（合法 1-65535） |
| `FHIR_BASE_URL` | `http://127.0.0.1:8080/fhir` | FHIR R5 出站 base URL |
| `MODBUS_GATEWAY_HOST` | `127.0.0.1` | Modbus TCP 网关主机 |
| `MODBUS_GATEWAY_PORT` | `502` | 同上端口 |
| `MQTT_BROKER_URL` | `mqtt://127.0.0.1:1883` | MQTT Broker URL |
| `MODEL_BASE_URL` | （空=关闭模型） | OpenAI-compatible 模型 base URL；空则 `ModelUnavailableError(not_configured)` |
| `MODEL_API_KEY` | （空） | 同上 API Key |
| `MODEL` | `gpt-4o-mini` | 同上 model 名 |
| `MODEL_TIMEOUT_MS` | `15000` | 模型调用超时（毫秒） |
| `REDIS_URL` | （空=内存队列） | 持久化缓冲队列；空则走 in-memory BufferQueue |
| `DEVICE_MASTER_VIEW_PATH` | `./data/devices/asset-master.yaml` | 设备资产主数据只读视图 |
| `DASHBOARD_PORT` | `8780` | Dashboard HTTP 服务端口 |
| `API_PORT` | `8781` | Hono API 端口 |
| `API_TOKEN` | （空=鉴权关闭） | 单 token 鉴权 |
| `API_TOKENS` | （空） | 多 token 鉴权 `role:token` 逗号分隔 |
| `HEARTBEAT_INTERVAL_MS` | `10000` | 心跳上报间隔 |
| `DEGRADED_THRESHOLD_MS` | `30000` | 缺失心跳阈值（→ degraded） |
| `OFFLINE_THRESHOLD_MS` | `120000` | 缺失心跳阈值（→ offline） |
| `BUFFER_QUEUE_MAX_ATTEMPTS` | `5` | 出站重试上限（之后进 DLQ） |
| `BUFFER_QUEUE_BASE_DELAY_MS` | `1000` | 出站重试基础退避（毫秒） |
| `BUFFER_QUEUE_MAX_DELAY_MS` | `300000` | 出站重试最大退避（毫秒） |
| `EDGE_RUNTIME_MODE` | `bare` | 边缘运行时模式（`docker` / `bare`） |

合计 **23 个环境变量**；分 6 组：设备端点 4 + 模型 4 + 队列 / 视图 / 端口 4 + 鉴权 2 + 心跳 3 + 重试 3 + 运行时 1。

### MCP 工具表

> 注册表：`src/mcp/server.ts` → `createMcpServer()`；HTTP 端点 `/mcp/tools`（GET 列出）/ `/mcp/call/:toolName`（POST 调用）。模型不可达 / 超时 / schema 校验失败 → `ModelUnavailableError` / `ModelSchemaInvalidError`，**不**写入 audit 或推进业务状态。

| 工具 | input_schema 必填 | 用途 | 写入状态？ |
|------|-------------------|------|------------|
| `device.draft` | `asset_id`（EQ-YYYY-NNNN）/ `description` / `protocol`（5 枚举）/ `endpoint.{host,port}` | 协议字段补全草稿 → 写 `pending_audit`（op_type=`target_change`，source=`mcp`） → 等人工 confirm | 是（仅 pending） |
| `device.suggest_protocol` | `endpoint.{host,port}` | 基于协议探测器候选 + LLM commentary 输出每个候选的通俗解读 | 否（只读） |
| `device.summarize_audit` | （asset_id? / limit?） | 对 `deployment_audit` 事件做确定性聚合（by_status / by_action 计数 + 最近 error） | 否（只读） |

合计 **3 个 MCP 工具**：`device.draft` 写 pending_audit（强制人工 confirm 后才进流水线），其余两个只读。

### 出站 Adapter 配置示例

> Schema 入口：`src/core/pipeline/outbound-config.ts`（zod discriminated union）；manifest 的 `target_adapter` 字段必填。

```yaml
# HL7 v2 MLLP → HIS/LIS
target_adapter: hl7v2-mllp
endpoint: { host: 192.168.10.20, port: 6661 }

# FHIR R5 → EMR（FHIR 上报）
target_adapter: fhir-r5
endpoint: { host: fhir.emr.local, port: 443, transport: https }
# 走 env FHIR_BASE_URL；不读 endpoint 拼 URL

# 厂商 LIS 二进制（本轮占位 realConnection=false）
target_adapter: lis-binary
endpoint: { host: lis.local, port: 7001 }
# 推送将抛 not_implemented；T26+ 接入真实厂商二进制
```

## 典型场景

> 阶段性填充：以下 2 条为设备科 / 信息科主流程；检验科 LIS 接口工程师工作流与详细样例由 T35 最终补齐。

### 场景一：设备科工程师上线一台新仪器（HL7 v2 MLLP → HIS）

1. 把厂商手册上的连接参数写成 `data/devices/EQ-2024-0001.yaml`（含 asset_id / model / protocol: hl7v2-mllp / endpoint / target_system: HIS / target_adapter: hl7v2-mllp / version / sample_payload 指向 `data/samples/eq0001.hl7`）
2. 系统启动时 `assertAssetIdInMasterView(asset_id)` 校验 `EQ-2024-0001` 已登记在 `data/devices/asset-master.yaml`（不在视图内则启动期失败）
3. 执行 `npx tsx src/cli/index.ts device deploy EQ-2024-0001 --devices-dir data/devices --master-view data/devices/asset-master.yaml`
4. 平台自动：探测器识别 HL7 → 冻结 manifest 出 snapshot hash → 跑通样本到目标 MLLP 端点（收到 AA ACK 后）→ 在 `deployment_audit` 写入 `action=deploy / status=ok / extra_json.events` 一行
5. 信息科在 Dashboard 看到「在线 +1」，审计页看到 `snapshot_hash=abcd1234…` 和样本 ACK 事件

### 场景二：信息科运维一键回滚到上一稳定版本

1. 当目标 HIS 系统升级后协议失败，工程师执行 `npx tsx src/cli/index.ts device rollback EQ-2024-0001 --reason "目标系统升级后 ACK 字段错位" --requested-by ops.li`
2. 平台**不**直接回滚，而是写入 `pending_audit` 一行（status=`pending` / op_type=`rollback`），同时把 `current_snapshot_hash` 记下，CLI 输出 `pending_audit_id=<uuid>`
3. 复核人（approver，必须 ≠ ops.li）执行 `npx tsx src/cli/index.ts device confirm-queue confirm <pending_audit_id> --approver chief.wang`
4. 平台：UPDATE pending_audit → `confirmed`；按 `previous_snapshot_hash` 找到上一个 `status=ok / action=deploy` 的稳定版本 → 重新触发编排（走 detect → build → run → route 同一管线）；写 `deployment_audit` 新一行 `action=rollback / status=ok / previous_snapshot_hash=<v1>`
5. 整个流程的 4 个事件（deploy×2 + rollback enqueue + rollback confirm）都在 `deployment_audit` 可查，Dashboard 概览页回退到「上一稳定」状态色

### 场景三：检验科 LIS 接口工程师配置 FHIR 出站 + 失败重试

1. 检验科接入区域 FHIR 中台做检查结果上报，先在 `data/devices/EQ-2024-0005.yaml` 把 `target_adapter: fhir-r5`、`endpoint: { host: fhir.emr.local, port: 443, transport: https }` 写好，资产 ID 已登记在 `asset-master.yaml`
2. 执行 `npx tsx src/cli/index.ts device deploy EQ-2024-0005` —— 探测器识别 HL7 v2 MLLP → 冻结 manifest → 启动边缘 BareRuntime → FHIR adapter POST `Bundle` 到 `FHIR_BASE_URL`（env 注入）
3. 区域 FHIR 中台短暂不可达时，FHIR adapter 抛 5xx → payload 进 `route_queue`（幂等键 = `sha256(asset_id + ts + payload)`），`buffer-worker` 指数退避重试（1s/2s/4s/8s/10s 抖动 ±20%）
4. 5 次失败后入 `route_dlq` 表，CLI 输出 `device logs EQ-2024-0005` 看到退避序列；运维恢复中台后手动 `device rollback EQ-2024-0005` 入 pending_audit → 复核 confirm → 重新编排
5. 整个出站全过程在 `deployment_audit` 留痕（每条 retry 一行 `action=route_retry / status=error`），`sample_payload` 始终是脱敏 fixtures 不会泄露真实患者数据

## 输出样例

> 阶段性填充：以下为脱敏片段；最终 `data/samples/` 引用与完整 `list --json` 输出由 T35 补齐。

### 设备列表（`device list`，table 模式）

```
┌──────────────────┬───────────────┬──────────────┬────────┬─────────────┬─────────────┐
│ asset_id         │ model         │ protocol     │ status │ last_data   │ last_heart  │
├──────────────────┼───────────────┼──────────────┼────────┼─────────────┼─────────────┤
│ EQ-2024-0001     │ ACME-AU5800   │ hl7v2-mllp   │ online │ 12:24:51    │ 12:25:02    │
│ EQ-2024-0002     │ Mindray-BS2000│ hl7v2-mllp   │ online │ 12:24:53    │ 12:25:02    │
│ EQ-2024-0003     │ Abbott-AxSYM  │ astm-e1394   │ online │ 12:24:48    │ 12:25:02    │
└──────────────────┴───────────────┴──────────────┴────────┴─────────────┴─────────────┘
```

### 审计事件序列（`GET /api/audit?asset_id=EQ-2024-0001&limit=5`，JSON 模式摘录）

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

### 烟测引用

- 5 协议脱敏样本：`data/samples/{eq0001.hl7, eq0002.hl7, astm.bin, dicom.bin, mqtt.bin, modbus-tcp.bin}`（HL7 v2 MLLP ×2 + ASTM + DICOM + MQTT + Modbus TCP）
- 设备资产主数据只读视图：`data/devices/asset-master.yaml`（脱敏 10 条 EQ-2024-0001..0010）
- 设备声明样例：`data/devices/EQ-2024-0001.yaml` / `EQ-2024-0002.yaml` / `EQ-2024-0003.yaml`

## 架构与数据流

```mermaid
flowchart LR
    subgraph Authoring["设备声明 (YAML)"]
        Y[devices/<asset_id>.yaml]
        V[asset-master.yaml<br/>只读视图]
    end

    subgraph Entry["多入口"]
        CLI[CLI<br/>device deploy/rollback/list/logs/doctor]
        API[REST API<br/>/api/devices/*]
        DASH[Dashboard<br/>静态页 + i18n]
        MCP[MCP 端点<br/>device.draft / suggest_protocol / summarize_audit]
    end

    subgraph Pipeline["编排流水线 (orchestrate)"]
        DETECT[detect<br/>5 协议探测器<br/>优先级 + 置信度合并]
        BUILD[build<br/>freezeSnapshot<br/>sha256 hash]
        RUN[run<br/>EdgeRuntime<br/>Docker / Bare]
        ROUTE[route<br/>HL7v2-MLLP / FHIR-R5 / LIS-binary]
        RETRY[buffer-queue<br/>指数退避 + DLQ]
    end

    subgraph Ledger["SQLite (journal_mode=WAL)"]
        DA[deployment_audit<br/>已确认事件]
        PA[pending_audit<br/>待确认队列]
        DS[device_state<br/>online/degraded/offline]
        SV[snapshot_versions<br/>parent_hash 链]
        RQ[route_queue / route_dlq]
    end

    subgraph AI["ModelGateway (OpenAI-compatible)"]
        MG[base_url / api_key / model / timeout]
        ERR[不可达/超时<br/>ModelUnavailableError]
    end

    Y --> CLI
    Y --> API
    V -. assertAssetIdInMasterView .-> CLI
    V -. assertAssetIdInMasterView .-> API

    CLI --> DETECT
    API --> DETECT
    DETECT --> BUILD --> RUN --> ROUTE
    ROUTE -->|失败| RETRY
    RETRY -->|N 次失败| RQ
    ROUTE --> DA
    RUN --> DS
    BUILD --> SV

    CLI -->|rollback| PA
    API -->|rollback| PA
    PA -->|confirm 四眼原则| DA

    MCP -->|device.draft| MG
    MG -->|超时/不可达| ERR
    MG --> PA

    DA --> DASH
    DS --> DASH
    PA --> DASH
```

**关键同步点**

- **asset-master 只读视图**：每一台被编排的设备必须先在 `data/devices/asset-master.yaml` 登记（asset_id 唯一），缺则启动期 `assertAssetIdInMasterView` 直接拒绝
- **snapshot_versions 链**：freezeSnapshot 写入一行带 `parent_hash` 的版本记录，rollback 沿链回退到上一 `is_stable=true` 的版本
- **pending_audit → deployment_audit**：rollback / 目标系统变更 / MCP 草稿全部先入 pending_audit，approver 显式 confirm 后才进入正式审计
- **MCP 旁路**：device.draft 走 ModelGateway 出结构化 JSON，**仅**写 pending_audit（来源 `source=mcp`），从不直接调用 orchestrate
- **多入口汇聚**：CLI / REST / Dashboard / MCP 共享同一份 SQLite（journal_mode=WAL），任何入口写入的事件对其他入口立即可见

## 安全与合规边界

- 本系统处理的是设备协议数据（HL7 v2 / ASTM / DICOM / MQTT / Modbus）与医院系统对接，**不**涉及患者诊疗决策或临床文书生成
- **不**自动写入 EMR / HIS 业务表，仅在明确确认的部署动作下向目标系统推送协议层数据；所有出站动作在 deployment_audit 留痕
- MCP 工具（device.draft / device.suggest_protocol / device.summarize_audit）**只读**或**仅草稿**，从不直接推进流水线状态
- rollback / 目标系统变更走 pending_audit 队列，approver 必须 ≠ requester（四眼原则占位）
- 模型接口（如启用）走单一 OpenAI-compatible 网关，超时 / 不可达 / 协议错误时安全降级，不偷偷推进业务状态

## 项目结构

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
│   ├── devices/         # 设备声明 YAML + asset-master.yaml 主数据只读视图
│   └── samples/         # 脱敏协议样本字节流
├── scripts/
│   ├── gen-sample.ts    # 脱敏样本生成器
│   ├── regen-samples.ts # 根据 asset-master 重新生成 fixtures
│   └── demo.sh          # 端到端 demo 脚本
├── src/
│   ├── cli/             # commander CLI + device 子命令组
│   ├── api/             # Hono REST API + boot hooks + 权限扫描
│   ├── dashboard/       # 静态页 + i18n namespace
│   ├── mcp/             # MCP HTTP 端点 + 工具注册表
│   ├── core/
│   │   ├── manifest/    # DeviceManifest zod schema + snapshot
│   │   ├── protocols/   # 探测器注册表 + 5 协议探测器/解析器/fixtures
│   │   ├── pipeline/    # build / orchestrate / route / buffer-queue
│   │   ├── ledger/      # SQLite + deployment_audit + device_state + pending_audit
│   │   └── ai/          # ModelGateway（OpenAI-compatible）+ prompt
│   ├── adapters/
│   │   └── outbound/    # HL7 v2 MLLP / FHIR R5 / LIS 二进制占位
│   ├── runtime/         # EdgeRuntime + DockerRuntime + BareRuntime + healthcheck
│   └── config/          # env 加载 + zod 校验
└── tests/
    ├── unit/            # 单元测试
    ├── integration/     # API / CLI / Dashboard / MCP / golden 端到端
    ├── bench/           # vitest bench 性能基准
    └── golden/          # 金标数据 / 快照
```

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)