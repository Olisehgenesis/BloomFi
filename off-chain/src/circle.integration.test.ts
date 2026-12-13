import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { deserializeAddress, MeshWallet, YaciProvider, type BuiltTx } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { CircleContract, decodeCircleDatum, hasBundledBlueprint } from "./index.js";
import { resolveNetwork, waitForTx } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end on a Yaci devnet: two members fund a circle, fill a round, vest
// the pot, fill the last round, and close it. Skips when no devnet is running.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Bloom circle on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET", () => {
      throw new Error("Devnet is live but no bundled blueprint — build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60, ms = 1000): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet");
}

async function submit(built: BuiltTx, provider: YaciProvider): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash);
  return built.txHash;
}

/** The devnet faucet returns HTTP 500 until it can submit. Try again. */
async function topup(provider: YaciProvider, address: string, ada: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await provider.addressTopup(address, ada);
      return;
    } catch (err) {
      last = err;
      await wait(3000);
    }
  }
  throw last;
}

(canRun ? describe : describe.skip)("Bloom circle on a Yaci devnet", () => {
  it("runs a two-member circle through both rounds", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const makeWallet = async () => {
      const minted = MeshWallet.brew();
      const mnemonic = Array.isArray(minted) ? minted : String(minted).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words: mnemonic },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      await topup(provider, address, "10");
      await topup(provider, address, "10000");
      await topup(provider, address, "10000");
      await poll(
        () => provider.fetchAddressUTxOs(address),
        (utxos) => utxos.length >= 3,
      );
      const hash = deserializeAddress(address).pubKeyHash;
      if (!hash) throw new Error("wallet has no payment key");
      return { wallet, hash };
    };

    const alice = await makeWallet();
    const bob = await makeWallet();
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );

    const launch = await launchSettings({
      provider,
      wallet: alice.wallet,
      network,
      applyDelay: 0,
    });
    await submit(launch.built, provider);
    const settings = new ProtocolSettings({
      provider,
      wallet: alice.wallet,
      network,
      deployment: launch.deployment,
    });

    const input = { provider, network, settings: settings.ref };
    const aliceCircle = new CircleContract({ ...input, wallet: alice.wallet });
    const bobCircle = new CircleContract({ ...input, wallet: bob.wallet });

    const created = await aliceCircle.create({
      members: [alice.hash, bob.hash],
      contribution: 3_000_000n,
      collateral: 5_000_000n,
      roundLength: 600_000,
      vestLength: 86_400_000,
    });
    let circle = await aliceCircle.circleUtxo(await submit(created, provider));
    expect(circle?.output.plutusData).toBeTruthy();
    expect(decodeCircleDatum(circle!.output.plutusData!).status).toBe("funding");

    const firstDeposit = await aliceCircle.deposit(circle!, 0);
    circle = await aliceCircle.circleUtxo(await submit(firstDeposit, provider));
    expect(decodeCircleDatum(circle!.output.plutusData!).collateralPosted).toBe(1);

    const secondDeposit = await bobCircle.deposit(circle!, 1);
    circle = await bobCircle.circleUtxo(await submit(secondDeposit, provider));
    const opened = decodeCircleDatum(circle!.output.plutusData!);
    expect(opened.status).toBe("active");
    expect(opened.roundEnd).toBeGreaterThan(0);

    const pay = async (member: 0 | 1) => {
      const who = member === 0 ? aliceCircle : bobCircle;
      const contributed = await who.contribute(circle!, member);
      circle = await who.circleUtxo(await submit(contributed, provider));
    };
    await pay(0);
    await pay(1);
    expect(decodeCircleDatum(circle!.output.plutusData!).paid).toBe(3);

    const payout = await aliceCircle.payout(circle!);
    const payoutHash = await submit(payout, provider);
    const payoutUtxos = await provider.fetchUTxOs(payoutHash);
    expect(
      payoutUtxos.some((utxo) => utxo.output.address === aliceCircle.scripts.vestingAddress),
    ).toBe(true);
    circle = await aliceCircle.circleUtxo(payoutHash);
    expect(decodeCircleDatum(circle!.output.plutusData!).round).toBe(1);

    await pay(0);
    await pay(1);
    const finalPayout = await bobCircle.payout(circle!);
    const finalHash = await submit(finalPayout, provider);
    const left = await provider.fetchAddressUTxOs(aliceCircle.scripts.circleAddress);
    const unitPrefix = aliceCircle.scripts.nftPolicyId;
    expect(left.some((utxo) => utxo.output.amount.some((asset) => asset.unit.startsWith(unitPrefix)))).toBe(
      false,
    );
    expect(finalHash).toMatch(/^[0-9a-f]{64}$/);
  }, 600_000);
});
