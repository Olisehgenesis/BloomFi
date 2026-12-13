# BloomFi

A rotating savings circle on Cardano. Members lock the same contribution
every round. The contract pays the next person in a fixed order, and the
payout vests so it cannot be spent the same day. Someone who misses a round
loses the collateral they posted. That collateral is paid to the members who
did show up.

The circle is the chama, susu, or ROSCA that people in East Africa already
use instead of a mobile loan. The loan is fast and expensive. The circle is
slower and, when the rules are enforced, cheaper. BloomFi puts those rules
in a validator.

Team Genesis. Oliseh Genesis, GitHub [@Olisehgenesis](https://github.com/Olisehgenesis).

![BloomFi on a desktop browser](docs/landing-desktop.png)

![BloomFi on a phone-width browser](docs/landing-mobile.png)

## Why this shape

A chama fails when one person takes the pot and stops paying. The usual
answer is social pressure. That works inside one neighbourhood and nowhere
else. An eUTxO validator can do three things a group chat cannot:

- Hold the collateral until the rules say who receives it.
- Refuse a late contribution, because the transaction's whole validity
  window has to fall before the deadline.
- Pay the pot into a vesting script, so the recipient cannot empty it in the
  same transaction that releases it.

Cardano fits this because the circle is one UTxO. The datum is the round,
the bit masks of who has paid, and the terms. There is no shared account
balance to race. The NFT on that UTxO is what ties the input being spent to
the output that continues it, which is how the contract avoids paying the
same pot twice.

## Architecture

```mermaid
flowchart LR
  subgraph wallet [Member wallet]
    CIP30[CIP-30]
  end
  subgraph off [MeshJS]
    CircleTx[Circle builders]
    SettingsTx[Settings builders]
  end
  subgraph chain [Preprod or devnet]
    Settings[Settings UTxO]
    Circle[Circle UTxO]
    Vest[Linear vesting UTxO]
    Receipt[Receipt tokens]
  end
  CIP30 --> CircleTx
  CircleTx --> Settings
  CircleTx --> Circle
  Circle --> Vest
  Circle --> Receipt
  SettingsTx --> Settings
```

The circle script reads the Settings UTxO from ContractsLibrary as a
reference input. While `pause_protocol` is true, new deposits and
contributions are refused. A pause can refund everyone. It cannot name a
new recipient.

A round pot is paid to the linear vesting validator. The vesting predicates
come from `contracts-library-aiken`. This repository compiles a thin wrapper,
`linear_vesting`, and the circle script is parameterised by that script's
hash. The off-chain payout uses `vestingDatumToData` from
`@contracts-library/meshjs`, so the datum bytes match the library's type.

## Validators

| Validator | What it does |
| --- | --- |
| `circle_nft` | Mints one token per seed UTxO. The token name is the blake2b-256 of that outpoint. The token is locked at the circle script with the genesis datum, and the datum's receipt policy is the one this policy was parameterised with. |
| `circle` | The state machine: deposit, contribute, payout, default, refund. Parameterised by the Settings NFT and the vesting script hash. |
| `bloom_receipt` | Mints one receipt per member, and only in the transaction that burns the circle NFT on the final round. |
| `linear_vesting` | Dispatches Claim and Cancel to ContractsLibrary's linear vesting checks. |

The full transition rules are in [spec/bloom.md](spec/bloom.md). The short version:

- Two to six distinct members. A key signs. A script credential must withdraw from its own stake address, using `contracts_library/authorization.is_authorized`.
- Collateral and the round contribution are fixed at creation. The pot is at least 5 ADA, so the vesting output can stand on its own.
- Lovelace at the circle UTxO equals what the datum accounts for, plus any extra that was sent on top. The extra stays with the UTxO and is paid to member 0 when the circle ends, so a donation cannot brick it and cannot be redirected.
- A contribution is valid only when the whole validity interval is before `round_end`. A default is valid only when the interval is entirely after it.
- On a middle round the NFT stays, the paid mask clears, and the next deadline is the validity upper bound plus `round_length`, with at most ten minutes of slack. On the last round the NFT is burned, collateral comes home, and receipts are minted.

## Threat model

These are the failures the validators are written against, and the ones they do not close.

**Double satisfaction.** Each circle UTxO holds exactly one non-ada token. A continuation must be the single output that holds that same token, at the same address, with an inline datum and no reference script. A terminal action must burn it and leave no output holding it. Two circles in one transaction cannot share an output.

**Datum.** Terms (members, amounts, durations, receipt policy) are copied forward. Status, masks, round, and deadline change only in the way the redeemer allows. The opening datum is checked by the minting policy: funding, round zero, both masks empty, deadline zero.

**Value.** The script checks the lovelace it keeps and the lovelace it pays, not "at least this much somewhere". A payout that keeps too much, or a refund that pays the wrong address, fails. Integer division dust on a default is paid to one determined member, not dropped.

**Signers.** Deposit and contribute require the member's credential. Payout, default, and refund do not, so a member who goes offline cannot freeze the pot. Outputs still have to pay the people the datum names.

**Time.** Deadlines use the validity interval, not a clock inside the script. A contribution cannot be included late by giving the transaction an open-ended upper bound.

**Mint uniqueness.** The seed UTxO can be spent once, and the token name commits to it. Burning that token is a quantity of minus one of that name and nothing else under the policy in that transaction.

**Pause.** The Settings admin can stop new money coming in, and can refund an active circle to the members. The admin cannot point the funds at themselves. If the Settings UTxO is missing, spends fail closed. That is a liveness dependency on the Settings admin, not a theft path. It is worth knowing before mainnet.

**Vesting.** The beneficiary and the locker are the member whose turn it is. The vest lasts exactly `vest_length`. It cannot start before the transaction's lower bound, and it cannot start more than ten minutes after that bound, so a third party submitting the payout cannot lock the pot for a year. The library's own warning still applies: only assets listed in the vesting bundle are protected. The circle lists the pot and nothing else, and the output holds only that lovelace.

**Receipts are transferable.** The token name is the member's credential, and the mint is checked, but nothing stops the holder from sending the token away. A wallet balance of receipts is evidence, not a soulbound score. A later version should lock the receipt.

**What a user still has to read.** The member list and the amounts are chosen by whoever creates the circle. The contract enforces those terms. It does not decide that the terms were fair. The app shows them before anyone posts collateral.

## How to run

The project was generated with cardano-init (`--contracts-library`, Aiken, MeshJS, Yaci DevKit). `just build` and `just test` are the commands that matter. `just test` starts a devnet, runs the gift-card Settings flow that cardano-init generated, and runs a two-member Bloom circle through both rounds.

Dependencies the doctor asks for:

- Aiken v1.1.24 (`aikup install v1.1.24`)
- Node.js 22
- just 1.46 or newer (the colour helpers in the Justfile need a current just)
- Docker, and `npm install -g @bloxbean/yaci-devkit@0.12`

```bash
just build
just test
```

The frontend talks to preprod. Copy the env file, put in a Blockfrost preprod project id or a Blockfrost-compatible URL such as Demeter, and the Settings instance you deployed:

```bash
cp frontend/.env.example frontend/.env
just frontend
```

`just frontend` builds the contracts and serves the app on port 5173. With no wallet installed it explains that. With no provider key it says which variable is missing. With both, it lists circles at the script and can create one, post collateral, contribute, pay a round, settle a miss, or refund.

## Preprod

The vesting validator has no parameters, so its address is fixed by the compiled code:

| | |
| --- | --- |
| Vesting script hash | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |
| Vesting address | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |

The circle script, the NFT policy, and the receipt policy are parameterised by a Settings instance. Settings itself is parameterised by the UTxO that mints it. Those addresses exist once that transaction is on preprod.

They are not on preprod yet. The public faucet API at `https://faucet.preprod.world.dev.cardano.org/send-money/<address>` answered `FaucetWebErrorInvalidApiKey` and did not send tADA. No transaction hash is listed here because none was submitted. The wallet that needs preprod tADA is:

`addr_test1vr3j7m6yndvvxfcfkl4smds4a4sm7etjksz8nf7tgauntegmw8c3c`

The signing key for that address was generated in this environment and is not in the repository.

The devnet end-to-end test does submit the circle transactions, on a Yaci DevKit chain, including both rounds of a two-member circle. That is what `just test` runs.

## What cardano-init and ContractsLibrary provided

`cardano-init` generated this repository: the Justfile, the Aiken and MeshJS wiring, the blueprint seam, the Yaci devnet test, and the gift-card example gated by Settings. That example is still here and still tested. BloomFi is built beside it, in the same shape.

From ContractsLibrary, the on-chain code uses:

- `contracts_library/authorization.is_authorized` for member credentials
- `contracts_library/settings` to read `pause_protocol`
- `contracts_library/vesting/linear` for the vesting schedule, via the wrapper in `on-chain/validators/linear_vesting.ak`

The off-chain Settings flow uses `@contracts-library/meshjs` (`launchSettings`, propose, apply). Payout datums use `vestingDatumToData` from the same package. Those packages are Apache-2.0. The Bloom validators, the circle transaction builder, and the frontend are the work for this hackathon.

## Layout

```
on-chain/validators/circle.ak          circle, NFT, receipts, and their tests
on-chain/validators/linear_vesting.ak  vesting wrapper
on-chain/lib/bloom.ak                  shared accounting
off-chain/src/circle.ts                MeshJS builders
off-chain/src/circle.integration.test.ts
frontend/                              preprod UI
spec/bloom.md                          the state machine
docs/                                  screenshots and the pitch
```

## Pitch

[docs/BloomFi-pitch.pdf](docs/BloomFi-pitch.pdf) is the one-page business note: the problem, the fee, who it is for, and what is not built yet.
