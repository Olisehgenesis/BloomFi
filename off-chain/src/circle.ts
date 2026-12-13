import {
  applyCborEncoding,
  applyParamsToScript,
  core,
  deserializeDatum,
  guard,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mint,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  validity,
  type BuiltTx,
  type Data,
  type NetworkInput,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  vestingDatumToData,
  type Credential,
  type VestingDatum,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  findSettingsUtxo,
  findValidator,
  LANGUAGE_VERSION,
  type Blueprint,
  type GiftCardProvider,
  type SettingsRef,
} from "./contract.js";
import { chainTime } from "./settings.js";

// Off-chain half of the Bloom circle. The vesting datum encoder comes from
// @contracts-library/meshjs so the payout output matches the library's
// VestingDatum. The script it is paid to is the copy compiled in this
// project (validators/linear_vesting.ak), which is what the circle script
// was parameterised with.

export const ANCHOR_LOVELACE = 2_000_000n;
export const MIN_POT = 5_000_000n;
/** Matches `max_validity_width` on chain. Transactions use a shorter window. */
export const VALIDITY_WIDTH_MS = 120_000;

const MAX_MEMBERS = 6;

export type CircleTerms = {
  /** Payment key hashes, payout order. Two to six, all different. */
  members: string[];
  contribution: bigint;
  collateral: bigint;
  /** Milliseconds. */
  roundLength: number;
  /** Milliseconds the pot stays in linear vesting. */
  vestLength: number;
};

export type CircleState = {
  members: string[];
  contribution: bigint;
  collateral: bigint;
  roundLength: number;
  vestLength: number;
  reputationPolicy: string;
  round: number;
  paid: number;
  collateralPosted: number;
  roundEnd: number;
  status: "funding" | "active";
};

export type CircleScripts = {
  nftScript: string;
  nftPolicyId: string;
  circleScript: string;
  circleHash: string;
  circleAddress: string;
  receiptScript: string;
  receiptPolicyId: string;
  vestingScript: string;
  vestingHash: string;
  vestingAddress: string;
};

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function asInt(value: PlutusJson | undefined, label: string): bigint {
  if (value?.int === undefined) throw new Error(`Circle datum field ${label} is not an integer`);
  return BigInt(value.int);
}

function asBytes(value: PlutusJson | undefined, label: string): string {
  if (typeof value?.bytes !== "string") {
    throw new Error(`Circle datum field ${label} is not bytes`);
  }
  return value.bytes;
}

/** 32-byte asset name, the same bytes `circle_token_name` hashes on chain. */
export function circleTokenName(txHash: string, outputIndex: number): string {
  const tx = hexToBytes(txHash);
  const body = new Uint8Array(tx.length + 2);
  body.set(tx, 0);
  body[tx.length] = (outputIndex >> 8) & 0xff;
  body[tx.length + 1] = outputIndex & 0xff;
  const digest = core.blake2b.hash(body, 32);
  if (typeof digest !== "string" || digest.length !== 64) {
    throw new Error("blake2b-256 did not return a 32-byte hex digest");
  }
  return digest;
}

