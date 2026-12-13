# Farmer Morning Advisor — Visual System Architecture Blueprint

A diagram-first engineering blueprint of **Farmer Morning Advisor** (Eve `v1.11.0`, Node.js `26.x`, TypeScript). Every node, file path, and function call is verified against source code.

## Legend

```mermaid
flowchart LR
    classDef wa fill:#075E54,stroke:#25D366,color:#FFFFFF,stroke-width:2px
    classDef sec fill:#6A1B9A,stroke:#CE93D8,color:#FFFFFF,stroke-width:2px
    classDef eve fill:#1565C0,stroke:#90CAF9,color:#FFFFFF,stroke-width:2px
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF,stroke-width:2px
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF,stroke-width:2px
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF,stroke-width:2px

    L1["WhatsApp / Baileys / STT"]:::wa
    L2["Security / Identity / Auth"]:::sec
    L3["Eve Agent & Tools"]:::eve
    L4["Deterministic Engines"]:::eng
    L5["External APIs & Storage"]:::ext
    L6["Error / Guard / Block"]:::err
```

## Table of Contents

1. [System-at-a-Glance Architecture](#1-system-at-a-glance-architecture)
2. [Complete Inbound-to-Outbound Message Flow](#2-complete-inbound-to-outbound-message-flow)
3. [WhatsApp Text Processing & Eve Session Lifecycle](#3-whatsapp-text-processing--eve-session-lifecycle)
4. [WhatsApp Voice-Note Processing & Groq STT](#4-whatsapp-voice-note-processing--groq-stt)
5. [Eve Root Agent & Discovered Tool Relationships](#5-eve-root-agent--discovered-tool-relationships)
6. [Weather Pipeline & Consuming Engines](#6-weather-pipeline--consuming-engines)
7. [Mandi-Price Pipeline & Provenance](#7-mandi-price-pipeline--provenance)
8. [Spray Timing Decision Flow](#8-spray-timing-decision-flow)
9. [Irrigation Decision Flow](#9-irrigation-decision-flow)
10. [Harvest Maturity & Seasonal Plausibility Flow](#10-harvest-maturity--seasonal-plausibility-flow)
11. [Post-Spray PHI Guard](#11-post-spray-phi-guard)
12. [Cross-Skill Conflict Resolution & Morning Briefing](#12-cross-skill-conflict-resolution--morning-briefing)
13. [06:00 IST Scheduler, Retries & Delivery States](#13-0600-ist-scheduler-retries--delivery-states)
14. [Farmer Identity Authentication & Context Isolation](#14-farmer-identity-authentication--context-isolation)
15. [Farmer Context & Advice Outcome Persistence](#15-farmer-context--advice-outcome-persistence)
16. [Error Handling & External-Provider Outage Paths](#16-error-handling--external-provider-outage-paths)
17. [Testing Architecture](#17-testing-architecture)
18. [Function Relationship Map](#18-function-relationship-map)
19. [Repository Map](#19-repository-map)

---

## 1. System-at-a-Glance Architecture

```mermaid
flowchart TD
    classDef wa fill:#075E54,stroke:#25D366,color:#FFFFFF,stroke-width:2px
    classDef sec fill:#6A1B9A,stroke:#CE93D8,color:#FFFFFF,stroke-width:2px
    classDef eve fill:#1565C0,stroke:#90CAF9,color:#FFFFFF,stroke-width:2px
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF,stroke-width:2px
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF,stroke-width:2px

    subgraph Transport["WhatsApp & Voice Layer"]
        F["Farmer (WhatsApp)"]:::wa
        WA["whatsapp-server.ts<br/>BaileysConnectionManager"]:::wa
        STT["groq-stt.ts<br/>GroqSpeechToTextProvider"]:::wa
    end

    subgraph Security["Identity & Channel Auth"]
        BR["bridge.ts<br/>WhatsAppBridge"]:::sec
        EC["eve-client.ts<br/>HttpEveSessionClient"]:::sec
        CH["channels/eve.ts<br/>eveChannel()"]:::sec
    end

    subgraph Agent["Eve Runtime (v1.11.0)"]
        EVE["agent.ts + instructions.md<br/>model.ts (OpenRouter)"]:::eve
        TOOLS["16 Discovered Tools<br/>(agent/tools/*.ts)"]:::eve
    end

    subgraph Core["Deterministic Engines & Scheduler"]
        ENG["Weather / Mandi / Spray /<br/>Irrigation / Harvest Engines"]:::eng
        MORN["orchestrator.ts + scheduler.ts<br/>(06:00 IST)"]:::eng
    end

    subgraph Data["External APIs & Persistence"]
        OM[("Open-Meteo API")]:::ext
        DG[("data.gov.in API")]:::ext
        CTX[("FarmerContextStore<br/>(.farmer_context/)")]:::ext
    end

    F <--> WA
    WA --> BR
    BR <--> STT
    BR --> EC --> CH --> EVE --> TOOLS
    TOOLS --> ENG
    MORN --> ENG
    ENG --> OM & DG & CTX
```

**Summary:** Baileys handles WhatsApp Web transport, `WhatsAppBridge` enforces sender isolation and voice-note transcription, `eveChannel` authenticates the bridge, and Eve routes requests to deterministic TypeScript engines backed by Open-Meteo, data.gov.in, and `FarmerContextStore`.

---

## 2. Complete Inbound-to-Outbound Message Flow

```mermaid
sequenceDiagram
    participant F as Farmer
    participant B as BaileysConnectionManager
    participant BR as WhatsAppBridge
    participant EC as HttpEveSessionClient
    participant EVE as Eve Agent + Tools
    participant OUT as BaileysMessageSender

    F->>B: WhatsApp message (text or OGG voice)
    B->>BR: handleInboundMessage()
    BR->>BR: normalizeSenderId() + dedup + rate limit
    alt Invalid sender or duplicate
        BR-->>F: INVALID_SENDER / duplicate_ignored
    else Valid message
        BR->>EC: createSession({ forwardedPrincipal })
        EC->>EVE: POST /eve/v1/session (x-whatsapp-bridge-auth)
        BR->>EC: sendMessageAndWait({ sessionId, message })
        EC->>EVE: POST /eve/v1/session/:id + GET /stream
        EVE-->>EC: NDJSON facts -> replyText
        EC-->>BR: EveTurnResult
        BR->>BR: formatForWhatsApp() + chunkWhatsAppMessage()
        BR-->>B: outboundMessages[]
        B->>OUT: sendChunks() (sequential)
        OUT-->>F: WhatsApp text reply
    end
```

**Summary:** Every inbound message is normalized, deduplicated, queued per sender, and forwarded with a pseudonymous `whatsapp:<hmac>` principal before Eve executes tools and returns chunked WhatsApp text.

---

## 3. WhatsApp Text Processing & Eve Session Lifecycle

```mermaid
flowchart TD
    classDef wa fill:#075E54,stroke:#25D366,color:#FFFFFF
    classDef sec fill:#6A1B9A,stroke:#CE93D8,color:#FFFFFF
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF

    IN["handleInboundMessage()"]:::wa --> NORM{"normalizeSenderId()"}:::sec
    NORM -->|"null"| ERR1["INVALID_SENDER"]:::err
    NORM -->|"valid"| Q["enqueueForSender()"]:::sec
    Q --> DEDUP{"processedMessageStore.has()"}:::sec
    DEDUP -->|"true"| IGN["duplicate_ignored"]:::wa
    DEDUP -->|"false"| RL{"isRateLimited()"}:::sec
    RL -->|"true"| ERR2["RATE_LIMITED"]:::err
    RL -->|"false"| RST{"reset / start over?"}:::wa
    RST -->|"Yes"| DEL["sessionStore.delete()"]:::sec
    RST -->|"No"| SESS{"Active session < 6h TTL?"}:::sec
    SESS -->|"No"| NEW["createSession({ forwardedPrincipal })"]:::sec
    SESS -->|"Yes"| SEND["sendMessageAndWait()"]:::sec
    NEW --> SEND
```

**Summary:** `WhatsAppBridge` (`agent/lib/whatsapp/bridge.ts`) serializes turns per sender, enforces a 6-hour idle session TTL, and recreates sessions on `reset` or `start over`.

---

## 4. WhatsApp Voice-Note Processing & Groq STT

```mermaid
flowchart TD
    classDef wa fill:#075E54,stroke:#25D366,color:#FFFFFF
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF
    classDef eve fill:#1565C0,stroke:#90CAF9,color:#FFFFFF

    AUD["audioMessage (ptt)"]:::wa --> META["validateAudioMetadata()<br/>audio/ogg, <=10MB, <=120s"]:::wa
    META -->|"Invalid"| REJ["UNSUPPORTED_AUDIO_MIME /<br/>INVALID_AUDIO_SIZE / AUDIO_TOO_LONG"]:::err
    META -->|"Valid"| DL["downloadAudio() -> Uint8Array"]:::wa
    DL -->|"Empty / Error"| REJ2["AUDIO_DOWNLOAD_FAILED"]:::err
    DL -->|"Bytes"| STT["GroqSpeechToTextProvider.transcribe()<br/>POST /audio/transcriptions (verbose_json)"]:::wa
    STT -->|"401/429/Timeout/Empty"| REJ3["STT_* Error -> Ask farmer to resend/type"]:::err
    STT -->|"ok: true"| MAP["mapGroqLanguage() -> hi | mr | en | unknown"]:::wa
    MAP --> EVE["[Voice note language: lang] transcript<br/>-> Eve Session"]:::eve
```

**Summary:** Audio metadata is validated before downloading bytes into memory (`baileys-client.ts`, `bridge.ts`), transcribed via `groq-stt.ts` (`whisper-large-v3-turbo`), and routed into the same Eve text pipeline.

---

## 5. Eve Root Agent & Discovered Tool Relationships

```mermaid
flowchart LR
    classDef eve fill:#1565C0,stroke:#90CAF9,color:#FFFFFF

    EVE["Eve Root Agent<br/>agent/agent.ts + instructions.md"]:::eve
    EVE --> T1["get_weather_brief"]:::eve
    EVE --> T2["get_mandi_prices"]:::eve
    EVE --> T3["check_spray_timing"]:::eve
    EVE --> T4["schedule_spray_application"]:::eve
    EVE --> T5["get_irrigation_advice"]:::eve
    EVE --> T6["get_harvest_advice"]:::eve
    EVE --> T7["manage_farmer_context"]:::eve
    EVE --> T8["get_morning_briefing"]:::eve
    EVE --> T9["advisor_status"]:::eve
```

**Summary:** `eve info` discovers 16 tools under `agent/tools/`. The root agent selects tools per `agent/instructions.md` and never overrides deterministic tool outputs.

---

## 6. Weather Pipeline & Consuming Engines

```mermaid
flowchart LR
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF

    OM[("Open-Meteo API")]:::ext -->|"fetchOpenMeteoWeather()"| NORM["NormalizedWeatherBundle<br/>(nulls preserved)"]:::eng
    NORM --> VAL["validateWeatherBundle()"]:::eng
    VAL --> WB["buildWeatherBrief()"]:::eng
    WB --> IRR["evaluateIrrigationDecision()"]:::eng
    WB --> HAR["evaluateHarvestDecision()"]:::eng
    WB --> SPR["schedulePesticideApplication()"]:::eng
```

**Summary:** Weather is fetched once per confirmed farm, normalized without coercing missing values to zero, and shared across irrigation, harvest, and spray engines.

---

## 7. Mandi-Price Pipeline & Provenance

```mermaid
flowchart TD
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF

    IN["get_mandi_prices(crop, state)"] --> VAL{"Valid crop &<br/>Maharashtra/Bihar?"}
    VAL -->|"No"| ERR["INVALID_INPUT"]:::err
    VAL -->|"Yes"| DG[("data.gov.in Agmarknet")]:::ext
    DG -->|"Records"| NORM["INR/quintal -> INR/kg<br/>(1 quintal = 100 kg)"]:::eng
    NORM --> COMP["Check freshness (fresh/recent/stale)<br/>& isDirectlyComparable"]:::eng
    DG -->|"No local records"| BM["External-state benchmark<br/>(strictly labeled)"]:::eng
```

**Summary:** `get_mandi_prices.ts` normalizes units, preserves reporting dates and staleness, separates non-comparable varieties/grades, and never invents transport costs or future prices.

---

## 8. Spray Timing Decision Flow

```mermaid
flowchart TD
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF

    IN["schedulePesticideApplication()"] --> FERT{"applicationCategory<br/>=== 'fertilizer'?"}
    FERT -->|"Yes"| F_BLK["INSUFFICIENT_INFORMATION<br/>(FERTILIZER_SCHEDULING_NOT_SUPPORTED)"]:::err
    FERT -->|"No"| INST{"Dry window, wind limit<br/>& PHI present?"}
    INST -->|"No"| MISS["INSUFFICIENT_INFORMATION"]:::err
    INST -->|"Yes"| PHI{"Harvest / PHI<br/>conflict?"}
    PHI -->|"Yes"| DNS["DO_NOT_SPRAY<br/>(HARVEST_PHI_CONFLICT)"]:::err
    PHI -->|"No"| WX{"Hourly forecast<br/>fresh & dry/calm?"}
    WX -->|"Missing/Stale"| WAIT["WAIT_AND_RECHECK"]:::eng
    WX -->|"Rain/Wind risk"| DNS2["DO_NOT_SPRAY"]:::err
    WX -->|"Suitable"| OK["CONDITIONS_SATISFIED"]:::eng
```

**Summary:** `agent/lib/spray/scheduler.ts` checks fertilizer scope, required farmer-supplied label limits, harvest/PHI conflicts, and hourly rain/wind windows.

---

## 9. Irrigation Decision Flow

```mermaid
flowchart TD
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF

    IN["get_irrigation_advice()"] --> SW{"Non-paddy<br/>standing_water?"}
    SW -->|"Yes (even w/o location)"| EXC["EXCESS_WATER_CONCERN"]:::err
    SW -->|"No"| LOC{"Confirmed farm<br/>location?"}
    LOC -->|"No"| MLOC["MISSING_LOCATION /<br/>LOCATION_NEEDS_CONFIRMATION"]:::err
    LOC -->|"Yes"| RZ{"Root-zone dryness<br/>confirmed?"}
    RZ -->|"Unknown"| COND["CONDITIONAL_OPPORTUNITY"]:::eng
    RZ -->|"Dry"| ET{"Complete hourly ET0<br/>& low rain?"}
    ET -->|"Yes"| REC["IRRIGATION_RECOMMENDED"]:::eng
    ET -->|"No"| COND
```

**Summary:** `get_irrigation_advice.ts` and `agent/lib/irrigation/engine.ts` surface standing-water concerns immediately, require confirmed location for weather, and require root-zone confirmation before `IRRIGATION_RECOMMENDED`.

---

## 10. Harvest Maturity & Seasonal Plausibility Flow

```mermaid
flowchart TD
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF

    IN["evaluateHarvestDecision()"] --> CROP{"Supported crop &<br/>not 'rice'?"}
    CROP -->|"rice"| CLAR["INSUFFICIENT_INFORMATION<br/>(Clarify rice vs paddy)"]:::err
    CROP -->|"Valid"| PHI["evaluatePostSprayPhi()"]:::eng
    PHI -->|"Clear"| MAT["evaluateMaturityEvidence()<br/>+ checkSeasonalPlausibility()"]:::eng
    MAT -->|"outside_typical_window"| WARN["Add calendar-conflict note<br/>(advisory, not hard block)"]:::eng
    MAT -->|"Ready + Dry Weather"| NOW["HARVEST_NOW"]:::eng
    MAT -->|"Unconfirmed"| UNC["CROP_MATURITY_UNCONFIRMED"]:::err
```

**Summary:** `checkSeasonalPlausibility()` (`harvest-calendar.ts`) flags off-season claims (e.g., Wheat in December) without overriding farmer observations, while `HARVEST_NOW` requires both confirmed maturity and dry weather.

---

## 11. Post-Spray PHI Guard

```mermaid
flowchart TD
    classDef sec fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF

    IN["executeGetHarvestAdvice()"] --> HAS{"phiDays or<br/>lastSprayDate?"}
    HAS -->|"No"| LOC["Normal Location -> Weather -> Harvest"]:::eng
    HAS -->|"Yes (Pre-Location)"| CHK["evaluatePostSprayPhi()"]:::sec
    CHK -->|"Missing date or<br/>counting convention"| UNK["PHI_EXPIRY_UNKNOWN<br/>(Ask missing detail; no weather)"]:::sec
    CHK -->|"todayYmd < earliestYmd"| ACT["ACTIVE_PHI_RESTRICTION<br/>(Blocks HARVEST_NOW)"]:::sec
    CHK -->|"todayYmd >= earliestYmd"| LOC
```

**Summary:** `executeGetHarvestAdvice()` runs `evaluatePostSprayPhi()` **before** location resolution so active or unknown PHI restrictions are never hidden by `MISSING_LOCATION`.

---

## 12. Cross-Skill Conflict Resolution & Morning Briefing

```mermaid
flowchart TD
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF

    MB["generateMorningBriefing(farmerId)"] --> CTX["Load FarmerContext"]:::eng
    CTX --> FARM["For each confirmed farm:<br/>fetchWeather() (1x/farm)"]:::eng
    FARM --> PLOTS["Evaluate Irrigation, Harvest,<br/>Spray & Mandi per plot"]:::eng
    PLOTS --> CONF["detectCrossSkillConflicts()<br/>(HARVEST_PHI_CONFLICT,<br/>STANDING_WATER_CONCERN,<br/>SPRAY_WEATHER_RISK)"]:::eng
    CONF --> REC["recordAdvice() (actionable only)"]:::eng
    REC --> FMT["formatMorningBriefing()<br/>+ chunkWhatsAppMessage()"]:::eng
```

**Summary:** `agent/lib/morning/orchestrator.ts` reuses one weather fetch per confirmed farm, isolates per-plot errors, detects cross-skill conflicts, and records actionable advice for outcome tracking.

---

## 13. 06:00 IST Scheduler, Retries & Delivery States

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Scheduled: start() -> nextMorningTriggerMs(06:00 IST)
    Scheduled --> InFlight: runOnce() acquires (farmerId, dateIst)
    InFlight --> Sent: sendChunks() succeeds (callback completed)
    InFlight --> RetryWait: error & retryIndex < maxRetries (3)
    RetryWait --> InFlight: capped exponential backoff
    InFlight --> Failed: retries exhausted (4 total attempts)
    Sent --> [*]
    Failed --> [*]
```

**Summary:** `MorningAdvisorScheduler` (`agent/lib/morning/scheduler.ts`) prevents duplicate concurrent runs per `(farmerId, dateIst)`, retries up to 3 times with capped backoff, and records `sent` (callback completed, not confirmed WhatsApp delivery) in `InMemoryMorningDeliveryLog`.

---

## 14. Farmer Identity Authentication & Context Isolation

```mermaid
flowchart LR
    classDef sec fill:#6A1B9A,stroke:#CE93D8,color:#FFFFFF
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF

    JID["Normalized JID"] -->|"HMAC-SHA256<br/>(WHATSAPP_IDENTITY_HMAC_SECRET)"| PID["whatsapp:&lt;64-hex&gt;"]:::sec
    HDR["x-whatsapp-bridge-auth<br/>(WHATSAPP_BRIDGE_AUTH_SECRET)"] -->|"timingSafeEqual"| AUTH["whatsapp-bridge:baileys-bridge"]:::sec
    PID & AUTH -->|"trustedForwarders"| SESS["Eve Session auth.current"]:::sec
    SESS -->|"resolveTrustedFarmerId()"| STORE[("Isolated FarmerContext")]:::ext
```

**Summary:** Bridge authentication (`WHATSAPP_BRIDGE_AUTH_SECRET`) and farmer pseudonymization (`WHATSAPP_IDENTITY_HMAC_SECRET`) use separate secrets; arbitrary `local-dev` callers cannot assert `whatsapp` principals.

---

## 15. Farmer Context & Advice Outcome Persistence

```mermaid
flowchart LR
    classDef eve fill:#1565C0,stroke:#90CAF9,color:#FFFFFF
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF

    TOOL["manage_farmer_context"]:::eve --> MGR["FarmerContextManager"]:::eve
    MGR -->|"upsertFarm / upsertCropPlot"| CTX[("JsonFileFarmerContextStore<br/>(.farmer_context/&lt;id&gt;.json)")]:::ext
    MGR -->|"recordAdvice / recordAdviceOutcome"| HIST["adviceHistory[] (max 50)<br/>pending_feedback -> confirmed |<br/>did_not_follow | partially_followed"]:::ext
```

**Summary:** `FarmerContextManager` (`agent/lib/context/manager.ts`) persists farms, crop plots, conflicts, and `adviceHistory` without overwriting original recommendations or evidence.

---

## 16. Error Handling & External-Provider Outage Paths

```mermaid
flowchart TD
    classDef err fill:#B71C1C,stroke:#EF9A9A,color:#FFFFFF
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF

    OM["Open-Meteo Timeout / 5xx"] -->|"Weather unavailable"| SAFE1["Irrigation: standing_water still surfaced;<br/>Harvest: INSUFFICIENT_INFORMATION"]:::eng
    DG["data.gov.in 401/429/Timeout"] -->|"Sanitized error"| SAFE2["Mandi: errorCode without key/URL leak"]:::err
    STR["Eve Stream EOF / lease-ended"] -->|"Up to 5 reconnects"| REC["Resume from cursor"]:::eng
    STR -->|"Budget exhausted"| FAIL["INCOMPLETE_STREAM (lastEvent, reconnects)"]:::err
```

**Summary:** Provider errors are sanitized (`sanitizeErrorText`), weather outages never suppress farmer-reported standing-water or PHI safety checks, and `HttpEveSessionClient` reconnects up to 5 times within `timeoutMs`.

---

## 17. Testing Architecture

```mermaid
flowchart LR
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF
    classDef eve fill:#1565C0,stroke:#90CAF9,color:#FFFFFF
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF

    OFF["Offline Unit & Integration<br/>(npm test: 285/285, 30 suites)"]:::eng
    STUB["Stubbed Eve Evals<br/>(evals/*-stubbed.eval.ts)"]:::eve
    LIVE["Manual Live Evals<br/>(OpenRouter / Groq / Baileys)"]:::ext
```

**Summary:** All 285 automated tests run offline with mocked `fetch`, `InMemoryFarmerContextStore`, and mocked Baileys sockets; live LLM/STT/WhatsApp calls are manual-only.

---

## 18. Function Relationship Map

```mermaid
flowchart LR
    classDef wa fill:#075E54,stroke:#25D366,color:#FFFFFF
    classDef sec fill:#6A1B9A,stroke:#CE93D8,color:#FFFFFF
    classDef eve fill:#1565C0,stroke:#90CAF9,color:#FFFFFF
    classDef eng fill:#2E7D32,stroke:#A5D6A7,color:#FFFFFF
    classDef ext fill:#E65100,stroke:#FFCC80,color:#FFFFFF

    P1["parseMessagesUpsert()"]:::wa --> P2["handleInboundMessage()"]:::sec
    P2 --> P3["deriveWhatsAppFarmerPrincipal()"]:::sec
    P3 --> P4["createSession() / sendMessageAndWait()"]:::sec
    P4 --> P5["createWhatsAppBridgeAuth()"]:::sec
    P5 --> P6["Eve Root Agent"]:::eve
    P6 --> P7["executeGetHarvestAdvice() /<br/>executeManageFarmerContext() /<br/>executeGetMorningBriefing()"]:::eve
    P7 --> P8["evaluateHarvestDecision() /<br/>generateMorningBriefing()"]:::eng
    P8 --> P9["FarmerContextStore /<br/>Open-Meteo / data.gov.in"]:::ext
    P8 --> P10["formatMorningBriefing() +<br/>chunkWhatsAppMessage()"]:::eng
    P10 --> P11["BaileysMessageSender.sendChunks()"]:::wa
```

---

## 19. Repository Map

| Path | Responsibility |
| --- | --- |
| `agent/agent.ts`, `agent/instructions.md` | Root Eve agent definition and safety/formatting instructions |
| `agent/channels/eve.ts` | HTTP channel auth (`createWhatsAppBridgeAuth`, `isAuthorizedWhatsAppForwarder`) |
| `agent/tools/` | 16 Eve tools (`get_weather_brief`, `get_mandi_prices`, `check_spray_timing`, `schedule_spray_application`, `get_irrigation_advice`, `get_harvest_advice`, `manage_farmer_context`, `get_morning_briefing`, `advisor_status`, etc.) |
| `agent/lib/weather/`, `mandi/`, `spray/`, `irrigation/`, `harvest/` | Deterministic agricultural decision engines |
| `agent/lib/context/` | `FarmerContextManager`, `InMemoryFarmerContextStore`, `JsonFileFarmerContextStore` |
| `agent/lib/morning/` | `orchestrator.ts`, `formatter.ts`, `scheduler.ts` |
| `agent/lib/whatsapp/` | `bridge.ts`, `eve-client.ts`, `baileys-client.ts`, `groq-stt.ts`, `types.ts` |
| `tests/`, `evals/` | 30 offline test suites (285 tests) and stubbed/live eval definitions |
