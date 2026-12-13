import { useEffect, useMemo, useState } from "react";
import {
  BlockfrostProvider,
  BrowserWallet,
  deserializeAddress,
  type BuiltTx,
  type UTxO,
} from "@meshsdk/core";
import { CircleContract, type CircleState } from "BloomFi-off-chain";

type WalletInfo = { name: string; icon: string };
type Listed = { utxo: UTxO; state: CircleState; tokenName: string };

const network = import.meta.env.VITE_NETWORK === "preview" ? "preview" : "preprod";

function providerFromEnv(): BlockfrostProvider | null {
  const url = import.meta.env.VITE_PROVIDER_URL?.trim();
  if (url) return new BlockfrostProvider(url);
  const projectId = import.meta.env.VITE_BLOCKFROST_PROJECT_ID?.trim();
  if (projectId) return new BlockfrostProvider(projectId);
  return null;
}

function settingsFromEnv() {
  const policyId = import.meta.env.VITE_SETTINGS_POLICY_ID?.trim() ?? "";
  const tokenName = import.meta.env.VITE_SETTINGS_TOKEN_NAME?.trim() || "73657474696e6773";
  const address = import.meta.env.VITE_SETTINGS_ADDRESS?.trim() ?? "";
  if (!policyId || !address) return null;
  return { policyId, tokenName, address };
}

