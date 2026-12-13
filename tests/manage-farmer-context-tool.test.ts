import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InMemoryFarmerContextStore } from "../agent/lib/context/index.ts";
import { executeManageFarmerContext } from "../agent/tools/manage_farmer_context.ts";

const NOW = new Date("2026-12-12T10:00:00+05:30");

describe("manage_farmer_context Eve Tool (M6.3)", () => {
  it("1. rejects missing or anonymous session identity without fabricating context", async () => {
    const store = new InMemoryFarmerContextStore();

    const missing = await executeManageFarmerContext({ action: "get" }, { store, now: () => NOW });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.errorCode, "UNAUTHENTICATED_FARMER_IDENTITY");
    }

    const anon = await executeManageFarmerContext(
      { action: "get" },
      {
        trustedSessionAuth: { principalType: "anonymous", principalId: "anon-1", authenticator: "eve" },
        store,
        now: () => NOW,
      },
    );
    assert.equal(anon.ok, false);
    if (!anon.ok) {
      assert.equal(anon.errorCode, "UNAUTHENTICATED_FARMER_IDENTITY");
    }
  });

  it("2. creates preferences, multiple farms, switches active farm, and preserves crop conflicts", async () => {
    const store = new InMemoryFarmerContextStore();
    const deps = {
      trustedSessionAuth: { principalType: "user", principalId: "farmer-1", authenticator: "whatsapp" },
      store,
      now: () => NOW,
    };

    const prefs = await executeManageFarmerContext(
      { action: "update_preferences", preferredLanguage: "hi" },
      deps,
    );
    assert.equal(prefs.ok, true);
    if (prefs.ok) {
      assert.equal(prefs.context?.preferredLanguage, "hi");
    }

    await executeManageFarmerContext(
      { action: "upsert_farm", farmId: "north", farmLabel: "North Plot", waterAvailability: "available" },
      deps,
    );
    await executeManageFarmerContext(
      { action: "upsert_farm", farmId: "south", farmLabel: "South Plot" },
      deps,
    );

    const listed = await executeManageFarmerContext({ action: "list_farms" }, deps);
    assert.equal(listed.ok, true);
    if (listed.ok) {
      assert.equal(listed.context?.farms.length, 2);
    }

    const switched = await executeManageFarmerContext(
      { action: "set_active_farm", farmId: "south" },
      deps,
    );
    assert.equal(switched.ok, true);
    if (switched.ok) {
      assert.equal(switched.context?.activeFarmId, "south");
    }

    await executeManageFarmerContext(
      {
        action: "upsert_crop_plot",
        farmId: "north",
        plotId: "p1",
        cropRaw: "Wheat",
        sowingDateRaw: "2026-11-10",
      },
      deps,
    );

    const conflicted = await executeManageFarmerContext(
      {
        action: "upsert_crop_plot",
        farmId: "north",
        plotId: "p1",
        cropRaw: "Wheat",
        sowingDateRaw: "2026-11-28",
      },
      deps,
    );
    assert.equal(conflicted.ok, true);
    if (conflicted.ok) {
      const plot = conflicted.context?.farms[0]?.crops[0];
      assert.equal(plot?.sowingDateRaw, "2026-11-10");
      assert.equal(plot?.conflictsCount, 1);
    }
  });

  it("3. isolates farmers strictly by trusted session identity", async () => {
    const store = new InMemoryFarmerContextStore();

    await executeManageFarmerContext(
      { action: "upsert_farm", farmId: "f1", farmLabel: "Farmer A Farm" },
      {
        trustedSessionAuth: { principalType: "user", principalId: "farmer-a", authenticator: "whatsapp" },
        store,
        now: () => NOW,
      },
    );

    const resB = await executeManageFarmerContext(
      { action: "get" },
      {
        trustedSessionAuth: { principalType: "user", principalId: "farmer-b", authenticator: "whatsapp" },
        store,
        now: () => NOW,
      },
    );
    assert.equal(resB.ok, true);
    if (resB.ok) {
      assert.equal(resB.context, null);
    }
  });
});
