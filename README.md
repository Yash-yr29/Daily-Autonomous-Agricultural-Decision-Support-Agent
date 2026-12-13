# Farmer Morning Advisor (Eve Agent)

**A trustworthy daily agricultural decision-support agent for small farmers in Maharashtra and Bihar—helping them decide every morning whether to irrigate, spray, harvest, or sell.**

---

## 1. The Problem Being Solved

Small farmers receive fragmented, noisy, and conflicting signals every morning: weather apps show percentages ("40% rain after 3 pm"), radio bulletins give broad district warnings, WhatsApp forwards spread price rumours ("₹25/kg next week"), and government portals may be 1–2 days stale. Worse, each decision affects the others—spraying today can block harvesting for 3 days due to a pre-harvest interval (PHI), while waiting for a better price risks over-ripening without cold storage.

---

## 2. What the Agent Actually Does

Built on **Eve v1.11.0**, Farmer Morning Advisor combines deterministic TypeScript agricultural engines with an LLM conversational layer over **WhatsApp (text and Hindi/Marathi/English voice notes)** and an **autonomous 06:00 IST morning scheduler**:

- **Irrigation (`get_irrigation_advice`):** Evaluates ET₀/ETc, recent/forecast rainfall, crop growth stage, and farmer-reported soil/root-zone conditions. Never recommends irrigation from weather or dry topsoil alone, and surfaces standing-water concerns even when location or weather is missing.
- **Pesticide Spraying (`check_spray_timing`, `schedule_spray_application`):** Checks label dry-window hours, wind limits, rain risk, and harvest/PHI conflicts. Never overrides label restrictions or invents pesticide rates.
- **Harvesting (`get_harvest_advice`):** Separates biological maturity from weather suitability (harvesting, threshing, curing, drying, storage), enforces a **location-independent post-spray PHI guard** (`ACTIVE_PHI_RESTRICTION` / `PHI_EXPIRY_UNKNOWN`), and checks **seasonal crop plausibility** against Maharashtra/Bihar calendars.
- **Mandi & Selling (`get_mandi_prices`):** Normalizes quintal/kg prices (`1 quintal = 100 kg`), preserves reporting dates and staleness (`fresh` / `recent` / `stale` / `unknown`), labels external-state benchmarks, treats modal prices as references (not guaranteed sale offers), labels `quantity × modal price` as a **gross reference estimate**, and refuses to invent transport costs or future price predictions.
- **Unreliable, Stale, Missing & Conflicting Data:** Preserves provenance (`farmer_reported`, `provider_reported`, `forecast_derived`, `estimated`), surfaces conflicts rather than silently resolving them, and states what is missing instead of guessing.
- **Cross-Skill Conflicts:** Enforces strict precedence: **(1) Explicit safety/PHI restrictions → (2) Reliable current evidence → (3) Farmer-confirmed field conditions → (4) Regional crop-calendar estimates → (5) Economic convenience.**

---

## 3. Eve Framework Features Used & Why

- **Instructions (`agent/instructions.md`):** Enforces agricultural safety guardrails, 6-part response structure, Marathi/Hindi/English language matching, and cross-skill precedence.
- **Tools (`agent/tools/` — 16 discovered tools):** Deterministic engines for weather, mandi prices, spray timing/scheduling, irrigation, harvest, farmer context/outcome tracking, and morning briefing.
- **Channels (`agent/channels/eve.ts`):** Authenticates the local Baileys WhatsApp bridge via `x-whatsapp-bridge-auth` and `trustedForwarders` so each farmer gets an isolated `whatsapp:<hmac>` principal.
- **Scheduling (`agent/lib/morning/scheduler.ts`):** `MorningAdvisorScheduler` runs daily 06:00 `Asia/Kolkata` briefings with per-`(farmerId, dateIst)` concurrency protection and bounded retries.
- **WhatsApp & Voice (`agent/lib/whatsapp/`):** Baileys Web transport with OGG/Opus voice-note validation and `GroqSpeechToTextProvider` (Whisper).
- **Context & Outcome Tracking (`agent/lib/context/`):** Per-farmer JSON persistence (`FarmerContextStore`) storing farms, crop plots, conflicts, and `adviceHistory` outcomes.
- **Evaluations (`evals/`):** Stubbed and manual live evaluation suites for weather, mandi, irrigation, and harvest.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for full technical diagrams and function-level traces.