function ada(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function when(ms: number): string {
  if (!ms) return "not started";
  return new Date(ms).toLocaleString();
}

export function App() {
  const provider = useMemo(() => providerFromEnv(), []);
  const settings = useMemo(() => settingsFromEnv(), []);
  const [wallets, setWallets] = useState<WalletInfo[]>([]);
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [walletName, setWalletName] = useState("");
  const [myKey, setMyKey] = useState("");
  const [circles, setCircles] = useState<Listed[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [members, setMembers] = useState("");
  const [contribution, setContribution] = useState("3");
  const [collateral, setCollateral] = useState("5");
  const [roundHours, setRoundHours] = useState("24");
  const [vestDays, setVestDays] = useState("7");

  const contract = useMemo(() => {
    if (!provider || !settings || !wallet) return null;
    return new CircleContract({ provider, network, wallet, settings });
  }, [provider, settings, wallet]);

  useEffect(() => {
    setWallets(BrowserWallet.getInstalledWallets());
  }, []);

  async function connect(name: string) {
    setError("");
    try {
      const enabled = await BrowserWallet.enable(name);
      const address = await enabled.getChangeAddress();
      const hash = deserializeAddress(address).pubKeyHash ?? "";
      setWallet(enabled);
      setWalletName(name);
      setMyKey(hash);
      if (!members) setMembers(hash);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refresh(current = contract) {
    if (!current) return;
    setLoading(true);
    setError("");
    try {
      setCircles(await current.list());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (contract) void refresh(contract);
    // refresh identity changes with the contract
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contract]);

  async function run(label: string, task: () => Promise<BuiltTx>) {
    setError("");
    setStatus(label);
    try {
      const built = await task();
      await built.sign();
      await built.submit();
      setStatus(`Submitted ${built.txHash}`);
      await refresh();
    } catch (err) {
      setStatus("");
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function createCircle() {
    if (!contract) return;
    const hashes = members.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    const contributionLovelace = BigInt(Math.round(Number(contribution) * 1_000_000));
    const collateralLovelace = BigInt(Math.round(Number(collateral) * 1_000_000));
    await run("Building the circle…", () =>
      contract.create({
        members: hashes,
        contribution: contributionLovelace,
        collateral: collateralLovelace,
        roundLength: Math.round(Number(roundHours) * 60 * 60 * 1000),
        vestLength: Math.round(Number(vestDays) * 24 * 60 * 60 * 1000),
      }),
    );
  }

  return (
    <div className="wrap">
      <header className="nav">
        <div className="brand"><span className="mark" aria-hidden="true" /> BloomFi</div>
        <span>Preprod · Cardano</span>
      </header>

      <section className="hero">
        <div>
          <p className="kicker">A chama on Cardano</p>
          <h1>Save together. Get paid in turn.</h1>
          <p className="lede">
            Mobile loans in Kampala get expensive when a group cannot prove it pays each other back.
            BloomFi locks each round’s contribution. The contract pays the next member, and a missed
            round costs collateral instead of a penalty from a lender.
          </p>
        </div>
        <aside className="hero-card">
          <div className="row"><span>Members</span><strong>2 to 6, fixed order</strong></div>
          <div className="row"><span>Each round</span><strong>Everyone contributes</strong></div>
          <div className="row"><span>Payout</span><strong>Vests, then unlocks</strong></div>
          <div className="row"><span>If someone misses</span><strong>Their collateral is shared</strong></div>
        </aside>
      </section>

      <section className="steps">
        <article className="step">
          <h2>1. Post collateral</h2>
          <p>Each member locks a stake before the first round. The circle opens when the last one does.</p>
        </article>
        <article className="step">
          <h2>2. Fill the pot</h2>
          <p>Before the deadline, everyone adds the same contribution. The pot is the sum of those payments.</p>
        </article>
        <article className="step">
          <h2>3. Take your turn</h2>
          <p>The pot vests for the member whose turn it is. Finish every round and each member receives a receipt.</p>
        </article>
      </section>

      <section className="app" id="app">
        <h2>Your circle</h2>
        <p className="sub">Connect a CIP-30 wallet on {network}. Transactions are built in the browser and signed by you.</p>

        {!provider && (
          <div className="error">
            Add a preprod provider key to <code>frontend/.env</code> as <code>VITE_BLOCKFROST_PROJECT_ID</code>,
            or a Blockfrost-compatible URL as <code>VITE_PROVIDER_URL</code>. See <code>.env.example</code>.
          </div>
        )}
        {provider && !settings && (
          <div className="notice">
            The provider is set. Paste the deployed Settings policy, token name and address into
            <code> frontend/.env</code> so the app can find circles. The README lists the preprod deployment.
          </div>
        )}

        <div className="toolbar">
          {wallet ? (
            <span>Connected to {walletName}. Key <code>{myKey.slice(0, 12)}…</code></span>
          ) : wallets.length === 0 ? (
            <span>No CIP-30 wallet found in this browser.</span>
          ) : (
            <div className="wallets">
              {wallets.map((item) => (
                <button key={item.name} className="ghost" onClick={() => connect(item.name)}>
                  <img src={item.icon} alt="" /> {item.name}
                </button>
              ))}
            </div>
          )}
          {contract && (
            <button className="ghost" onClick={() => refresh()} disabled={loading}>
              {loading ? "Loading circles…" : "Refresh"}
            </button>
          )}
        </div>
        {status && <div className="notice">{status}</div>}
        {error && <div className="error">{error}</div>}

        {contract && (
          <div className="grid">
            <form className="panel" onSubmit={(event) => { event.preventDefault(); void createCircle(); }}>
              <h3>Start a circle</h3>
              <label htmlFor="members">Member key hashes, payout order</label>
              <input id="members" value={members} onChange={(e) => setMembers(e.target.value)} placeholder="paste 2 to 6 key hashes" />
              <label htmlFor="contribution">Contribution (ADA)</label>
              <input id="contribution" value={contribution} onChange={(e) => setContribution(e.target.value)} />
              <label htmlFor="collateral">Collateral (ADA)</label>
              <input id="collateral" value={collateral} onChange={(e) => setCollateral(e.target.value)} />
              <label htmlFor="hours">Hours in a round</label>
              <input id="hours" value={roundHours} onChange={(e) => setRoundHours(e.target.value)} />
              <label htmlFor="vest">Days the payout vests</label>
              <input id="vest" value={vestDays} onChange={(e) => setVestDays(e.target.value)} />
              <div className="actions">
                <button className="primary" type="submit" disabled={!wallet}>Create circle</button>
              </div>
              <p className="meta">Script <code>{contract.scripts.circleAddress}</code></p>
            </form>

            <div className="panel">
              <h3>Open circles</h3>
              {loading && circles.length === 0 && <div className="empty">Looking up the script address…</div>}
              {!loading && circles.length === 0 && (
                <div className="empty">No circle is locked at this script yet. Start one, or check the Settings address in your env.</div>
              )}
              {circles.map(({ utxo, state, tokenName }) => (
                <CircleCard
                  key={utxo.input.txHash + utxo.input.outputIndex}
                  state={state}
                  tokenName={tokenName}
                  myKey={myKey}
                  onDeposit={(index) => run("Posting collateral…", () => contract.deposit(utxo, index))}
                  onContribute={(index) => run("Adding your contribution…", () => contract.contribute(utxo, index))}
                  onPayout={() => run("Paying this round…", () => contract.payout(utxo))}
                  onDefault={() => run("Settling the missed round…", () => contract.settleDefault(utxo))}
                  onRefund={() => run("Refunding the circle…", () => contract.refund(utxo))}
                />
              ))}
            </div>
          </div>
        )}
      </section>

      <footer>
        Team Genesis · Oliseh Genesis. BloomFi holds funds in a validator. Read the threat model in the README before locking money, even on preprod.
      </footer>
    </div>
  );
}

function bit(mask: number, index: number): boolean {
  return Math.floor(mask / 2 ** index) % 2 === 1;
}

function CircleCard({
  state,
  tokenName,
  myKey,
  onDeposit,
  onContribute,
  onPayout,
  onDefault,
  onRefund,
}: {
  state: CircleState;
  tokenName: string;
  myKey: string;
  onDeposit: (index: number) => void;
  onContribute: (index: number) => void;
  onPayout: () => void;
  onDefault: () => void;
  onRefund: () => void;
}) {
  const me = state.members.indexOf(myKey);
  const allPaid = state.paid === 2 ** state.members.length - 1;
  const closed = state.status === "active" && Date.now() > state.roundEnd;
  return (
    <article className="circle">
      <h3>{state.status === "funding" ? "Gathering collateral" : `Round ${state.round + 1} of ${state.members.length}`}</h3>
      <p className="meta">
        {ada(state.contribution)} ADA contribution · {ada(state.collateral)} ADA collateral · deadline {when(state.roundEnd)}
      </p>
      <p className="meta">
        {state.members.map((hash, index) => {
          const label = hash === myKey ? "you" : `${hash.slice(0, 6)}…`;
          const flag = state.status === "funding"
            ? bit(state.collateralPosted, index) ? "posted" : "waiting"
            : bit(state.paid, index) ? "paid" : "due";
          return `${index + 1}. ${label} (${flag})`;
        }).join("  ·  ")}
      </p>
      <div className="actions">
        {state.status === "funding" && me >= 0 && !bit(state.collateralPosted, me) && (
          <button className="primary" onClick={() => onDeposit(me)}>Post collateral</button>
        )}
        {state.status === "active" && me >= 0 && !bit(state.paid, me) && !closed && (
          <button className="primary" onClick={() => onContribute(me)}>Contribute</button>
        )}
        {state.status === "active" && allPaid && <button className="primary" onClick={onPayout}>Pay this round</button>}
        {state.status === "active" && closed && !allPaid && (
          <button className="danger" onClick={onDefault}>Settle missed round</button>
        )}
        {state.status === "funding" && <button className="ghost" onClick={onRefund}>Refund</button>}
      </div>
      <p className="meta">Token <code>{tokenName.slice(0, 16)}…</code></p>
    </article>
  );
}