export function receiptTokenName(paymentKeyHash: string): string {
  return `00${paymentKeyHash}`;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function networkIdOf(network: NetworkInput): 0 | 1 {
  // Preprod, preview and the devnet are testnet id 0. Mainnet is 1.
  if (typeof network === "string") return network === "mainnet" ? 1 : 0;
  return network.networkId === 1 ? 1 : 0;
}

function enterpriseKey(networkId: 0 | 1, paymentKeyHash: string): string {
  return core
    .buildEnterpriseAddress(networkId, paymentKeyHash, core.CredentialType.KeyHash)
    .toAddress()
    .toBech32();
}

function enterpriseScript(networkId: 0 | 1, scriptHash: string): string {
  return core
    .buildEnterpriseAddress(networkId, scriptHash, core.CredentialType.ScriptHash)
    .toAddress()
    .toBech32();
}

function pow2(n: number): number {
  return 2 ** n;
}

function hasBit(mask: number, index: number): boolean {
  return Math.floor(mask / pow2(index)) % 2 === 1;
}

function popcount(mask: number, n: number): number {
  let count = 0;
  for (let i = 0; i < n; i++) if (hasBit(mask, i)) count++;
  return count;
}

function fullMask(n: number): number {
  return pow2(n) - 1;
}

/** Lovelace the datum accounts for, before donations sitting on the UTxO. */
export function obligationsOf(state: CircleState): bigint {
  const n = state.members.length;
  return (
    ANCHOR_LOVELACE +
    state.collateral * BigInt(popcount(state.collateralPosted, n)) +
    state.contribution * BigInt(popcount(state.paid, n))
  );
}

export type TerminalKind = "funding" | "pause" | "default" | "collateral";

function dustRecipient(state: CircleState): number {
  if (hasBit(state.paid, state.round)) return state.round;
  for (let i = 0; i < state.members.length; i++) if (hasBit(state.paid, i)) return i;
  return 0;
}

/** What member `index` is paid when the circle ends. Mirrors `terminal_amount`. */
export function terminalAmount(state: CircleState, index: number, extra: bigint, kind: TerminalKind): bigint {
  const n = state.members.length;
  const paidCount = popcount(state.paid, n);
  const posted = hasBit(state.collateralPosted, index);
  if (kind === "funding") {
    const base = posted ? state.collateral : 0n;
    return index === 0 ? base + ANCHOR_LOVELACE + extra : base;
  }
  if (kind === "pause") {
    const contrib = hasBit(state.paid, index) ? state.contribution : 0n;
    const anchor = index === 0 ? ANCHOR_LOVELACE + extra : 0n;
    return state.collateral + contrib + anchor;
  }
  if (kind === "collateral") {
    const bonus = index === state.round ? ANCHOR_LOVELACE + extra : 0n;
    return state.collateral + bonus;
  }
  if (paidCount === 0) {
    return index === 0 ? state.collateral + ANCHOR_LOVELACE + extra : state.collateral;
  }
  if (!hasBit(state.paid, index)) return 0n;
  const slash = state.collateral * BigInt(n - paidCount);
  const share = slash / BigInt(paidCount);
  const dust = slash - share * BigInt(paidCount);
  const bonus = index === dustRecipient(state) ? dust + ANCHOR_LOVELACE + extra : 0n;
  return state.contribution + state.collateral + share + bonus;
}

export function circleDatumData(state: CircleState): Data {
  return mConStr0([
    state.members.map((hash) => mConStr0([hash])),
    state.contribution,
    state.collateral,
    state.roundLength,
    state.vestLength,
    state.reputationPolicy,
    state.round,
    state.paid,
    state.collateralPosted,
    state.roundEnd,
    state.status === "funding" ? mConStr0([]) : mConStr1([]),
  ]);
}

export function decodeCircleDatum(plutusData: string): CircleState {
  const json = deserializeDatum<PlutusJson>(plutusData);
  const fields = json.fields ?? [];
  const members = (fields[0]?.list ?? []).map((item) => {
    if (constrIndex(item) !== 0) {
      throw new Error("This client only displays key credentials");
    }
    return asBytes(item?.fields?.[0], "member");
  });
  const statusIx = constrIndex(fields[10]);
  if (statusIx !== 0 && statusIx !== 1) throw new Error("Circle status is not Funding or Active");
  return {
    members,
    contribution: asInt(fields[1], "contribution"),
    collateral: asInt(fields[2], "collateral"),
    roundLength: Number(asInt(fields[3], "roundLength")),
    vestLength: Number(asInt(fields[4], "vestLength")),
    reputationPolicy: asBytes(fields[5], "reputationPolicy"),
    round: Number(asInt(fields[6], "round")),
    paid: Number(asInt(fields[7], "paid")),
    collateralPosted: Number(asInt(fields[8], "collateralPosted")),
    roundEnd: Number(asInt(fields[9], "roundEnd")),
    status: statusIx === 0 ? "funding" : "active",
  };
}

function lovelaceOf(utxo: UTxO): bigint {
  const coin = utxo.output.amount.find((asset) => asset.unit === "lovelace");
  return BigInt(coin?.quantity ?? "0");
}

function keyCredential(hash: string): Credential {
  return { kind: "key", hash };
}

export type CircleContractInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
};

