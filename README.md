# Decentral V3 on Solana

Two Anchor programs that port `src/DecentralDeposit.sol` and `src/DecentralPayout.sol`. They keep the same model: no custody, no owner, no setters, a fixed token allowlist, and events that carry the position `ref`, which the backend reconciles one to one. The source has no code comments, by owner rule. This file carries the reasons.

On mainnet only `decentral_deposit` is deployed. Solana yield and principal are paid from the Squads yield and principal vaults with plain token transfers built from a CSV (owner decision, 2026-12-03), so the payout guarantees below (per-payment `ref`, batch replay guard, `PaymentFailed`, guardian pause) do not apply to Solana payouts; the backend reconciles those transfers itself. `decentral_payout` stays here with its tests.

| Program | Mirrors | Local program id |
|---|---|---|
| `programs/decentral_deposit` | `DecentralDeposit` | `BzpeMWKroT3c1Vwib18pWXyBA3D6X89YuRygAvoh8nck` |
| `programs/decentral_payout` | `DecentralPayout` | `6sGvAYAE89LVURLHZ8K181mpd7pjXsKhWWoKzS72Srey` |

The local program ids come from keypairs in `target/deploy/`, which git ignores. Mainnet uses fresh keypairs (see `DEPLOY.md`).

## Toolchain

| Tool | Version | Pinned in |
|---|---|---|
| Agave (Solana CLI, `cargo-build-sbf`, `solana-test-validator`) | 4.4.1 | `Anchor.toml` `[toolchain] solana_version` |
| Anchor (CLI and crates, via avm) | 1.2.2 | `Anchor.toml` `[toolchain] anchor_version`, `=1.2.2` in each `Cargo.toml` |
| Rust host toolchain (tests, IDL build) | 1.100.0 | `rust-toolchain.toml` |
| SBF toolchain | platform-tools shipped with Agave 4.4.1 | Agave version |
| LiteSVM | 0.15.0 (`Cargo.lock` pins its dependency graph) | `tests/Cargo.toml` |
| Squads SDK (`@sqds/multisig`) | 2.1.4 | `squads/package.json` |
| solana-verify | 0.5.2, image `solanafoundation/solana-verifiable-build:4.3.0` (newest on Docker Hub) | `DEPLOY.md` |

Agave 4.4.1 is what the anza `stable` channel installed on 2026-11-26; 2.x is no longer the stable line. Anchor 1.2.2 builds against it. The SBF crates use the `solana-v3` cohort, which is the Anchor 1.2 default.

```bash
export PATH="$HOME/.cargo/bin:$HOME/.avm/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
anchor build                                   # programs + IDL (post-build hook renames r#ref -> ref)
cargo test -p decentral_tests -- --test-threads=4   # LiteSVM suite
cd squads && npm ci && npm test                # Squads v4 cloned from mainnet on solana-test-validator (needs mainnet RPC to clone)
```

## Mapping from EVM

| EVM | Solana |
|---|---|
| `constructor(...)` | `initialize(...)`. Only the program's upgrade authority can call it (checked against the ProgramData account), and only once (the `["config"]` PDA is created with `init`). After `set-upgrade-authority --final`, nobody can call it. |
| `immutable` addresses, no proxy, no owner | The config PDA has no setter. The program becomes immutable when the upgrade authority is removed (`--final`), which is the last deploy step. |
| Gnosis Safe | Squads v4 vault PDA. A vault transaction signs by `invoke_signed`, so `Signer<'info>` plays the role of `msg.sender == SAFE`. |
| `token` argument | `mint` account. It must deserialize as a classic SPL Token mint, so Token-2022 mints (transfer fee, transfer hook) never pass. |
| `transferFrom(LP -> TREASURY)` | `transfer_checked` from the LP's token account (owner must be the signer) to the treasury vault's canonical ATA for that mint. |
| `transferFrom(SAFE -> LP)` | `transfer_checked` from the signing vault's token account to each LP's canonical ATA. |
| `executedBatch[batchId]` | A `["batch", batch_id]` PDA owned by the payout program. It exists only after a successful execution. |
| `emit` | `emit_cpi!`. The event is the data of a self-CPI signed by the `["__event_authority"]` PDA. |

