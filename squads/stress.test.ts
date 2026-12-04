import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionInstruction, type AddressLookupTableAccount } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createFreezeAccountInstruction,
  createMintToInstruction,
  createTransferInstruction,
  getAccount,
} from "@solana/spl-token";
import anchor from "@anchor-lang/core";
import { boot, ata, batchPda, eventAuthority, pda, ref, sleep, DEP, PAY, MIN, USDC, USDT, TREASURY, YIELD, PRINCIPAL, GUARDIAN, type Local, type Payment } from "./local.ts";

const { BN } = anchor;
const num = (name: string, d: number) => Number(process.env[name] ?? d);
const SEED = num("SEED", 1);
const LPS = num("LPS", 200);
const CONC = num("CONC", 32);
const BATCHES = num("BATCHES", 60);
const SQUADS_BATCHES = num("SQUADS_BATCHES", 8);
const SOAK_MIN = num("SOAK_MIN", 10);
const OUT = process.env.OUT ?? join(process.cwd(), ".stress");
const DIRECT_ITEMS = 12;
const SQUADS_ITEMS = 25;

function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = <T>(xs: T[]) => xs[Math.floor(rng() * xs.length)];
let nextRef = 1_000_000;
let nextBatch = 5_000_000;

const metrics: Record<string, unknown> = { seed: SEED, lps: LPS, conc: CONC };
const p = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };

async function pool<T>(items: T[], n: number, fn: (t: T, i: number) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}
const logsHave = (e: any, name: string) => (e?.logs ?? []).some((l: string) => l.includes(name)) || String(e?.message ?? "").includes(name);
const bal = async (L: Local, account: PublicKey) => { try { return (await getAccount(L.conn, account)).amount; } catch { return 0n; } };

async function fundLps(L: Local, owners: Keypair[], perMint: () => bigint, mints = [USDC, USDT]) {
  const ma = L.mintAuthority;
  const groups: Keypair[][] = [];
  for (let i = 0; i < owners.length; i += 2) groups.push(owners.slice(i, i + 2));
  const given = new Map<string, bigint>();
  await pool(groups, 8, async (g) => {
    const ixs: TransactionInstruction[] = [];
    for (const o of g) {
      ixs.push(SystemProgram.transfer({ fromPubkey: ma.publicKey, toPubkey: o.publicKey, lamports: LAMPORTS_PER_SOL / 10 }));
      for (const m of mints) {
        const amt = perMint();
        given.set(`${o.publicKey}:${m}`, amt);
        ixs.push(createAssociatedTokenAccountIdempotentInstruction(ma.publicKey, ata(o.publicKey, m), o.publicKey, m));
        ixs.push(createMintToInstruction(m, ata(o.publicKey, m), ma.publicKey, amt));
      }
    }
    await L.send(ixs, ma);
  });
  return given;
}

async function setupVaults(L: Local) {
  const ma = L.mintAuthority;
  await L.airdrop(ma.publicKey, 500 * LAMPORTS_PER_SOL);
  const ixs: TransactionInstruction[] = [];
  for (const v of [TREASURY, YIELD, PRINCIPAL]) {
    for (const m of [USDC, USDT]) ixs.push(createAssociatedTokenAccountIdempotentInstruction(ma.publicKey, ata(L.vault(v), m), L.vault(v), m));
    ixs.push(SystemProgram.transfer({ fromPubkey: ma.publicKey, toPubkey: L.vault(v), lamports: 5 * LAMPORTS_PER_SOL }));
  }
  await L.send(ixs, ma);
  await L.send([
    createMintToInstruction(USDC, ata(L.vault(YIELD)), ma.publicKey, 10_000_000_000_000n),
    createMintToInstruction(USDC, ata(L.vault(PRINCIPAL)), ma.publicKey, 10_000_000_000_000n),
  ], ma);
}

