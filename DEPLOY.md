# Deploy runbook: Solana mainnet

Nothing in this folder has been deployed to any public cluster. This runbook covers the first and only mainnet deploy of `decentral_deposit`. After step 8 the program is immutable, so treat every step before it as final.

`decentral_payout` is not deployed. On Solana, yield and principal are paid from the Squads yield and principal vaults with plain token transfers that ops builds in the Squads app from a CSV (owner decision, 2026-12-03). The program stays in this folder with its tests; deploying it later would be a separate decision with its own runbook.

The deployer wallet is `6PTYhZ6pEGr6PpWTvJzz8v6A2HryK1uzjgc5nb2mqi5y`, the owner's wallet. It pays for the deploy, is the upgrade authority until step 8, and is the only key that can call `initialize`. After step 8 it has no role on chain.

## SOL budget for the deployer

Computed with mainnet rent on 2026-11-26 (`solana rent <bytes> -um`, which gives 5,080 lamports per byte including the 128-byte account overhead) and the size of the verifiable build (`solana-verify build`, image `solanafoundation/solana-verifiable-build:4.3.0`): `decentral_deposit.so` is 243,872 bytes. Recompute with the size step 3 prints.

| Item | Bytes | Lamports | SOL |
|---|---|---|---|
| ProgramData (45 + .so, `--max-len` = .so size) | 243,917 | 1,239,748,600 | 1.23974860 |
| Program account | 36 | 833,120 | 0.00083312 |
| `config` PDA (8 + 32 + 1 + 4 + 8×40) | 365 | 2,504,440 | 0.00250444 |
| **Rent locked for good** | | **1,243,086,160** | **1.24308616** |
| Temporary buffer (37 + .so), refunded inside the deploy instruction | 243,909 | 1,239,707,960 | (1.23970796) |
| Transaction fees: about 245 buffer-write transactions plus deploy, init, verify, final, at 5,000 lamports base each plus a priority fee | | ≤ 10,000,000 | ≤ 0.01 |
| Verification upload PDA (`solana-verify --remote`) | | ≤ 10,000,000 | ≤ 0.01 (upper bound) |

**The deployer needs 1.30 SOL.** That covers 1.243 SOL of permanent rent, at most 0.02 SOL of fees and verification, and about 0.04 SOL of margin. The buffer needs no extra money: its rent returns to the deployer in the same instruction that funds the ProgramData, which is 8 bytes (40,640 lamports) larger. On 2026-12-03 the deployer held 3 SOL. A buffer left behind by an aborted deploy is recovered with `solana program close <BUFFER>`.

Always pass `--max-len` equal to the `.so` size. A larger `max-len` is rent spent on space an immutable program can never use.

## 0. Toolchain

```bash
export PATH="$HOME/.cargo/bin:$HOME/.avm/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
solana --version          # solana-cli 4.4.1
anchor --version          # anchor-cli 1.2.2
solana-verify --version   # solana-verify 0.5.2
docker info >/dev/null    # needed by solana-verify build
```

## 1. Squads vaults (ops, done 2026-11-29)

| Role | Vault PDA (index 0) | Multisig |
|---|---|---|
| treasury | `DJvsJWrRPCt1y8X9AjHqS2zZRnAXgE5sxauJXxjf2bMn` | `6kBErd2VKTGnSGggCPq6hEiJS8aw2GdL7iDgUHWKJEt4` |
| yield | `7QvBsvhtohCt9E2GvEe4N28pGGiESPexRnbAq2Yu5PeS` | `7LimSroyoibqexf9yL12VtwXDn8A6weS1irH8bVD3P51` |
| principal | `CnFKjDuULdbvziMmdqC9QoBPrsCrBJrnHpiJGT8x3xB5` | `tNtK2FVSqHVFVp2cYoD2jHNqXDDzUiQPko2WVXyHyU2` |
| guardian | `5c4UsuwopKx5SMQY853rGwSwaZa7gWsvw4Cf3q2BMUsj` | `9Vgep48hb5ifKxsM3LXwU1M1wpFiL59Dqn8Mnu6TfGt9` |

All four are autonomous Squads v4 multisigs, 2 of 4, timelock 0, with the same four members. Only the treasury vault is configured on chain (deposit destination and pause). The yield and principal vaults pay by CSV; the guardian vault has no role while `decentral_payout` is not deployed.

Re-check before step 6:

```bash
cd solana/squads && npm ci
RPC_URL=https://api.mainnet-beta.solana.com \
TREASURY_VAULT=DJvsJWrRPCt1y8X9AjHqS2zZRnAXgE5sxauJXxjf2bMn  TREASURY_MULTISIG=6kBErd2VKTGnSGggCPq6hEiJS8aw2GdL7iDgUHWKJEt4:0 \
YIELD_VAULT=7QvBsvhtohCt9E2GvEe4N28pGGiESPexRnbAq2Yu5PeS     YIELD_MULTISIG=7LimSroyoibqexf9yL12VtwXDn8A6weS1irH8bVD3P51:0 \
PRINCIPAL_VAULT=CnFKjDuULdbvziMmdqC9QoBPrsCrBJrnHpiJGT8x3xB5 PRINCIPAL_MULTISIG=tNtK2FVSqHVFVp2cYoD2jHNqXDDzUiQPko2WVXyHyU2:0 \
GUARDIAN_VAULT=5c4UsuwopKx5SMQY853rGwSwaZa7gWsvw4Cf3q2BMUsj  GUARDIAN_MULTISIG=9Vgep48hb5ifKxsM3LXwU1M1wpFiL59Dqn8Mnu6TfGt9:0 \
node check-vaults.ts
```

