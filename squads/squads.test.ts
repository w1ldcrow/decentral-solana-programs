import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Keypair, LAMPORTS_PER_SOL, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createFreezeAccountInstruction,
  createMintToInstruction,
  getAccount,
} from "@solana/spl-token";
import anchor from "@anchor-lang/core";
import { boot, ata, eventAuthority, pda, ref, ROOT, USDC, MIN, DEP, PAY, TREASURY, YIELD, PRINCIPAL, GUARDIAN, type Local } from "./local.ts";

const { BN } = anchor;
const env = (extra: Record<string, string>) => ({ PATH: process.env.PATH ?? "", ...extra });

let L: Local;
let conn: Local["conn"], dep: Local["dep"], pay: Local["pay"], members: Local["members"], mintAuthority: Local["mintAuthority"];
let vault: Local["vault"], send: Local["send"], events: Local["events"], viaVault: Local["viaVault"], viaVaultBuffered: Local["viaVaultBuffered"];
let payIx: Local["payIx"], lookupTable: Local["lookupTable"], roleEnv: Local["roleEnv"];

before(async () => {
  L = await boot({ port: 8999, squads: true });
  ({ conn, dep, pay, members, mintAuthority, vault, send, events, viaVault, viaVaultBuffered, payIx, lookupTable, roleEnv } = L);
  const setup: TransactionInstruction[] = [];
  for (const v of [TREASURY, YIELD, PRINCIPAL]) {
    setup.push(createAssociatedTokenAccountIdempotentInstruction(mintAuthority.publicKey, ata(vault(v)), vault(v), USDC));
    setup.push(SystemProgram.transfer({ fromPubkey: mintAuthority.publicKey, toPubkey: vault(v), lamports: LAMPORTS_PER_SOL }));
  }
  setup.push(createMintToInstruction(USDC, ata(vault(YIELD)), mintAuthority.publicKey, 1_000_000_000_000n));
  await send(setup, mintAuthority);
});

after(() => {
  L?.stop();
});

test("check-vaults accepts Squads vault PDAs and rejects a plain wallet", () => {
  const good = spawnSync(process.execPath, [join(ROOT, "squads/check-vaults.ts")], { env: env(roleEnv()), encoding: "utf8" });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /OK all four roles are Squads v4 vault PDAs/);
  const bad = spawnSync(process.execPath, [join(ROOT, "squads/check-vaults.ts")], { env: env(roleEnv({ GUARDIAN_VAULT: members[0].publicKey.toBase58() })), encoding: "utf8" });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /GUARDIAN: .* is on the ed25519 curve/);
});

test("initialize.ts refuses a treasury that is not the multisig's vault PDA", () => {
  const run = (overrides: Record<string, string>) =>
    spawnSync(process.execPath, [join(ROOT, "squads/initialize.ts")], { env: env({ ...roleEnv(overrides), DEPLOYER_KEYPAIR: join(L.dir, "deployer.json") }), encoding: "utf8" });
  const ok = run({});
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /dry run/);
  const wallet = run({ TREASURY_VAULT: members[0].publicKey.toBase58() });
  assert.notEqual(wallet.status, 0);
  assert.match(wallet.stderr, /is not vault 0 of/);
  const otherVault = run({ TREASURY_VAULT: vault(YIELD).toBase58() });
  assert.notEqual(otherVault.status, 0);
  assert.match(otherVault.stderr, /is not vault 0 of/);
});

test("squads treasury vault pauses and unpauses deposits through a vault transaction", async () => {
  const lp = Keypair.generate();
  await send([
    SystemProgram.transfer({ fromPubkey: mintAuthority.publicKey, toPubkey: lp.publicKey, lamports: LAMPORTS_PER_SOL }),
    createAssociatedTokenAccountIdempotentInstruction(mintAuthority.publicKey, ata(lp.publicKey), lp.publicKey, USDC),
    createMintToInstruction(USDC, ata(lp.publicKey), mintAuthority.publicKey, 2n * MIN),
  ], mintAuthority);
  const depositIx = (n: number) => dep.methods.deposit(new BN(MIN.toString()), ref(n))
    .accountsStrict({ lp: lp.publicKey, config: pda([Buffer.from("config")], DEP), mint: USDC, lpToken: ata(lp.publicKey), treasuryToken: ata(vault(TREASURY)), tokenProgram: TOKEN_PROGRAM_ID, eventAuthority: eventAuthority(DEP), program: DEP })
    .instruction();
  const pauseIx = (paused: boolean) => dep.methods.setPaused(paused)
    .accountsStrict({ treasury: vault(TREASURY), config: pda([Buffer.from("config")], DEP), eventAuthority: eventAuthority(DEP), program: DEP })
    .instruction();

  const depSig = await send([await depositIx(1)], lp);
  const [ev] = await events(depSig, dep);
  assert.equal(ev.name, "deposit");
  assert.ok(ev.data.lp.equals(lp.publicKey));
  assert.ok(ev.data.mint.equals(USDC));
  assert.equal(ev.data.amount.toString(), MIN.toString());
  assert.deepEqual([...ev.data.ref], ref(1));

  const pauseSig = await viaVault(TREASURY, [await pauseIx(true)]);
  assert.deepEqual((await events(pauseSig, dep)).map((e) => [e.name, e.data.paused]), [["pausedSet", true]]);
  await assert.rejects(send([await depositIx(2)], lp), (e: any) => e.logs.some((l: string) => l.includes("DepositsPaused")));
  await assert.rejects(send([await pauseIx(false)], lp, []), /Signature verification|signature|missing/i);

  await viaVault(TREASURY, [await pauseIx(false)]);
  await send([await depositIx(3)], lp);
  assert.equal((await getAccount(conn, ata(vault(TREASURY)))).amount, 2n * MIN);
});