function depositIx(L: Local, lp: PublicKey, amount: bigint, r: number, mint = USDC, treasuryToken = ata(L.vault(TREASURY), mint)) {
  return L.dep.methods.deposit(new BN(amount.toString()), ref(r))
    .accountsStrict({ lp, config: pda([Buffer.from("config")], DEP), mint, lpToken: ata(lp, mint), treasuryToken, tokenProgram: TOKEN_PROGRAM_ID, eventAuthority: eventAuthority(DEP), program: DEP })
    .instruction();
}

type Recipient = { owner: PublicKey; kind: "ok" | "missing" | "frozen" };
async function makeRecipients(L: Local, n: number) {
  const out: Recipient[] = Array.from({ length: n }, () => {
    const x = rng();
    return { owner: Keypair.generate().publicKey, kind: x < 0.8 ? "ok" : x < 0.9 ? "missing" : "frozen" } as Recipient;
  });
  const ma = L.mintAuthority;
  const need = out.filter((r) => r.kind !== "missing");
  const groups: Recipient[][] = [];
  for (let i = 0; i < need.length; i += 8) groups.push(need.slice(i, i + 8));
  await pool(groups, 8, async (g) => {
    await L.send(g.flatMap((r) => [
      createAssociatedTokenAccountIdempotentInstruction(ma.publicKey, ata(r.owner), r.owner, USDC),
      ...(r.kind === "frozen" ? [createFreezeAccountInstruction(ata(r.owner), USDC, ma.publicKey)] : []),
    ]), ma);
  });
  return out;
}

async function tableFor(L: Local, recipients: Recipient[]) {
  const fixed = [pda([Buffer.from("config")], PAY), USDC, ata(L.vault(YIELD)), ata(L.vault(PRINCIPAL)), TOKEN_PROGRAM_ID, SystemProgram.programId, eventAuthority(PAY), PAY];
  return L.lookupTable([...fixed, ...recipients.map((r) => ata(r.owner))]);
}

type Ledger = { paid: Map<string, bigint>; outflow: Map<string, bigint> };
function newLedger(): Ledger { return { paid: new Map(), outflow: new Map() }; }

async function checkBatch(L: Local, sig: string, vaultKey: PublicKey, batchId: number, payments: Payment[], recipients: Map<string, Recipient>, led: Ledger, isYield: boolean) {
  const evs = await L.events(sig, L.pay);
  const items = evs.filter((e) => e.name !== "batchExecuted");
  const be = evs.find((e) => e.name === "batchExecuted")!;
  assert.ok(be, "BatchExecuted missing");
  assert.equal(items.length, payments.length, "one item event per payment");
  assert.deepEqual([...be.data.batchId], ref(batchId));
  assert.ok(be.data.safe.equals(vaultKey));
  let paid = 0, failed = 0, total = 0n;
  items.forEach((e, i) => {
    const pmt = payments[i];
    assert.ok(e.data.lp.equals(pmt.lp));
    assert.equal(BigInt(e.data.amount.toString()), pmt.amount);
    assert.deepEqual([...e.data.ref], ref(pmt.ref));
    const kind = recipients.get(pmt.lp.toBase58())!.kind;
    if (e.name === (isYield ? "yieldPaid" : "principalPaid")) {
      assert.equal(kind, "ok", `paid event for a ${kind} recipient`);
      paid++; total += pmt.amount;
      led.paid.set(pmt.lp.toBase58(), (led.paid.get(pmt.lp.toBase58()) ?? 0n) + pmt.amount);
    } else {
      assert.equal(e.name, "paymentFailed");
      assert.notEqual(kind, "ok", "an ok recipient failed although the vault had funds");
      failed++;
    }
  });
  assert.deepEqual([be.data.items, be.data.paid, be.data.failed, be.data.total].map(String), [payments.length, paid, failed, total].map(String));
  led.outflow.set(vaultKey.toBase58(), (led.outflow.get(vaultKey.toBase58()) ?? 0n) + total);
  const info = await L.conn.getAccountInfo(batchPda(batchId));
  assert.ok(info && info.owner.equals(PAY) && info.data.length === 8, "batch marker owned by payout program");
}