export class CircleContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly networkId: 0 | 1;
  private readonly builder: TxBuilder;
  readonly scripts: CircleScripts;

  constructor(input: CircleContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.networkId = networkIdOf(input.network);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.scripts = deriveScripts(input.settings, this.networkId);
  }

  /** The circle UTxO produced by a transaction, if it carries the circle NFT. */
  async circleUtxo(txHash: string): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchUTxOs(txHash);
    const unit = this.scripts.nftPolicyId + circleTokenFromUtxos(utxos, this.scripts.nftPolicyId);
    return utxos.find((utxo) => utxo.output.amount.some((asset) => asset.unit === unit));
  }

  /** Every circle currently locked at the script, decoded. */
  async list(): Promise<{ utxo: UTxO; state: CircleState; tokenName: string }[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scripts.circleAddress);
    const found: { utxo: UTxO; state: CircleState; tokenName: string }[] = [];
    for (const utxo of utxos) {
      const token = utxo.output.amount.find(
        (asset) => asset.unit.startsWith(this.scripts.nftPolicyId) && asset.unit.length === 120,
      );
      if (!token || !utxo.output.plutusData) continue;
      found.push({
        utxo,
        state: decodeCircleDatum(utxo.output.plutusData),
        tokenName: token.unit.slice(56),
      });
    }
    return found;
  }

  /**
   * Mint the circle NFT and lock the anchor lovelace at the script.
   * `terms.members` is the payout order. Collateral is posted afterwards,
   * one signed deposit per member.
   */
  async create(terms: CircleTerms): Promise<BuiltTx> {
    assertTerms(terms);
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (!seed) throw new Error("The wallet has no UTxO to use as the circle seed");
    const tokenName = circleTokenName(seed.txHash, seed.outputIndex);
    const state: CircleState = {
      members: terms.members,
      contribution: terms.contribution,
      collateral: terms.collateral,
      roundLength: terms.roundLength,
      vestLength: terms.vestLength,
      reputationPolicy: this.scripts.receiptPolicyId,
      round: 0,
      paid: 0,
      collateralPosted: 0,
      roundEnd: 0,
      status: "funding",
    };
    const unit = this.scripts.nftPolicyId + tokenName;
    return this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: this.scripts.nftScript, version: LANGUAGE_VERSION },
          redeemer: {
            data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]),
          },
          assets: { [tokenName]: 1n },
        }),
        output({
          address: this.scripts.circleAddress,
          value: { lovelace: ANCHOR_LOVELACE, [unit]: 1n },
          datum: { type: "inline", data: circleDatumData(state) },
          label: "circle",
        }),
      ],
      { payer: this.wallet },
    );
  }

  /** Post this member's collateral. The last deposit opens the first round. */
  async deposit(circleUtxo: UTxO, member: number): Promise<BuiltTx> {
    return this.step(circleUtxo, member, "deposit");
  }

  /** Add this round's contribution. The transaction expires before the deadline. */
  async contribute(circleUtxo: UTxO, member: number): Promise<BuiltTx> {
    return this.step(circleUtxo, member, "contribute");
  }

  /** Pay the pot into vesting once everyone has contributed. */
  async payout(circleUtxo: UTxO): Promise<BuiltTx> {
    return this.step(circleUtxo, 0, "payout");
  }

  /** After the deadline, slash members who missed the round and close. */
  async settleDefault(circleUtxo: UTxO): Promise<BuiltTx> {
    return this.step(circleUtxo, 0, "default");
  }

  /** Return funds while the circle is still funding, or while the protocol is paused. */
  async refund(circleUtxo: UTxO): Promise<BuiltTx> {
    return this.step(circleUtxo, 0, "refund");
  }

  private async step(
    circleUtxo: UTxO,
    member: number,
    action: "deposit" | "contribute" | "payout" | "default" | "refund",
  ): Promise<BuiltTx> {
    if (!circleUtxo.output.plutusData) throw new Error("Circle UTxO has no datum");
    const state = decodeCircleDatum(circleUtxo.output.plutusData);
    const tokenName = tokenNameOf(circleUtxo, this.scripts.nftPolicyId);
    const unit = this.scripts.nftPolicyId + tokenName;
    const held = lovelaceOf(circleUtxo);
    const extra = held - obligationsOf(state);
    if (extra < 0n) throw new Error("Circle UTxO holds less than its datum accounts for");

    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) {
      throw new Error(`Settings UTxO not found at ${this.settings.address}`);
    }

    // Start slightly before the tip so the lower bound is already valid, and
    // keep the window inside the on-chain limit of ten minutes.
    const tip = await chainTime(this.provider);
    const from = tip - 20_000;
    const until = tip + 100_000;
    const parts: object[] = [
      spend.plutus({
        utxo: circleUtxo,
        script: { code: this.scripts.circleScript, version: LANGUAGE_VERSION },
        redeemer: { data: redeemer(action, member) },
        label: "circle",
      }),
      referenceInput({ utxo: settingsUtxo, label: "settings" }),
    ];

    if (action === "deposit" || action === "contribute") {
      const hash = state.members[member];
      if (!hash) throw new Error(`Member ${member} is not in this circle`);
      parts.push(guard.pubKey({ keyHash: hash }));
    }

    if (action === "contribute") {
      if (tip >= state.roundEnd) {
        throw new Error("This round is already closed. Wait for a default, or the next payout.");
      }
      const contributeUntil = Math.min(until, state.roundEnd - 1);
      if (contributeUntil <= from) {
        throw new Error("This round closes too soon to submit a contribution.");
      }
      parts.push(validity({ from, until: contributeUntil }));
    } else if (action === "default") {
      parts.push(validity({ from: state.roundEnd + 1, until: state.roundEnd + 1 + VALIDITY_WIDTH_MS }));
    } else {
      parts.push(validity({ from, until }));
    }

    if (action === "deposit") {
      const posted = state.collateralPosted + (hasBit(state.collateralPosted, member) ? 0 : pow2(member));
      const opens = posted === fullMask(state.members.length);
      const next: CircleState = {
        ...state,
        collateralPosted: posted,
        status: opens ? "active" : "funding",
        // The chain sets round_end from the validity upper bound. The datum we
        // write has to be that value. Mesh's script interval ends at `until`.
        roundEnd: opens ? until + state.roundLength : 0,
      };
      parts.push(continuation(this.scripts.circleAddress, unit, obligationsOf(next) + extra, next));
    } else if (action === "contribute") {
      const next: CircleState = { ...state, paid: state.paid + pow2(member) };
      parts.push(continuation(this.scripts.circleAddress, unit, obligationsOf(next) + extra, next));
    } else if (action === "payout") {
      const pot = state.contribution * BigInt(state.members.length);
      const beneficiary = state.members[state.round];
      if (!beneficiary) throw new Error("Payout round is out of range");
      parts.push(
        output({
          address: this.scripts.vestingAddress,
          value: { lovelace: pot },
          datum: {
            type: "inline",
            data: vestingDatumToData(vestingFor(beneficiary, pot, until, state.vestLength)),
          },
          label: "vest",
        }),
      );
      const last = state.round + 1 === state.members.length;
      if (last) {
        parts.push(
          mint.plutus({
            script: { code: this.scripts.nftScript, version: LANGUAGE_VERSION },
            redeemer: { data: mConStr1([tokenName]) },
            assets: { [tokenName]: -1n },
          }),
          mint.plutus({
            script: { code: this.scripts.receiptScript, version: LANGUAGE_VERSION },
            redeemer: { data: mConStr0([]) },
            assets: Object.fromEntries(state.members.map((hash) => [receiptTokenName(hash), 1n])),
          }),
        );
        pushPayments(parts, state, extra, "collateral", this.networkId);
      } else {
        const next: CircleState = {
          ...state,
          round: state.round + 1,
          paid: 0,
          roundEnd: until + state.roundLength,
        };
        parts.push(continuation(this.scripts.circleAddress, unit, obligationsOf(next) + extra, next));
      }
    } else if (action === "default") {
      parts.push(burn(this.scripts.nftScript, tokenName));
      pushPayments(parts, state, extra, "default", this.networkId);
    } else {
      parts.push(burn(this.scripts.nftScript, tokenName));
      const kind: TerminalKind = state.status === "funding" ? "funding" : "pause";
      pushPayments(parts, state, extra, kind, this.networkId);
    }

    return this.builder.build(parts as Parameters<TxBuilder["build"]>[0], { payer: this.wallet });
  }
}