---

## 4. Setup & Running

**Prerequisites:** Node.js `26.x`

```powershell
npm install
```

### Environment Variable Names (Never Commit Values)
- `MODEL_PROVIDER` (e.g. `openrouter`)
- `OPENROUTER_API_KEY`
- `OPENROUTER_MODEL`
- `DATA_GOV_IN_API_KEY` *(Agmarknet mandi prices)*
- `WHATSAPP_IDENTITY_HMAC_SECRET` *(local random secret for farmer ID pseudonymization)*
- `WHATSAPP_BRIDGE_AUTH_SECRET` *(separate local random secret for bridge-to-Eve auth)*
- `EVE_BASE_URL` *(e.g. `http://127.0.0.1:3000`)*
- `GROQ_API_KEY` *(optional, for live Hindi/Marathi/English voice-note STT)*
- `GROQ_STT_MODEL` *(optional, defaults to `whisper-large-v3-turbo`)*

### Run Commands
- **TypeScript check:** `npm run typecheck`
- **Eve discovery & diagnostics:** `npm run info`
- **Offline unit & integration tests (no live APIs):** `npm test`
- **Start WhatsApp + Eve bridge:** `npm run whatsapp:dev` (scan QR in WhatsApp → Linked Devices)

---

## 5. Example Conversations

### Example 1: Post-Spray Harvest & PHI Conflict
> **Farmer:** "Tomatoes are fully ripe and will over-ripen in 3–4 days. I sprayed yesterday and the bottle says 3-day PHI. Rain is expected tomorrow. Can I harvest today?"
>
> **Advisor:**
> - **Today's recommendation:** **Do not harvest today.**
> - **What to do:** Wait until the 3-day pre-harvest interval (PHI) expires. Keep treated produce separate and prepare clean crates and dry, shaded holding space.
> - **Why:** `get_harvest_advice` returned `ACTIVE_PHI_RESTRICTION`—label PHI safety overrides over-ripening risk and tomorrow's rain.
> - **Information status:** Farmer-reported 3-day PHI (unverified label); harvest weather not checked yet.
> - **What is missing:** Your confirmed village/town and district if you want a local harvest-weather check once the PHI clears.

### Example 2: Mandi Price & Transport Trade-off
> **Farmer:** "Onion in western Maharashtra, 12 quintals. Neighbour got ₹13/kg at Nandgaon (40 km away, ₹1,500 tempo). Should I sell tomorrow or wait for ₹25/kg from a WhatsApp forward?"
>
> **Advisor:**
> - **Today's recommendation:** Do not rely on the unverified ₹25/kg WhatsApp forward; compare Nandgaon using your **reported** ₹1,500 tempo cost.
> - **What to do:** Compare Nandgaon's ₹13/kg minus ₹1.25/kg transport (₹11.75/kg before any unreported mandi fees) against your nearest local mandi.
> - **Why:** No price-forecasting tool exists to predict next week's rate, and modal prices are reported references rather than guaranteed sale offers.
> - **Information status:** Transport cost is farmer-reported; mandi fees and spoilage are `unknown`.

---

## 6. Testing & Current Limitations

- **Offline verified:** `npm test` runs **285/285** deterministic offline tests across 30 suites (mocked weather, mandi, STT, and Baileys sockets).
- **Live boundaries not verified in CI:** Live OpenRouter LLM calls, live Groq Whisper transcription, live Open-Meteo/data.gov.in responses, and live Baileys WhatsApp Web sessions require manual runtime testing.
- **Known limitations:** `InMemoryMorningDeliveryLog` is in-memory (lost on restart); `MorningAdvisorScheduler` is not wired directly to Baileys JIDs; crop photo assessment is not yet implemented.