async function checkLedger(L: Local, led: Ledger, recipients: Recipient[], vaultStart: Map<string, bigint>) {
  for (const r of recipients) {
    if (r.kind === "missing") continue;
    assert.equal(await bal(L, ata(r.owner)), led.paid.get(r.owner.toBase58()) ?? 0n, `recipient ${r.owner} balance == sum of paid events`);
  }
  for (const [v, start] of vaultStart) {
    assert.equal(start - (await bal(L, ata(new PublicKey(v)))), led.outflow.get(v) ?? 0n, `vault ${v} outflow == sum of BatchExecuted.total`);
  }
}

async function noProgramOwnedTokens(L: Local) {
  for (const owner of [pda([Buffer.from("config")], DEP), pda([Buffer.from("config")], PAY), eventAuthority(DEP), eventAuthority(PAY)]) {
    const r = await L.conn.getTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID });
    assert.equal(r.value.length, 0, `${owner} owns a token account`);
  }
}

let D: Local;
let S: Local;
let recips: Recipient[];
let recipMap: Map<string, Recipient>;
let table: AddressLookupTableAccount;
const led = newLedger();
const vaultStart = new Map<string, bigint>();

before(async () => {
  mkdirSync(OUT, { recursive: true });
  D = await boot({ port: 8799, squads: false });
  await setupVaults(D);
  recips = await makeRecipients(D, 240);
  recipMap = new Map(recips.map((r) => [r.owner.toBase58(), r]));
  table = await tableFor(D, recips);
  for (const v of [YIELD, PRINCIPAL]) vaultStart.set(D.vault(v).toBase58(), await bal(D, ata(D.vault(v))));
});

after(() => {
  writeFileSync(join(OUT, `stress-seed${SEED}.json`), JSON.stringify(metrics, null, 2));
  console.log(JSON.stringify(metrics));
  D?.stop();
  S?.stop();
});

const randomPayments = (n: number): Payment[] => Array.from({ length: n }, () => ({ lp: pick(recips).owner, amount: BigInt(int(1, 5_000_000)), ref: nextRef++ }));