function continuation(address: string, unit: string, lovelace: bigint, state: CircleState) {
  return output({
    address,
    value: { lovelace, [unit]: 1n },
    datum: { type: "inline", data: circleDatumData(state) },
    label: "circle",
  });
}

function burn(script: string, tokenName: string) {
  return mint.plutus({
    script: { code: script, version: LANGUAGE_VERSION },
    redeemer: { data: mConStr1([tokenName]) },
    assets: { [tokenName]: -1n },
  });
}

function pushPayments(
  parts: object[],
  state: CircleState,
  extra: bigint,
  kind: TerminalKind,
  networkId: 0 | 1,
) {
  state.members.forEach((hash, index) => {
    const amount = terminalAmount(state, index, extra, kind);
    if (amount === 0n) return;
    parts.push(
      output({
        address: enterpriseKey(networkId, hash),
        value: { lovelace: amount },
        label: `member-${index}`,
      }),
    );
  });
}

function redeemer(action: "deposit" | "contribute" | "payout" | "default" | "refund", member: number): Data {
  if (action === "deposit") return mConStr0([member]);
  if (action === "contribute") return mConStr1([member]);
  if (action === "payout") return mConStr2([]);
  if (action === "default") return mConStr3([]);
  return mConStr(4, []);
}

function vestingFor(beneficiary: string, pot: bigint, start: number, vestLength: number): VestingDatum {
  return {
    beneficiary: keyCredential(beneficiary),
    locker: keyCredential(beneficiary),
    vesting: [{ policyId: "", assetName: "", total: pot }],
    startTime: start,
    endTime: start + vestLength,
    recoveryTime: start + vestLength + 1,
  };
}