test("squads yield vault executes a payout batch, skips a frozen recipient and blocks replay", async () => {
  const lps = [Keypair.generate(), Keypair.generate(), Keypair.generate()].map((k) => k.publicKey);
  await send([
    ...lps.map((lp) => createAssociatedTokenAccountIdempotentInstruction(mintAuthority.publicKey, ata(lp), lp, USDC)),
    createFreezeAccountInstruction(ata(lps[1]), USDC, mintAuthority.publicKey),
  ], mintAuthority);
  const payments = lps.map((lp, i) => ({ lp, amount: BigInt(100 * (i + 1)), ref: i + 1 }));
  const before = (await getAccount(conn, ata(vault(YIELD)))).amount;

  const sig = await viaVault(YIELD, [await payIx("payYield", vault(YIELD), 0xba7c, payments)]);
  const evs = await events(sig, pay);
  assert.deepEqual(evs.map((e) => e.name), ["yieldPaid", "paymentFailed", "yieldPaid", "batchExecuted"]);
  const batch = evs[3].data;
  assert.ok(batch.safe.equals(vault(YIELD)));
  assert.deepEqual([batch.items, batch.paid, batch.failed, batch.total].map(String), ["3", "2", "1", "400"]);
  assert.equal((await getAccount(conn, ata(lps[0]))).amount, 100n);
  assert.equal((await getAccount(conn, ata(lps[1]))).amount, 0n);
  assert.equal((await getAccount(conn, ata(lps[2]))).amount, 300n);
  assert.equal(before - (await getAccount(conn, ata(vault(YIELD)))).amount, 400n);

  await assert.rejects(
    viaVault(YIELD, [await payIx("payYield", vault(YIELD), 0xba7c, payments)]),
    (e: any) => e.logs.some((l: string) => l.includes("BatchAlreadyExecuted")),
  );
  await assert.rejects(
    viaVault(PRINCIPAL, [await payIx("payYield", vault(PRINCIPAL), 0xba7d, payments)]),
    (e: any) => e.logs.some((l: string) => l.includes("NotYieldSafe") || l.includes("ConstraintTokenOwner") || l.includes("AccountNotInitialized")),
  );
});

test("squads guardian vault pauses payouts", async () => {
  const pauseIx = (paused: boolean) => pay.methods.setPaused(paused)
    .accountsStrict({ guardian: vault(GUARDIAN), config: pda([Buffer.from("config")], PAY), eventAuthority: eventAuthority(PAY), program: PAY })
    .instruction();
  await viaVault(GUARDIAN, [await pauseIx(true)]);
  const lp = Keypair.generate().publicKey;
  await send([createAssociatedTokenAccountIdempotentInstruction(mintAuthority.publicKey, ata(lp), lp, USDC)], mintAuthority);
  await assert.rejects(
    viaVault(YIELD, [await payIx("payYield", vault(YIELD), 0xba7e, [{ lp, amount: 1n, ref: 1 }])]),
    (e: any) => e.logs.some((l: string) => l.includes("PayoutsPaused")),
  );
  await viaVault(GUARDIAN, [await pauseIx(false)]);
});

test("squads max payout batch per vault transaction (buffer + lookup table)", async () => {
  const fixed = [pda([Buffer.from("config")], PAY), USDC, ata(vault(YIELD)), TOKEN_PROGRAM_ID, SystemProgram.programId, eventAuthority(PAY), PAY];
  let best = 0;
  let lastErr = "";
  for (const n of [24, 26, 28, 29, 30]) {
    const lps = Array.from({ length: n }, () => Keypair.generate().publicKey);
    for (let i = 0; i < n; i += 10) {
      await send(lps.slice(i, i + 10).map((lp) => createAssociatedTokenAccountIdempotentInstruction(mintAuthority.publicKey, ata(lp), lp, USDC)), mintAuthority);
    }
    const table = await lookupTable([...fixed, ...lps.map((lp) => ata(lp))]);
    const ix = await payIx("payYield", vault(YIELD), 0x10000 + n, lps.map((lp, i) => ({ lp, amount: 1_000_000n, ref: i + 1 })));
    try {
      const sig = await viaVaultBuffered(YIELD, [ix], [table]);
      const evs = await events(sig, pay);
      assert.equal(evs.filter((e) => e.name === "yieldPaid").length, n);
      const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      console.log(`squads batch of ${n}: ok, ${t!.meta!.computeUnitsConsumed} CU, ${t!.transaction.message.serialize().length + 65} tx bytes`);
      best = n;
    } catch (e: any) {
      lastErr = String(e.message).split("\n")[0];
      console.log(`squads batch of ${n}: ${lastErr}`);
      break;
    }
  }
  console.log(`squads max items per vault transaction = ${best}`);
  assert.equal(best, 29);
});