test("deposit storm: valid and invalid deposits from many LPs at once; treasury == sum of events", async () => {
  const lps = Array.from({ length: LPS }, () => Keypair.generate());
  const given = await fundLps(D, lps, () => MIN * BigInt(int(2, 6)));
  const tre = { [USDC.toBase58()]: await bal(D, ata(D.vault(TREASURY), USDC)), [USDT.toBase58()]: await bal(D, ata(D.vault(TREASURY), USDT)) };
  const attacker = Keypair.generate().publicKey;
  await D.send([createAssociatedTokenAccountIdempotentInstruction(D.mintAuthority.publicKey, ata(attacker), attacker, USDC)], D.mintAuthority);
  type Op = { lp: Keypair; mint: PublicKey; amount: bigint; ref: number; kind: "ok" | "below" | "zeroref" | "redirect" | "over" };
  const ops: Op[] = [];
  for (const lp of lps) {
    for (const mint of [USDC, USDT]) {
      const have = given.get(`${lp.publicKey}:${mint}`)!;
      ops.push({ lp, mint, amount: MIN, ref: nextRef++, kind: "ok" });
      ops.push({ lp, mint, amount: MIN + BigInt(int(0, Number(have - 2n * MIN))), ref: nextRef++, kind: "ok" });
      const bad = pick(["below", "zeroref", "redirect", "over"] as const);
      ops.push({ lp, mint, amount: bad === "below" ? MIN - 1n : bad === "over" ? have * 10n : MIN, ref: bad === "zeroref" ? 0 : nextRef++, kind: bad });
    }
  }
  for (let i = ops.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [ops[i], ops[j]] = [ops[j], ops[i]]; }
  const sums: Record<string, bigint> = { [USDC.toBase58()]: 0n, [USDT.toBase58()]: 0n };
  const lpSpent = new Map<string, bigint>();
  const lat: number[] = [];
  let ok = 0, rejected = 0, underfunded = 0;
  const t0 = Date.now();
  await pool(ops, CONC, async (op) => {
    const treasuryToken = op.kind === "redirect" ? ata(attacker) : undefined;
    const ix = await depositIx(D, op.lp.publicKey, op.amount, op.ref, op.mint, treasuryToken);
    const s = Date.now();
    try {
      const sig = await D.send([ix], op.lp);
      lat.push(Date.now() - s);
      if (op.kind !== "ok") assert.fail(`invalid deposit ${op.kind} succeeded`);
      const evs = await D.events(sig, D.dep);
      assert.equal(evs.length, 1);
      assert.ok(evs[0].data.lp.equals(op.lp.publicKey) && evs[0].data.mint.equals(op.mint));
      assert.equal(BigInt(evs[0].data.amount.toString()), op.amount);
      assert.deepEqual([...evs[0].data.ref], ref(op.ref));
      sums[op.mint.toBase58()] += op.amount;
      const k = `${op.lp.publicKey}:${op.mint}`;
      lpSpent.set(k, (lpSpent.get(k) ?? 0n) + op.amount);
      ok++;
    } catch (e: any) {
      if (e?.code === "ERR_ASSERTION") throw e;
      const expected = { below: "BelowMinDeposit", zeroref: "ZeroRef", redirect: "InvalidDestination", over: "insufficient funds", ok: "insufficient funds" }[op.kind];
      if (op.kind === "ok") {
        assert.ok(logsHave(e, expected), `valid deposit failed: ${String(e.message).slice(0, 300)}`);
        underfunded++;
      } else {
        assert.ok(logsHave(e, expected), `${op.kind} failed for the wrong reason: ${String(e.message).slice(0, 300)}`);
        rejected++;
      }
    }
  });
  const secs = (Date.now() - t0) / 1000;
  for (const m of [USDC, USDT]) assert.equal((await bal(D, ata(D.vault(TREASURY), m))) - tre[m.toBase58()], sums[m.toBase58()], `treasury ${m} delta == sum of Deposit events`);
  for (const [k, spent] of lpSpent) {
    const [lp, m] = k.split(":");
    assert.equal(await bal(D, ata(new PublicKey(lp), new PublicKey(m))), given.get(k)! - spent);
  }
  await noProgramOwnedTokens(D);
  metrics.depositStorm = { ops: ops.length, ok, rejected, underfunded, secs, tps: +(ok / secs).toFixed(1), p50: p(lat, 0.5), p95: p(lat, 0.95), p99: p(lat, 0.99) };
  console.log("deposit storm", metrics.depositStorm);
});