## Events (the backend's API)

Field names match the EVM ABI, with `token` renamed to `mint`. Anchor clients camel-case them (`batch_id` becomes `batchId`).

| Event | Fields |
|---|---|
| `Deposit` | `lp`, `mint`, `amount: u64`, `ref: [u8; 32]` |
| `TokenAllowed` (deposit) | `mint`, `min: u64` |
| `TokenAllowed` (payout) | `mint` |
| `YieldPaid`, `PrincipalPaid`, `PaymentFailed` | `lp`, `mint`, `amount: u64`, `ref: [u8; 32]` |
| `BatchExecuted` | `batch_id: [u8; 32]`, `safe`, `mint`, `items`, `paid`, `failed`, `total` (all `u64`) |
| `PausedSet` | `paused` |

`ref` is a Rust keyword, so the source writes `r#ref`. Anchor 1.2.2 copies that raw identifier into the IDL. The `post-build` hook in `Anchor.toml` rewrites it to `ref` in `target/idl` and `target/types`. Borsh encoding is positional, so the rename cannot change the wire format.

How to index: take only successful transactions (`meta.err == null`, at confirmed or finalized commitment). A failed transaction keeps its inner instructions, so it can still carry a decodable `Deposit` or `YieldPaid` whose transfer was rolled back; on EVM a reverted transaction has no logs, so this filter has no EVM counterpart. Then read the transaction's inner instructions, keep the ones whose program id is the Decentral program and whose data starts with the Anchor event tag `e445a52e51cb9a1d`, then decode the rest with the IDL event coder (`squads/local.ts` `events()` does this; its callers only pass successful transactions). Only the program can sign for its event-authority PDA, so another program cannot forge these. Do not index program logs: the runtime truncates them at 10 KB, and a 30-item batch gets close to that.

## Behavior that differs from EVM, and why

