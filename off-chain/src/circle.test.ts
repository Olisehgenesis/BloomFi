import { describe, expect, it } from "vitest";
import { deserializeDatum, serializeData } from "@meshsdk/core";

import { hasBundledBlueprint } from "./contract.js";
import { settingsRefFor } from "./settings.js";
import {
  ANCHOR_LOVELACE,
  circleDatumData,
  circleTokenName,
  decodeCircleDatum,
  deriveScripts,
  obligationsOf,
  terminalAmount,
  type CircleState,
} from "./circle.js";

const bundled = hasBundledBlueprint();

const SEED = {
  txHash: "11".repeat(32),
  outputIndex: 0,
};

function settings(outputIndex: number) {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED, outputIndex },
      authKeyHash: "00".repeat(28),
      applyDelay: 0,
    },
    0,
  );
}

function state(partial: Partial<CircleState> = {}): CircleState {
  return {
    members: ["11".repeat(28), "22".repeat(28)],
    contribution: 3_000_000n,
    collateral: 5_000_000n,
    roundLength: 600_000,
    vestLength: 86_400_000,
    reputationPolicy: "dd".repeat(28),
    round: 0,
    paid: 0,
    collateralPosted: 0,
    roundEnd: 0,
    status: "funding",
    ...partial,
  };
}

describe("Bloom circle off-chain", () => {
  it.runIf(bundled)("derives a stable script address bound to Settings", () => {
    const a = deriveScripts(settings(0), 0);
    const b = deriveScripts(settings(1), 0);
    expect(a.nftPolicyId).toMatch(/^[0-9a-f]{56}$/);
    expect(a.circleAddress.startsWith("addr_test")).toBe(true);
    expect(a.vestingAddress.startsWith("addr_test")).toBe(true);
    expect(b.circleAddress).not.toBe(a.circleAddress);
    expect(b.vestingHash).toBe(a.vestingHash);
  });

  it("hashes the seed the way the minting policy does", () => {
    const name = circleTokenName("ab".repeat(32), 7);
    expect(name).toMatch(/^[0-9a-f]{64}$/);
    expect(circleTokenName("ab".repeat(32), 7)).toBe(name);
    expect(circleTokenName("ab".repeat(32), 8)).not.toBe(name);
  });

  it("round-trips a circle datum through Plutus data", () => {
    const original = state({ collateralPosted: 1, status: "funding" });
    const decoded = decodeCircleDatum(serializeData(circleDatumData(original)));
    expect(decoded).toEqual(original);
  });

  it("keeps default accounting inside the locked lovelace", () => {
    const open = state({
      status: "active",
      collateralPosted: 3,
      paid: 1,
      roundEnd: 50_000,
    });
    const extra = 7n;
    const sum = terminalAmount(open, 0, extra, "default") + terminalAmount(open, 1, extra, "default");
    expect(sum).toBe(obligationsOf(open) + extra);
    expect(terminalAmount(open, 1, extra, "default")).toBe(0n);
    expect(deserializeDatum(serializeData(circleDatumData(open)))).toBeTruthy();
    expect(ANCHOR_LOVELACE).toBe(2_000_000n);
  });
});