test("failed transaction still carries a Deposit event in its inner instructions (indexer must filter meta.err)", async () => {
  const [lp] = [Keypair.generate()];
  await fundLps(D, [lp], () => MIN, [USDC]);
  const r = nextRef++;
  const ix = await depositIx(D, lp.publicKey, MIN, r);
  const sink = Keypair.generate().publicKey;
  await D.send([createAssociatedTokenAccountIdempotentInstruction(D.mintAuthority.publicKey, ata(sink), sink, USDC)], D.mintAuthority);
  const before = await bal(D, ata(D.vault(TREASURY)));
  const err: any = await D.send([ix, createTransferInstruction(ata(lp.publicKey), ata(sink), lp.publicKey, 1n)], lp).then(() => null, (e) => e);
  assert.ok(err?.sig, "second instruction should fail");
  const t = await D.conn.getTransaction(err.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  assert.ok(t?.meta?.err, "meta.err set");
  const leaked = await D.events(err.sig, D.dep);
  assert.equal(await bal(D, ata(D.vault(TREASURY))), before, "no tokens moved");
  assert.equal(await bal(D, ata(lp.publicKey)), MIN, "LP kept its tokens");
  metrics.failedTxEvents = { metaErr: t!.meta!.err, depositEventsInFailedTx: leaked.length, innerInstructionGroups: t!.meta!.innerInstructions?.length ?? 0 };
  console.log("failed tx events", metrics.failedTxEvents);
});

test("payout storm: concurrent yield and principal batches with missing and frozen recipients", async () => {
  const lat: number[] = [];
  const t0 = Date.now();
  await pool(Array.from({ length: BATCHES }, (_, i) => i), CONC, async (i) => {
    const isYield = i % 2 === 0;
    const v = D.vault(isYield ? YIELD : PRINCIPAL);
    const id = nextBatch++;
    const payments = randomPayments(DIRECT_ITEMS);
    const ix = await D.payIx(isYield ? "payYield" : "payPrincipal", v, id, payments);
    const s = Date.now();
    const sig = await D.viaVault(isYield ? YIELD : PRINCIPAL, [ix], [table]);
    lat.push(Date.now() - s);
    await checkBatch(D, sig, v, id, payments, recipMap, led, isYield);
  });
  const secs = (Date.now() - t0) / 1000;
  await checkLedger(D, led, recips, vaultStart);
  metrics.payoutStorm = { batches: BATCHES, items: BATCHES * DIRECT_ITEMS, secs, batchesPerSec: +(BATCHES / secs).toFixed(2), p50: p(lat, 0.5), p95: p(lat, 0.95) };
  console.log("payout storm", metrics.payoutStorm);
});

test("replay storm: one batch id fired 24 times at once from both vaults pays exactly once", async () => {
  for (let round = 0; round < 5; round++) {
    const id = nextBatch++;
    const payments = randomPayments(8);
    const tries = Array.from({ length: 24 }, (_, i) => i);
    const okSigs: string[] = [];
    let replayed = 0, wrongVault = 0;
    await pool(tries, 24, async (i) => {
      const isYield = i % 2 === 0;
      const v = D.vault(isYield ? YIELD : PRINCIPAL);
      const ix = await D.payIx(isYield ? "payYield" : "payPrincipal", v, id, payments);
      const memoLike = SystemProgram.transfer({ fromPubkey: v, toPubkey: v, lamports: i + 1 });
      try {
        okSigs.push(await D.viaVault(isYield ? YIELD : PRINCIPAL, [memoLike, ix], [table]));
      } catch (e) {
        if (logsHave(e, "BatchAlreadyExecuted")) replayed++;
        else if (logsHave(e, "already in use") || logsHave(e, "AccountAlreadyInUse")) replayed++;
        else { wrongVault++; throw e; }
      }
    });
    assert.equal(okSigs.length, 1, `exactly one execution, got ${okSigs.length}`);
    const t = await D.conn.getTransaction(okSigs[0], { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const keys = t!.transaction.message.getAccountKeys({ accountKeysFromLookups: t!.meta!.loadedAddresses });
    const v = keys.get(0)!;
    await checkBatch(D, okSigs[0], v, id, payments, recipMap, led, v.equals(D.vault(YIELD)));
    assert.equal(replayed, 23);
  }
  await checkLedger(D, led, recips, vaultStart);
  metrics.replayStorm = { rounds: 5, attemptsPerRound: 24, executionsPerRound: 1 };
});

test("pre-funded batch PDAs: an outsider funds 30 upcoming batch ids; all still execute once", async () => {
  const outsider = Keypair.generate();
  await D.airdrop(outsider.publicKey, 10 * LAMPORTS_PER_SOL);
  const ids = Array.from({ length: 30 }, () => nextBatch++);
  const rentZero = await D.conn.getMinimumBalanceForRentExemption(0);
  const amounts = ids.map(() => rentZero + int(0, 5_000_000));
  for (let i = 0; i < ids.length; i += 10) {
    await D.send(ids.slice(i, i + 10).map((id, k) => SystemProgram.transfer({ fromPubkey: outsider.publicKey, toPubkey: batchPda(id), lamports: amounts[i + k] })), outsider);
  }
  await pool(ids, CONC, async (id) => {
    const payments = randomPayments(DIRECT_ITEMS);
    const ix = await D.payIx("payYield", D.vault(YIELD), id, payments);
    const sig = await D.viaVault(YIELD, [ix], [table]);
    await checkBatch(D, sig, D.vault(YIELD), id, payments, recipMap, led, true);
    await assert.rejects(D.viaVault(YIELD, [await D.payIx("payYield", D.vault(YIELD), id, payments)], [table]), (e: any) => logsHave(e, "BatchAlreadyExecuted"));
  });
  await checkLedger(D, led, recips, vaultStart);
  metrics.prefund = { ids: ids.length, minLamports: Math.min(...amounts), maxLamports: Math.max(...amounts) };
});

test("insufficient balance mid-batch: items pay greedily while funds last, the rest fail, nothing aborts", async () => {
  const vaultKey = D.vault(PRINCIPAL);
  const start = await bal(D, ata(vaultKey));
  const ok = recips.filter((r) => r.kind === "ok");
  const sink = Keypair.generate().publicKey;
  await D.send([createAssociatedTokenAccountIdempotentInstruction(D.mintAuthority.publicKey, ata(sink), sink, USDC)], D.mintAuthority);
  const keep = 20_000_000n;
  await D.send([createTransferInstruction(ata(vaultKey), ata(sink), vaultKey, start - keep)], D.keyVaults[PRINCIPAL]);
  vaultStart.set(vaultKey.toBase58(), keep + (led.outflow.get(vaultKey.toBase58()) ?? 0n));
  const payments: Payment[] = Array.from({ length: DIRECT_ITEMS }, () => ({ lp: pick(ok).owner, amount: BigInt(int(1_000_000, 4_000_000)), ref: nextRef++ }));
  const id = nextBatch++;
  const sig = await D.viaVault(PRINCIPAL, [await D.payIx("payPrincipal", vaultKey, id, payments)], [table]);
  const evs = (await D.events(sig, D.pay)).filter((e) => e.name !== "batchExecuted");
  let avail = keep;
  const expect = payments.map((x) => { if (x.amount <= avail) { avail -= x.amount; return "principalPaid"; } return "paymentFailed"; });
  assert.deepEqual(evs.map((e) => e.name), expect);
  for (const [i, e] of evs.entries()) if (e.name === "principalPaid") led.paid.set(payments[i].lp.toBase58(), (led.paid.get(payments[i].lp.toBase58()) ?? 0n) + payments[i].amount);
  led.outflow.set(vaultKey.toBase58(), (led.outflow.get(vaultKey.toBase58()) ?? 0n) + (keep - avail));
  assert.equal(await bal(D, ata(vaultKey)), avail);
  await D.send([createMintToInstruction(USDC, ata(vaultKey), D.mintAuthority.publicKey, 10_000_000_000_000n)], D.mintAuthority);
  vaultStart.set(vaultKey.toBase58(), (vaultStart.get(vaultKey.toBase58()) ?? 0n) + 10_000_000_000_000n);
  await checkLedger(D, led, recips, vaultStart);
  metrics.insufficient = { items: payments.length, paid: expect.filter((x) => x === "principalPaid").length, left: String(avail) };
});

test("pause race: guardian and treasury toggle pause while batches and deposits fire; nothing half-applies", async () => {
  const lps = Array.from({ length: 40 }, () => Keypair.generate());
  await fundLps(D, lps, () => MIN * 3n, [USDC]);
  const pausePay = (paused: boolean) => D.pay.methods.setPaused(paused).accountsStrict({ guardian: D.vault(GUARDIAN), config: pda([Buffer.from("config")], PAY), eventAuthority: eventAuthority(PAY), program: PAY }).instruction();
  const pauseDep = (paused: boolean) => D.dep.methods.setPaused(paused).accountsStrict({ treasury: D.vault(TREASURY), config: pda([Buffer.from("config")], DEP), eventAuthority: eventAuthority(DEP), program: DEP }).instruction();
  let stop = false;
  const toggler = (async () => {
    let flag = true, n = 0;
    while (!stop) {
      await Promise.all([D.viaVault(GUARDIAN, [await pausePay(flag)]), D.viaVault(TREASURY, [await pauseDep(flag)])]);
      flag = !flag; n++;
      await sleep(int(50, 400));
    }
    await Promise.all([D.viaVault(GUARDIAN, [await pausePay(false)]), D.viaVault(TREASURY, [await pauseDep(false)])]);
    return n;
  })();
  const pausedBatches: { id: number; payments: Payment[] }[] = [];
  let executed = 0, depOk = 0, depPaused = 0;
  const treStart = await bal(D, ata(D.vault(TREASURY)));
  let depSum = 0n;
  await pool(Array.from({ length: 80 }, (_, i) => i), CONC, async (i) => {
    if (i % 2 === 0) {
      const id = nextBatch++;
      const payments = randomPayments(DIRECT_ITEMS);
      try {
        const sig = await D.viaVault(YIELD, [await D.payIx("payYield", D.vault(YIELD), id, payments)], [table]);
        await checkBatch(D, sig, D.vault(YIELD), id, payments, recipMap, led, true);
        executed++;
      } catch (e) {
        assert.ok(logsHave(e, "PayoutsPaused"), String((e as any).message).slice(0, 300));
        assert.equal(await D.conn.getAccountInfo(batchPda(id)), null, "paused call must not consume the batch id");
        pausedBatches.push({ id, payments });
      }
    } else {
      const lp = lps[i % lps.length];
      try {
        await D.send([await depositIx(D, lp.publicKey, MIN, nextRef++)], lp);
        depOk++; depSum += MIN;
      } catch (e) {
        assert.ok(logsHave(e, "DepositsPaused") || logsHave(e, "insufficient funds"), String((e as any).message).slice(0, 300));
        depPaused++;
      }
    }
  });
  stop = true;
  const toggles = await toggler;
  for (const b of pausedBatches) {
    const sig = await D.viaVault(YIELD, [await D.payIx("payYield", D.vault(YIELD), b.id, b.payments)], [table]);
    await checkBatch(D, sig, D.vault(YIELD), b.id, b.payments, recipMap, led, true);
  }
  assert.equal((await bal(D, ata(D.vault(TREASURY)))) - treStart, depSum);
  await checkLedger(D, led, recips, vaultStart);
  metrics.pauseRace = { toggles, executed, pausedThenRetried: pausedBatches.length, depOk, depRejected: depPaused };
});

test("knee: deposit throughput by concurrency", async () => {
  const rows: unknown[] = [];
  for (const c of [8, 16, 32, 64, 128]) {
    const lps = Array.from({ length: c * 3 }, () => Keypair.generate());
    await fundLps(D, lps, () => MIN * 2n, [USDC]);
    const lat: number[] = [];
    let errors = 0;
    const t0 = Date.now();
    await pool(lps, c, async (lp) => {
      const s = Date.now();
      try { await D.send([await depositIx(D, lp.publicKey, MIN, nextRef++)], lp); lat.push(Date.now() - s); } catch { errors++; }
    });
    const secs = (Date.now() - t0) / 1000;
    rows.push({ conc: c, ops: lps.length, errors, tps: +(lat.length / secs).toFixed(1), p50: p(lat, 0.5), p95: p(lat, 0.95) });
    console.log("knee", rows.at(-1));
  }
  metrics.knee = rows;
});

test(`soak: ${SOAK_MIN} min of mixed deposits, batches and replays with invariants every 30 s`, async () => {
  const lps = Array.from({ length: 60 }, () => Keypair.generate());
  const given = await fundLps(D, lps, () => MIN * 1000n, [USDC]);
  const treStart = await bal(D, ata(D.vault(TREASURY)));
  let depSum = 0n, deps = 0, batches = 0, replays = 0, checks = 0;
  const done: { id: number; payments: Payment[]; yieldFlow: boolean }[] = [];
  const end = Date.now() + SOAK_MIN * 60_000;
  let nextCheck = Date.now() + 30_000;
  while (Date.now() < end) {
    await pool(Array.from({ length: 24 }, (_, i) => i), 12, async () => {
      const x = rng();
      if (x < 0.55) {
        const lp = pick(lps);
        const amount = MIN + BigInt(int(0, 1_000_000_000));
        try { await D.send([await depositIx(D, lp.publicKey, amount, nextRef++)], lp); depSum += amount; deps++; }
        catch (e) { assert.ok(logsHave(e, "insufficient funds"), String((e as any).message).slice(0, 300)); }
      } else if (x < 0.9 || done.length === 0) {
        const yieldFlow = rng() < 0.5;
        const v = D.vault(yieldFlow ? YIELD : PRINCIPAL);
        const id = nextBatch++;
        const payments = randomPayments(DIRECT_ITEMS);
        const sig = await D.viaVault(yieldFlow ? YIELD : PRINCIPAL, [await D.payIx(yieldFlow ? "payYield" : "payPrincipal", v, id, payments)], [table]);
        await checkBatch(D, sig, v, id, payments, recipMap, led, yieldFlow);
        done.push({ id, payments, yieldFlow });
        batches++;
      } else {
        const b = pick(done);
        const yieldFlow = rng() < 0.5;
        await assert.rejects(
          D.viaVault(yieldFlow ? YIELD : PRINCIPAL, [await D.payIx(yieldFlow ? "payYield" : "payPrincipal", D.vault(yieldFlow ? YIELD : PRINCIPAL), b.id, b.payments)], [table]),
          (e: any) => logsHave(e, "BatchAlreadyExecuted"),
        );
        replays++;
      }
    });
    if (Date.now() >= nextCheck) {
      assert.equal((await bal(D, ata(D.vault(TREASURY)))) - treStart, depSum);
      await checkLedger(D, led, recips, vaultStart);
      await noProgramOwnedTokens(D);
      checks++;
      nextCheck = Date.now() + 30_000;
    }
  }
  assert.equal((await bal(D, ata(D.vault(TREASURY)))) - treStart, depSum);
  await checkLedger(D, led, recips, vaultStart);
  assert.ok(given.size > 0);
  metrics.soak = { minutes: SOAK_MIN, deposits: deps, batches, replays, invariantChecks: checks + 1 };
});

test("squads: 25-item batches through real Squads vault transactions, with a re-proposed duplicate", async () => {
  D.stop();
  await sleep(2000);
  S = await boot({ port: 8999, squads: true });
  await setupVaults(S);
  const rs = await makeRecipients(S, 200);
  const rmap = new Map(rs.map((r) => [r.owner.toBase58(), r]));
  const tbl = await tableFor(S, rs);
  const sled = newLedger();
  const start = new Map([[S.vault(YIELD).toBase58(), await bal(S, ata(S.vault(YIELD)))], [S.vault(PRINCIPAL).toBase58(), await bal(S, ata(S.vault(PRINCIPAL)))]]);
  const cu: number[] = [];
  for (let i = 0; i < SQUADS_BATCHES; i++) {
    const isYield = i % 2 === 0;
    const v = S.vault(isYield ? YIELD : PRINCIPAL);
    const id = nextBatch++;
    const payments: Payment[] = Array.from({ length: SQUADS_ITEMS }, () => ({ lp: pick(rs).owner, amount: BigInt(int(1, 5_000_000)), ref: nextRef++ }));
    const ix = await S.payIx(isYield ? "payYield" : "payPrincipal", v, id, payments);
    const sig = await S.viaVaultBuffered(isYield ? YIELD : PRINCIPAL, [ix], [tbl]);
    const t = await S.conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    cu.push(t!.meta!.computeUnitsConsumed!);
    await checkBatch(S, sig, v, id, payments, rmap, sled, isYield);
    if (i === 0) {
      await assert.rejects(S.viaVaultBuffered(YIELD, [await S.payIx("payYield", v, id, payments)], [tbl]), (e: any) => logsHave(e, "BatchAlreadyExecuted"));
    }
  }
  await checkLedger(S, sled, rs, start);
  await noProgramOwnedTokens(S);
  metrics.squads = { batches: SQUADS_BATCHES, items: SQUADS_BATCHES * SQUADS_ITEMS, maxCU: Math.max(...cu), meanCU: Math.round(cu.reduce((a, b) => a + b, 0) / cu.length), duplicateProposalRejected: true };
  console.log("squads", metrics.squads);
});