function tokenNameOf(utxo: UTxO, policyId: string): string {
  const token = utxo.output.amount.find((asset) => asset.unit.startsWith(policyId));
  if (!token) throw new Error("Circle UTxO does not hold the circle NFT");
  return token.unit.slice(policyId.length);
}

function circleTokenFromUtxos(utxos: UTxO[], policyId: string): string {
  for (const utxo of utxos) {
    const token = utxo.output.amount.find((asset) => asset.unit.startsWith(policyId));
    if (token) return token.unit.slice(policyId.length);
  }
  return "";
}

function assertTerms(terms: CircleTerms): void {
  const n = terms.members.length;
  if (n < 2 || n > MAX_MEMBERS) throw new Error("A circle needs between 2 and 6 members");
  if (new Set(terms.members).size !== n) throw new Error("Member key hashes must be unique");
  for (const hash of terms.members) {
    if (!/^[0-9a-f]{56}$/.test(hash)) throw new Error("Each member must be a 28-byte key hash");
  }
  if (terms.contribution <= 0n || terms.collateral <= 0n) {
    throw new Error("Contribution and collateral must be positive");
  }
  if (terms.contribution * BigInt(n) < MIN_POT) {
    throw new Error("The round pot must be at least 5 ADA so it can be vested");
  }
  if (terms.roundLength <= 0 || terms.vestLength <= 0) {
    throw new Error("Round length and vest length must be positive");
  }
}

function validators(blueprint: Blueprint) {
  return {
    circle: findValidator(blueprint, "circle.spend"),
    nft: findValidator(blueprint, "circle_nft.mint"),
    receipt: findValidator(blueprint, "bloom_receipt.mint"),
    vesting: findValidator(blueprint, "linear_vesting.spend"),
  };
}

export function deriveScripts(settings: SettingsRef, networkId: 0 | 1): CircleScripts {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint was bundled. Build the on-chain component, then the off-chain one.");
  }
  const code = validators(bundledBlueprint);
  const vestingScript = applyCborEncoding(code.vesting);
  const vestingHash = resolveScriptHash(vestingScript, LANGUAGE_VERSION);
  const circleScript = applyParamsToScript(code.circle, [
    settings.policyId,
    settings.tokenName,
    vestingHash,
  ]);
  const circleHash = resolveScriptHash(circleScript, LANGUAGE_VERSION);
  const receiptScript = applyParamsToScript(code.receipt, [circleHash]);
  const receiptPolicyId = resolveScriptHash(receiptScript, LANGUAGE_VERSION);
  const nftScript = applyParamsToScript(code.nft, [circleHash, receiptPolicyId]);
  const nftPolicyId = resolveScriptHash(nftScript, LANGUAGE_VERSION);
  return {
    nftScript,
    nftPolicyId,
    circleScript,
    circleHash,
    circleAddress: enterpriseScript(networkId, circleHash),
    receiptScript,
    receiptPolicyId,
    vestingScript,
    vestingHash,
    vestingAddress: enterpriseScript(networkId, vestingHash),
  };
}
