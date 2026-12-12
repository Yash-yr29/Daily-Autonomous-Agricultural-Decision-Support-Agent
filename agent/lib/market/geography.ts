/**
 * Deterministic Indian state-neighbour mapping (Phase M1.7).
 *
 * Used strictly to order regional mandi benchmark lookups when local-state
 * data is unavailable across today and T-1..T-3. Never LLM-generated.
 */

const STATE_NEIGHBOURS: Readonly<Record<string, readonly string[]>> = {
  "andhra pradesh": ["Telangana", "Odisha", "Karnataka", "Tamil Nadu"],
  "arunachal pradesh": ["Assam", "Nagaland"],
  assam: [
    "West Bengal",
    "Arunachal Pradesh",
    "Nagaland",
    "Manipur",
    "Mizoram",
    "Tripura",
    "Meghalaya",
  ],
  bihar: ["Uttar Pradesh", "Jharkhand", "West Bengal"],
  chhattisgarh: [
    "Madhya Pradesh",
    "Maharashtra",
    "Telangana",
    "Odisha",
    "Jharkhand",
    "Uttar Pradesh",
  ],
  goa: ["Maharashtra", "Karnataka"],
  gujarat: ["Maharashtra", "Madhya Pradesh", "Rajasthan"],
  haryana: [
    "Punjab",
    "Himachal Pradesh",
    "Uttarakhand",
    "Uttar Pradesh",
    "Rajasthan",
    "NCT of Delhi",
  ],
  "himachal pradesh": ["Punjab", "Haryana", "Uttarakhand", "Uttar Pradesh"],
  jharkhand: ["Bihar", "Uttar Pradesh", "Chhattisgarh", "Odisha", "West Bengal"],
  karnataka: [
    "Maharashtra",
    "Goa",
    "Telangana",
    "Andhra Pradesh",
    "Tamil Nadu",
    "Kerala",
  ],
  kerala: ["Karnataka", "Tamil Nadu"],
  "madhya pradesh": [
    "Maharashtra",
    "Gujarat",
    "Rajasthan",
    "Uttar Pradesh",
    "Chhattisgarh",
  ],
  maharashtra: [
    "Gujarat",
    "Madhya Pradesh",
    "Chhattisgarh",
    "Telangana",
    "Karnataka",
    "Goa",
  ],
  manipur: ["Nagaland", "Assam", "Mizoram"],
  meghalaya: ["Assam"],
  mizoram: ["Tripura", "Assam", "Manipur"],
  nagaland: ["Arunachal Pradesh", "Assam", "Manipur"],
  odisha: ["West Bengal", "Jharkhand", "Chhattisgarh", "Andhra Pradesh"],
  punjab: ["Haryana", "Rajasthan", "Himachal Pradesh"],
  rajasthan: ["Gujarat", "Madhya Pradesh", "Uttar Pradesh", "Haryana", "Punjab"],
  sikkim: ["West Bengal"],
  "tamil nadu": ["Kerala", "Karnataka", "Andhra Pradesh"],
  telangana: ["Maharashtra", "Chhattisgarh", "Odisha", "Andhra Pradesh", "Karnataka"],
  tripura: ["Assam", "Mizoram"],
  "uttar pradesh": [
    "Bihar",
    "Jharkhand",
    "Chhattisgarh",
    "Madhya Pradesh",
    "Rajasthan",
    "Haryana",
    "Uttarakhand",
    "Himachal Pradesh",
    "NCT of Delhi",
  ],
  uttarakhand: ["Himachal Pradesh", "Haryana", "Uttar Pradesh"],
  "west bengal": ["Bihar", "Jharkhand", "Odisha", "Assam", "Sikkim"],
};

export function getNeighbouringStates(state: string): string[] {
  const key = state.trim().toLowerCase();
  if (!key) return [];
  return [...(STATE_NEIGHBOURS[key] ?? [])];
}
