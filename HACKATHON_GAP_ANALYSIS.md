# Hackathon Gap Analysis — Problem 38: The Farmer's Morning Question

## 1. Requirement-by-Requirement Evaluation

| # | Requirement | Status | Evidence (file/function) | Weakness or Risk | Priority |
| --- | --- | --- | --- | --- | --- |
| 1 | Clear daily morning decision support | **IMPLEMENTED** | `agent/lib/morning/orchestrator.ts` (`generateMorningBriefing`), `formatter.ts` | Live LLM phrasing depends on OpenRouter `:free` model quality | P1 |
| 2 | Irrigation decisions | **IMPLEMENTED** | `agent/lib/irrigation/engine.ts`, `agent/tools/get_irrigation_advice.ts` | Requires farmer root-zone check for `IRRIGATION_RECOMMENDED` | P2 |
| 3 | Spray timing and weather risk | **IMPLEMENTED** | `agent/lib/spray/scheduler.ts` (`schedulePesticideApplication`) | Requires farmer-supplied label limits | P2 |
| 4 | Harvest maturity & seasonal plausibility | **IMPLEMENTED** | `agent/lib/harvest/harvest-calendar.ts` (`checkSeasonalPlausibility`), `engine.ts` | Calendars are `estimated` (not district-verified) | P1 |
| 5 | Pesticide PHI & harvest conflicts | **IMPLEMENTED** | `agent/lib/harvest/engine.ts` (`evaluatePostSprayPhi`), `get_harvest_advice.ts` | Relies on farmer-reported PHI when label DB is absent | P2 |
| 6 | Mandi price freshness & provenance | **IMPLEMENTED** | `agent/tools/get_mandi_prices.ts`, `agent/lib/mandi/` | Live `DATA_GOV_IN_API_KEY` not verified in offline tests | P1 |
| 7 | Rumour & unverified-forward handling | **IMPLEMENTED** | `agent/instructions.md` (mandi & spray forward rules) | Enforced via LLM instructions, not a dedicated subagent | P2 |
| 8 | Quintal/kg conversion | **IMPLEMENTED** | `agent/tools/get_mandi_prices.ts`, `agent/instructions.md` | Arithmetic in prose relies on LLM following `1 quintal = 100 kg` | P2 |
| 9 | Transport-cost-adjusted mandi comparison | **PARTIALLY IMPLEMENTED** | `agent/instructions.md` (deducts farmer-reported costs, marks unknown) | No deterministic transport-cost calculator tool (M5 skipped) | P1 |
| 10 | Sell-now vs wait trade-offs | **PARTIALLY IMPLEMENTED** | `agent/instructions.md` (qualitative perishability + no price forecast) | Cannot quantify expected future price gain | P2 |
| 11 | Crop perishability & urgency | **IMPLEMENTED** | `agent/instructions.md`, `agent/lib/spray/engine.ts` (`spoilageDeadlineDays`) | Qualitative only when location/weather is missing | P2 |
| 12 | Conflicting weather sources | **IMPLEMENTED** | `agent/lib/spray/scheduler.ts`, `agent/instructions.md` | Fixed in Test 1 audit so missing forecast ≠ source disagreement | P2 |
| 13 | Missing/stale API data & outages | **IMPLEMENTED** | `agent/lib/weather/`, `agent/lib/morning/orchestrator.ts` | Isolated per farm/skill; never fabricates data | P2 |
| 14 | Farmer context & multiple farms/crops | **IMPLEMENTED** | `agent/lib/context/manager.ts`, `store.ts` | JSON file store (single-node prototype) | P2 |
| 15 | Multi-farmer identity isolation | **IMPLEMENTED** | `agent/channels/eve.ts`, `agent/lib/whatsapp/bridge.ts` | Requires `WHATSAPP_IDENTITY_HMAC_SECRET` + `WHATSAPP_BRIDGE_AUTH_SECRET` | P0 |
| 16 | WhatsApp text interface | **IMPLEMENTED** | `agent/lib/whatsapp/bridge.ts`, `baileys-client.ts`, `whatsapp-server.ts` | Uses unofficial Baileys Web protocol | P1 |
| 17 | Marathi/Hindi voice-note input | **IMPLEMENTED** | `agent/lib/whatsapp/groq-stt.ts`, `baileys-client.ts` | Live Groq Whisper not tested in CI; requires `GROQ_API_KEY` | P1 |
| 18 | Same-language response behavior | **IMPLEMENTED** | `agent/instructions.md` (`[Voice note language: hi|mr|en]`) | Text replies only (no TTS audio output) | P2 |
| 19 | Proactive 6 AM scheduling | **PARTIALLY IMPLEMENTED** | `agent/lib/morning/scheduler.ts` (`MorningAdvisorScheduler`) | `InMemoryMorningDeliveryLog` lost on restart; not wired to Baileys JIDs | P1 |
| 20 | Cross-skill decision orchestration | **IMPLEMENTED** | `agent/lib/morning/orchestrator.ts` (`detectCrossSkillConflicts`) | `HARVEST_PHI_CONFLICT`, `STANDING_WATER_CONCERN`, `SPRAY_WEATHER_RISK` | P2 |
| 21 | Advice outcome tracking | **IMPLEMENTED** | `agent/lib/context/manager.ts`, `manage_farmer_context.ts` | Capped at 50 records per farmer | P2 |
| 22 | Error handling & reliability | **IMPLEMENTED** | `agent/lib/whatsapp/eve-client.ts` (`INCOMPLETE_STREAM` reconnects) | Free OpenRouter models can still hit daily rate limits | P0 |
| 23 | Eve framework feature fit | **IMPLEMENTED** | `agent/agent.ts`, `agent/channels/eve.ts`, 16 tools | Strong fit without over-engineering | P2 |
| 24 | Testing & safety evaluations | **IMPLEMENTED** | `tests/` (301/301 offline), `evals/` | Live LLM evals not run automatically | P1 |
| 25 | Ease of running & understanding | **IMPLEMENTED** | `README.md`, `ARCHITECTURE.md`, `package.json` | Requires `.env` setup for live keys | P0 |