1. **Failure tolerance is a pre-check, not a try/catch (DUX-297).** On Solana a failed CPI aborts the whole transaction, so the program cannot call the token program and catch the failure. Before each transfer it checks what SPL Token would check: that the recipient account exists, is owned by the Token program, deserializes as an initialized account for this mint, is owned by `payment.lp`, is not frozen, and would not overflow, and that the vault has enough balance left, counting items already paid in this batch. If any check fails, it emits `PaymentFailed` and moves on. `transfer_checked` has no other failure mode for a classic SPL mint, so a paid event always means tokens moved, and a failed item never aborts the batch. A frozen account is the Solana equivalent of a USDC/USDT blacklist. A frozen source vault fails every item, just as an EVM Safe without balance or allowance would.
2. **The recipient is the LP's canonical ATA, and a missing ATA is a failed item.** EVM can pay any address. SPL needs a token account that already exists. The program requires `remaining_accounts[i] == ATA(payment.lp, mint)` and that it is writable; otherwise the batch reverts with `InvalidRecipient`, because that is a batch-building error, like `ZeroRef`. If the ATA does not exist, was closed, or had its owner changed, the item fails with `PaymentFailed`. The program never creates ATAs, because that would spend vault SOL on rent. The backend can prepend `createAssociatedTokenAccountIdempotent` instructions, paid by the executing member, in the same execution transaction, or retry the item in a later batch.
3. **Deposits go to the canonical treasury ATA, and the treasury must create it.** `treasury_token` must be `ATA(config.treasury, mint)`, still owned by the treasury, with the right mint. This is the Solana version of "the destination is immutable", and it blocks redirection even if a token account owner was changed with `SetAuthority`. If the ATA is missing, the deposit fails (`AccountNotInitialized`) and no funds move. Ops creates both treasury ATAs before opening deposits (`DEPLOY.md`).
4. **The batch marker costs rent, and the vault pays it.** Each executed batch leaves an 8-byte account, about 0.00069 SOL at current mainnet rent (`solana rent 8`). The program never closes it, because closing it would reopen replay. The signing vault pays this rent, so the yield and principal vaults must hold SOL. If someone sends lamports to the PDA in advance to block it, execution still works: the program then uses transfer, allocate and assign instead of create (tested).
5. **Errors carry no arguments.** Anchor custom errors are codes only (6000 + index in each `#[error_code]` enum). `BelowMinDeposit(amount, min)`, `TokenNotAllowed(token)`, `ZeroMin(token)`, `DuplicateToken(token)` and `BatchAlreadyExecuted(batchId)` keep their names but lose their arguments. Account validation runs before the handler, so a malformed account fails before argument checks such as `paused` and the allowlist.
6. **Some constructor rules are new or dropped.** `LengthMismatch` cannot happen, because tokens and minimums are one `Vec<{mint, min}>`. The token list cannot be empty and is capped at 8, because the config account has a fixed size. Payout also rejects `guardian ∈ {yield, principal}` (audit DCTRL-08). The EVM version only documents that rule.
7. **`TokenNotContract` becomes an account type check.** A non-mint account in `mint` fails with `AccountOwnedByWrongProgram`. The token program is pinned (`Program<Token>`), so no-op, lying, fee-on-transfer, return-bomb and reentrant tokens (audit DCTRL-01/02/03/05) cannot be expressed. SPL Token makes no callback, and the runtime forbids reentering a program that is already on the stack.
8. **Amounts are `u64`.** SPL balances are `u64`, which caps one deposit at about 18.4 trillion units of a 6-decimal token.
9. **Stray tokens are still stuck (DCTRL-07).** Anyone can create an ATA owned by a config PDA and send tokens to it. No instruction can move them, as on EVM (`poc_direct_transfer_is_permanently_stuck`).
10. **Only the token owner can deposit.** `lp_token` must be owned by the signer, so a delegate cannot deposit from someone else's account. This matches `transferFrom(msg.sender, ...)`.
11. **Events survive in failed transactions.** A self-CPI event is part of the instruction trace, and a failed transaction keeps its trace, so `Deposit`, `YieldPaid`, `PrincipalPaid` and `BatchExecuted` can appear in a transaction whose transfers were rolled back. The indexer must drop every transaction with `meta.err` set (see How to index).

## Max payments per transaction

Measured by `tests/tests/capacity.rs` (LiteSVM) and the last test in `squads/squads.test.ts` (validator plus Squads). Every item is paid; that is the worst case, because each paid item costs two instruction-trace entries (transfer and event CPI) and a failed item costs one.

| Path | Max items | Binding limit |
|---|---|---|
| Vault signs directly, legacy transaction | 7 | 1232-byte packet (each item is 72 bytes of data plus a 32-byte account key) |
| Vault signs directly, v0 transaction plus lookup table | 12 | 1232-byte packet (72 bytes of data plus a 1-byte table index) |
| Program limit, whatever the transport | 30 | instruction trace length of 64 (`MaxInstructionTraceLengthExceeded` at 31) |
| Squads vault transaction (buffer + lookup table) | 29 | trace length: the Squads instruction takes one entry |

CU is not the binding limit: 30 paid items use about 277k CU, about 9.2k per item. It still exceeds the default budget of 200k CU per instruction, so every payout transaction must start with `ComputeBudgetProgram.setComputeUnitLimit`. Through Squads, measured on the validator, 24 items use 259,794 CU and 28 items use 341,626 CU. A limit of 400,000 covers a 25-item batch with headroom; the e2e uses 1,400,000. Without it, the batch fails as a whole: nothing is paid and the batchId is not consumed. Recommended chunk size: **25 items**. It leaves headroom under the trace limit and keeps the account count far below the 64-lock limit. The Squads path stores the message on chain with `transaction_buffer_create`/`extend` and `vault_transaction_create_from_buffer`, and executes with a lookup table that holds the recipients (execution transaction: about 524 bytes for 29 items). Plain `vaultTransactionCreate` puts the whole message inside one 1232-byte transaction, so it cannot carry a large batch.