For each role it checks that the vault equals `getVaultPda(multisig, index)`, that the address is off the ed25519 curve (so no private key exists for it), that the multisig account belongs to program `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`, that the threshold is at least 2, that the multisig is autonomous, and that all four addresses differ. It exits 1 on any failure. It passed on 2026-12-03.

## 2. Program id

Generate a fresh program keypair offline. It is needed only to create the program account in step 5, and the published id is its public key.

```bash
cd solana
solana-keygen new --no-bip39-passphrase -o target/deploy/decentral_deposit-keypair.json --force
anchor keys sync          # rewrites declare_id! and Anchor.toml for both programs
anchor build && cargo test -p decentral_tests   # all green with the new ids
```

`anchor keys sync` also gives `decentral_payout` a new id from its local keypair; that id is never deployed. Commit the `declare_id!` change on its own. That commit is the source to verify. Keep the keypair files outside git; `target/` is ignored.

## 3. Verifiable build

```bash
solana-verify build -b solanafoundation/solana-verifiable-build:4.3.0 --library-name decentral_deposit
solana-verify get-executable-hash target/deploy/decentral_deposit.so
ls -l target/deploy/decentral_deposit.so   # use this size for --max-len
```

The image is pinned because Docker Hub has no 4.4.1 image yet. Record the hash. Run the test suites again on this exact file before deploying (`cargo test -p decentral_tests` and `cd squads && npm test` both load `target/deploy/*.so`).

## 4. Deployer

Point the CLI at mainnet with the deployer as signer (`DEPLOYER` = a keypair path, or `usb://ledger?key=0` for a Ledger):

```bash
solana config set -um
solana balance 6PTYhZ6pEGr6PpWTvJzz8v6A2HryK1uzjgc5nb2mqi5y   # at least 1.30 SOL
```

## 5. Deploy

```bash
solana program deploy target/deploy/decentral_deposit.so \
  --program-id target/deploy/decentral_deposit-keypair.json \
  --upgrade-authority "$DEPLOYER" --fee-payer "$DEPLOYER" \
  --max-len 243872 --with-compute-unit-price 50000 --use-rpc
```

Use the `--max-len` value printed in step 3 if the size changed. With a hardware wallet, about 245 buffer writes would each need a confirmation. To avoid that, write the buffer with a throwaway hot key (`solana program write-buffer <so> --buffer-authority <hot>`), check it (`solana-verify get-buffer-hash -um <BUFFER>` = hash from step 3), hand it to the deployer (`solana program set-buffer-authority <BUFFER> --new-buffer-authority 6PTY…`), then run `solana program deploy --buffer <BUFFER> …`, which the deployer signs once. If a deploy aborts, resume it with `--buffer <BUFFER>`, or close the buffer to get its SOL back.

Check that the bytes on chain match the build:

```bash
solana-verify get-program-hash -um <DEPOSIT_ID>   # = hash from step 3
solana program show <DEPOSIT_ID>                   # Authority: 6PTY…
```

Run steps 6 and 8 right after this check: until `--final`, the deployer key can replace the program.

## 6. Initialize

`initialize` checks that the signer is the upgrade authority on the ProgramData account, so nobody can front-run it. The script sets USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` and USDT `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`, each with a minimum of `1000000000` base units (1,000 at 6 decimals), the same as the EVM contracts. Before sending anything it derives the treasury vault from `TREASURY_MULTISIG` and refuses an address that is not that vault or that is on the curve, because the treasury cannot be changed after step 8. It never prints the key.

```bash
cd solana/squads
RPC_URL=https://api.mainnet-beta.solana.com DEPLOYER_KEYPAIR=<path> \
TREASURY_VAULT=DJvsJWrRPCt1y8X9AjHqS2zZRnAXgE5sxauJXxjf2bMn TREASURY_MULTISIG=6kBErd2VKTGnSGggCPq6hEiJS8aw2GdL7iDgUHWKJEt4:0 \
node initialize.ts                 # dry run: prints what it will set
# again with CONFIRM=yes to send; it prints the config account afterwards
```

The script reads a keypair file. With a Ledger, sign the same instruction with any wallet that can sign a raw transaction. The e2e test runs this script on the local validator.

Read the config back and confirm treasury = `DJvs…2bMn` and both minimums = `1000000000`.

## 7. Token accounts (done 2026-12-02)

The treasury, yield and principal vaults each have their USDC and USDT ATAs, created by ops on 2026-12-02. A deposit to a treasury without its ATA fails and moves no funds.

## 8. Verify the source, then freeze

Upload the verification while the deployer is still the upgrade authority, because the OtterSec registry trusts uploads signed by it:

```bash
solana-verify verify-from-repo -um --program-id <DEPOSIT_ID> \
  https://github.com/usedux/decentral_v3_contracts --commit-hash <COMMIT> \
  --library-name decentral_deposit --mount-path solana \
  --base-image solanafoundation/solana-verifiable-build:4.3.0 --remote
```

If the repository is private, the remote verifier cannot fetch it. Run the same command without `--remote` to check locally, and publish the hash from step 3 instead.

Make the program immutable, so there is no upgrade path, matching "no proxy, no owner":

```bash
solana program set-upgrade-authority <DEPOSIT_ID> --final --upgrade-authority "$DEPLOYER"
solana program show <DEPOSIT_ID>   # Authority: none
```

## 9. Record

- Add the program id, deploy signature, slot and executable hash to `CHANGELOG.md` and `deployments/` (new `solana` entry), in the same change.
- Backend registry: the deposit program id, the treasury vault, the mints, and the first slot to index from. The indexer accepts a `Deposit` event only from a successful transaction (`meta.err == null`); see README "How to index".
- Smoke test with one deposit at the minimum from a test wallet, and check that the `Deposit` event carries the right `ref` and that the treasury ATA received the amount.