### Challenge Extensions Status
- **Photo-based crop/pest assessment:** **IMPLEMENTED** (`baileys-client.ts` extracts `imageMessage`, `bridge.ts` validates magic bytes & size, and `eve-client.ts` forwards image parts to Eve vision with cautious visual-observation rules).
- **Additional crops/farmers without code changes:** **PARTIALLY IMPLEMENTED** (multi-farmer works via `whatsapp:<hmac>` without code changes; crops are constrained to Tomato, Onion, Wheat, Rice/Paddy).
- **Proactive weather alerts / Evening check:** **NOT IMPLEMENTED** (only 06:00 IST `MorningAdvisorScheduler` exists).

---

## 2. Summary Assessment

### A. Strongest Aspects
- **Deterministic safety guardrails:** Location-independent post-spray PHI guard, explicit root-zone checks before recommending irrigation, and zero fabricated weather/price data.
- **Real WhatsApp + Voice pipeline:** End-to-end Baileys + Groq Whisper + HMAC-isolated Eve sessions.
- **301/301 offline tests** with zero TypeScript or Eve discovery errors.

### B. Critical Gaps
1. **OpenRouter `:free` quota/rate limits** during live demo can cause `MODEL_CALL_FAILED`.
2. **Scheduler → Baileys JID wiring** is not connected for unattended 06:00 IST push delivery.
3. **WhatsApp GPS & Prompt-Injection Guardrail** are implemented (`locationMessage`/`liveLocationMessage` pins + `detectPromptInjection` firewall in `bridge.ts`).

### C. Missing Judge-Facing Proof
- Captured live WhatsApp screenshots/transcripts of Test Cases 1–4 and a Marathi/Hindi voice note.

### D. Prioritized Next Steps
- **P0:** Verify `.env` has `OPENROUTER_API_KEY`, `WHATSAPP_IDENTITY_HMAC_SECRET`, `WHATSAPP_BRIDGE_AUTH_SECRET`, and `GROQ_API_KEY`, and run one controlled live smoke test before packaging the `.zip` (excluding `node_modules`, `.eve`, `.output`, `.env`, `.env.local`).
- **P1:** Capture 1–2 live demo screenshots/logs for judges.
- **P2:** Optional—wire `MorningAdvisorScheduler` to a persistent JID store.