## Tests

LiteSVM (in-process SVM with the real SPL Token and ATA programs) runs the ported Foundry suite: 23 deposit tests, 41 payout tests, a 750-operation model-checked invariant run, and the capacity measurement. It needs no validator and takes about 30 s. The Squads path (`squads/squads.test.ts`, 5 tests, about 3 min) runs on `solana-test-validator` with the Squads v4 program and its program-config account cloned from mainnet, and USDC injected at its mainnet address with a local mint authority. One 2-of-2 multisig provides four vaults (treasury, yield, principal, guardian). It initializes both programs with `squads/initialize.ts`, checks the vaults with `squads/check-vaults.ts`, pauses and unpauses deposits from the treasury vault, pays a 3-item batch from the yield vault with one frozen recipient, blocks a replay, pauses payouts from the guardian vault, and finds the largest batch a vault transaction can carry.

`squads/api-e2e.ts` (`npm run api-e2e`, about 5 min) drives the backend API against the same validator. It needs a running API on `E2E_API_URL` (default `http://127.0.0.1:4310`) with `CRON_SECRET`, and a freshly seeded local database (`E2E_DATABASE_URL`, refused unless it is local). It also needs `E2E_CRON_SECRET` and `E2E_BACKEND_DIR` (for `pg`). It registers chain 103, a Solana pool and base58 wallets, then checks the following:

- intents: the minimum and wallet checks;
- deposits: the `deposit-tx` fast path and the `cron/solana-sync` sweep, including a failed deposit and an unknown ref;
- payouts: a yield batch exported as the Squads CSV and executed in part from the yield vault, reconciled, closed as PARTIAL with the unpaid coupon requeued, then paid in full and reconciled to EXECUTED by the cron.

| Foundry test | Solana test |
|---|---|
| `DecentralDeposit.t.sol` (10) | `tests/tests/deposit.rs`: `deposit_happy`, `revert_token_not_allowed`, `revert_below_min`, `revert_zero_ref`, `pause_blocks_deposit_and_unpause_resumes`, `set_paused_only_guardian`, `init_zero_token`, `init_zero_min`, `usdt_deposit_works`; `lengthMismatch` cannot be expressed |
| `AuditPoC_Deposit.t.sol` (3) | `init_duplicate_token`, `poc_direct_transfer_is_permanently_stuck`, `poc_fuzz_deposit_fidelity` (64 random amounts) |
| `DecentralPayout.t.sol` (19) | `tests/tests/payout.rs`: same names in snake case; `skipFailed_blacklistedRecipient` → `skip_failed_frozen_recipient`; `tokenNotContract` → `revert_token_not_a_mint`; `usdtLike` → `usdt_paid_as_success` |
| `AuditPoC_Payout.t.sol` (9) | `fix_non_allowlisted_mint_rejected` (no-op, garbage, fee-on-transfer and return-bomb tokens are all off the allowlist), `fix_token_2022_mint_rejected_even_if_allowlisted`, `fix_zero_amount_reverts`, `fix_failing_items_fail_item_not_batch`, `safety_foreign_token_program_rejected` (reentrancy), `safety_no_arbitrary_from_segregation_holds`, `fuzz_skip_failed_accounting` (24 random batches) |
| `AuditPoC_Invariants.t.sol` | `tests/tests/invariants.rs`: random deposits, yield/principal batches with replays, freezes and pause calls from random signers; after every step, every balance equals an independent model and no program PDA owns a token account |
| `Gas.t.sol` | `tests/tests/capacity.rs` |
| `TestnetOperatorPayout.t.sol` | not ported (testnet-only contract) |

Solana-only tests cover: the upgrade-authority gate, init once, init blocked after `--final`, redirect to an attacker account, a treasury ATA whose owner was changed, a missing treasury ATA, deposit by a delegate, missing, closed or re-owned recipient ATAs, insufficient vault balance midway through a batch, a frozen source, a duplicate LP in one batch, a late-item revert that leaves the batch unconsumed, a pre-funded batch PDA, and who pays the batch rent.
