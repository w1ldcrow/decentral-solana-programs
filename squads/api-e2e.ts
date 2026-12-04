import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  createTransferCheckedInstruction,
  getAccount,
} from "@solana/spl-token";
import anchor from "@anchor-lang/core";
import { boot, ata, eventAuthority, pda, USDC, MIN, DEP, TREASURY, YIELD, PRINCIPAL, sleep } from "./local.ts";

const { BN } = anchor;
const BACKEND = process.env.E2E_BACKEND_DIR;
if (!BACKEND) throw new Error("set E2E_BACKEND_DIR to the backend checkout");
const pg = createRequire(`${BACKEND}/package.json`)("pg");
const API = process.env.E2E_API_URL ?? "http://127.0.0.1:4310";
const DB = process.env.E2E_DATABASE_URL!;
const CRON = process.env.E2E_CRON_SECRET!;
const PAUSE = process.env.E2E_PAUSE_FILE;
const PORT = 8999;
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB ?? "")) throw new Error("E2E_DATABASE_URL must point at a local database");
if (!CRON) throw new Error("set E2E_CRON_SECRET to the API CRON_SECRET");

const results: { name: string; pass: boolean; detail: string }[] = [];
const check = (name: string, pass: boolean, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  return pass;
};

async function api<T = any>(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: T; text: string }> {
  const res = await fetch(API + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed, text };
}

const login = async (email: string, password: string) => {
  const r = await api("POST", "/auth/login", { email, password });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${r.text}`);
  return r.body.token as string;
};

async function until<T>(label: string, fn: () => Promise<T | null | undefined | false>, ms = 90_000): Promise<T | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(2000);
  }
  console.log(`  timed out waiting for ${label}`);
  return null;
}

const db = new pg.Client({ connectionString: DB });
await db.connect();
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

const L = await boot({ port: PORT, squads: true });
const { conn, dep, send, airdrop, vault, mintAuthority, viaVault } = L;
let exitCode = 1;

try {
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  for (const k of [alice, bob]) await airdrop(k.publicKey, 10 * LAMPORTS_PER_SOL);
  await airdrop(vault(YIELD), 2 * LAMPORTS_PER_SOL);
  await send([
    ...[TREASURY, YIELD, PRINCIPAL].map((v) => createAssociatedTokenAccountIdempotentInstruction(mintAuthority.publicKey, ata(vault(v)), vault(v), USDC)),
    ...[alice, bob].map((k) => createAssociatedTokenAccountIdempotentInstruction(mintAuthority.publicKey, ata(k.publicKey), k.publicKey, USDC)),
    createMintToInstruction(USDC, ata(alice.publicKey), mintAuthority.publicKey, 10n * MIN),
    createMintToInstruction(USDC, ata(bob.publicKey), mintAuthority.publicKey, 10n * MIN),
    createMintToInstruction(USDC, ata(vault(YIELD)), mintAuthority.publicKey, 1_000n * MIN),
  ], mintAuthority);

  console.log("\n## Registry and fixtures");
  await q(`delete from chains where id = 103`).catch(() => {});
  await q(
    `insert into chains (id, chain_name, chain_type, rpc_urls, block_explorer_urls, chain_symbol, is_testnet, deposit_contract_address, deposit_contract_start_block, yield_safe_address, principal_safe_address, updated_at)
     values (103, 'Solana Devnet', 'SOLANA', $1, '[]', 'SOL', true, $2, 0, $3, $4, now())`,
    [JSON.stringify([`http://127.0.0.1:${PORT}`]), DEP.toBase58(), vault(YIELD).toBase58(), vault(PRINCIPAL).toBase58()],
  );
  const [base] = await q(`select * from pools where chain_id = 84532 and not is_legacy and pool_status = 'OPEN' limit 1`);
  const poolId = randomUUID();
  const pool = { ...base, id: poolId, pool_name: "Solana USDC Vault", chain_id: 103, stable_coin_address: USDC.toBase58(), stable_coin_symbol: "USDC", stable_coin_decimals: 6, pool_address: vault(TREASURY).toBase58(), vault_admin_wallet: vault(TREASURY).toBase58(), deposit_contract_address: null, last_processed_block: null, created_at: new Date(), updated_at: new Date() };
  const cols = Object.keys(pool);
  await q(`insert into pools (${cols.map((c) => `"${c}"`).join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})`, cols.map((c) => pool[c]));
  for (const cycle of await q(`select * from lock_cycles where pool_id = $1 and is_active`, [base.id])) {
    const row = { ...cycle, id: randomUUID(), pool_id: poolId, whitelist: null, available_until: null, created_at: new Date(), updated_at: new Date() };
    const cc = Object.keys(row);
    await q(`insert into lock_cycles (${cc.map((c) => `"${c}"`).join(",")}) values (${cc.map((_, i) => `$${i + 1}`).join(",")})`, cc.map((c) => row[c]));
  }
  const users = Object.fromEntries((await q(`select id, email from users where email in ('alice@decentral.demo','bob@decentral.demo')`)).map((u: any) => [u.email.split("@")[0], u.id]));
  for (const [name, key] of [["alice", alice], ["bob", bob]] as const) {
    await q(`insert into user_wallets (id, user_id, wallet_address, chain_id, provider, is_verified, verified_at, updated_at) values ($1, $2, $3, 103, 'MANUAL', true, now(), now())`, [randomUUID(), users[name], key.publicKey.toBase58()]);
  }
  check("chain 103, Solana pool, cycles and base58 wallets registered", true, `pool ${poolId}`);

  const admin = await login("admin@decentral.demo", "admin12345");
  const aliceT = await login("alice@decentral.demo", "demo12345");
  const bobT = await login("bob@decentral.demo", "demo12345");
  const cycles = (await api("GET", `/pools/${poolId}/lock-cycles`, undefined, aliceT)).body as any[];
  const cycle = cycles.find((c) => c.is_active && c.exit_window_days === null) ?? cycles.find((c) => c.is_active);
  check("pool exposes an active lock cycle", !!cycle, `${cycle?.lock_days} days`);

  const intent = (token: string, wallet: string, amount: bigint) =>
    api("POST", "/positions/intent", { pool_id: poolId, investor_wallet: wallet, amount: amount.toString(), lock_cycle_id: cycle.id }, token);
  const depositIx = (lp: Keypair, amount: bigint, refHex: string) =>
    dep.methods.deposit(new BN(amount.toString()), [...Buffer.from(refHex.slice(2), "hex")])
      .accountsStrict({ lp: lp.publicKey, config: pda([Buffer.from("config")], DEP), mint: USDC, lpToken: ata(lp.publicKey), treasuryToken: ata(vault(TREASURY)), tokenProgram: TOKEN_PROGRAM_ID, eventAuthority: eventAuthority(DEP), program: DEP })
      .instruction();
  const position = async (id: string, token: string) => (await api("GET", `/positions/${id}`, undefined, token)).body;
  const cron = (path: string) => api("GET", `/cron/${path}`, undefined, CRON);

  console.log("\n## Intents");
  await until("config finalized", async () => (await conn.getProgramAccounts(DEP, { commitment: "finalized" })).length > 0);
  const below = await intent(aliceT, alice.publicKey.toBase58(), MIN - 1n);
  check("intent below the program minimum is refused with 422", below.status === 422, `${below.status} ${below.body?.error}`);
  const evm = await intent(aliceT, "0x" + "ab".repeat(20), MIN);
  check("an EVM wallet on the Solana pool is refused", evm.status === 422 || evm.status === 403, `${evm.status} ${evm.body?.error}`);
  const foreignWallet = await intent(aliceT, bob.publicKey.toBase58(), MIN);
  check("another user's Solana wallet is refused", foreignWallet.status >= 400 && foreignWallet.status < 500, `${foreignWallet.status} ${foreignWallet.body?.error}`);

  const a = await intent(aliceT, alice.publicKey.toBase58(), MIN);
  if (!check("intent A created", a.status === 201, `${a.status} ${a.text}`)) throw new Error("stop");
  check("intent returns base58 program and mint as on chain", a.body.depositContract === DEP.toBase58() && a.body.token === USDC.toBase58() && a.body.chainId === 103, `${a.body.depositContract} ${a.body.token}`);

  console.log("\n## Deposit fast path (deposit-tx)");
  const sigA = await send([await depositIx(alice, MIN, a.body.ref)], alice);
  const early = await api("POST", `/positions/${a.body.positionId}/deposit-tx`, { tx_hash: sigA }, aliceT);
  check("deposit-tx before finality answers 409, not an error", early.status === 409 || early.status === 200, `${early.status} ${early.body?.error ?? early.body?.status}`);
  const activeA = await until("A finalized", async () => {
    const r = await api("POST", `/positions/${a.body.positionId}/deposit-tx`, { tx_hash: sigA }, aliceT);
    return r.status === 200 && r.body.status === "ACTIVE" ? r.body : null;
  });
  check("deposit-tx activates A once finalized", !!activeA, activeA?.status);
  check("principal from the event, signature and wallet kept as on chain", activeA?.principal_amount === MIN.toString() && activeA?.deposit_tx_hash === sigA && activeA?.investor_wallet === alice.publicKey.toBase58(), `${activeA?.principal_amount} ${activeA?.deposit_tx_hash?.slice(0, 12)}`);
  const repeat = await api("POST", `/positions/${a.body.positionId}/deposit-tx`, { tx_hash: sigA }, aliceT);
  check("repeating deposit-tx is idempotent", repeat.status === 200 && repeat.body.status === "ACTIVE", `${repeat.status}`);
  const foreign = await api("POST", `/positions/${a.body.positionId}/deposit-tx`, { tx_hash: sigA }, bobT);
  check("non-owner sees 404", foreign.status === 404, `${foreign.status}`);
  const events = await q(`select count(*)::int n from pool_events where transaction_hash = $1`, [sigA]);
  check("one pool_events row for the deposit", events[0].n === 1, `${events[0].n}`);

  console.log("\n## Deposit sweep (cron/solana-sync)");
  const b = await intent(aliceT, alice.publicKey.toBase58(), 2n * MIN);
  check("intent B created", b.status === 201, `${b.status}`);
  const sigB = await send([await depositIx(alice, 2n * MIN, b.body.ref)], alice);
  const c = await intent(bobT, bob.publicKey.toBase58(), MIN);
  check("intent C created", c.status === 201, `${c.status}`);
  let sigC = "";
  try {
    await send([await depositIx(bob, MIN, c.body.ref), SystemProgram.transfer({ fromPubkey: bob.publicKey, toPubkey: alice.publicKey, lamports: 1_000 * LAMPORTS_PER_SOL })], bob);
  } catch (e: any) {
    sigC = e.sig;
  }
  check("failed deposit C landed with an error", !!sigC, sigC.slice(0, 12));
  const orphanRef = "0x" + Buffer.from(Keypair.generate().publicKey.toBytes()).toString("hex");
  const sigOrphan = await send([await depositIx(bob, MIN, orphanRef)], bob);
  const swept = await until("B swept", async () => {
    const r = await cron("solana-sync");
    if (r.status !== 200) { console.log(`  solana-sync ${r.status} ${r.text.slice(0, 200)}`); return null; }
    const p = await position(b.body.positionId, aliceT);
    return p.status === "ACTIVE" ? p : null;
  });
  check("cron/solana-sync activates B without a report", !!swept && swept.principal_amount === (2n * MIN).toString(), `${swept?.status} ${swept?.principal_amount}`);
  const pc = await position(c.body.positionId, bobT);
  check("failed deposit C stays PENDING after the sweep", pc.status === "PENDING", pc.status);
  const cReport = await until("C finalized", async () => {
    const r = await api("POST", `/positions/${c.body.positionId}/deposit-tx`, { tx_hash: sigC }, bobT);
    return /not finalized/.test(r.body?.error ?? "") ? null : r;
  });
  check("deposit-tx with the failed signature is refused as failed", cReport?.status === 409 && /failed/.test(cReport.body?.error), `${cReport?.status} ${cReport?.body?.error}`);
  check("C still PENDING after the report", (await position(c.body.positionId, bobT)).status === "PENDING");
  const orphanRows = await q(`select count(*)::int n from pool_events where transaction_hash = $1`, [sigOrphan]);
  const orphanPos = await q(`select count(*)::int n from positions where onchain_ref = $1`, [orphanRef]);
  check("unknown-ref deposit is skipped: no event, no position (as on EVM)", orphanRows[0].n === 0 && orphanPos[0].n === 0, `${orphanRows[0].n} event(s) ${orphanPos[0].n} position(s)`);
  const again = await cron("solana-sync");
  const dupes = await q(`select transaction_hash, log_index, count(*)::int n from pool_events group by 1,2 having count(*) > 1`);
  check("a second sweep adds no duplicate events", again.status === 200 && dupes.length === 0, `${dupes.length} duplicates`);

  console.log("\n## Yield batch through Squads CSV");
  const shift = "100 days";
  await q(`update positions set locked_at = locked_at - $2::interval, lock_until = lock_until - $2::interval, deposited_at = deposited_at - $2::interval, original_deposit_at = original_deposit_at - $2::interval, created_at = created_at - $2::interval where id = any($1)`, [[a.body.positionId, b.body.positionId], shift]);
  const assembly = await cron("yield-assembly");
  check("cron/yield-assembly runs", assembly.status === 200, `${assembly.status} ${assembly.text.slice(0, 300)}`);
  const solBatches = async () => (await q(`select batch_id as id, status, items, paid, failed from batches where chain_id = 103 order by created_at`));
  const first = (await solBatches()).at(-1);
  if (!check("a Solana yield batch was assembled", !!first, JSON.stringify(first))) throw new Error("stop");
  const detail = (await api("GET", `/admin/batches/${first.id}`, undefined, admin)).body;
  check("batch carries both coupons of A and B", detail.payments?.length === 2, `${detail.payments?.length} items`);
  const approve = await api("POST", `/admin/batches/${first.id}/approve`, undefined, admin);
  check("batch approved", approve.status === 200, `${approve.status} ${approve.body?.status ?? approve.body?.error}`);
  const csv = await api("GET", `/admin/batches/${first.id}/squads-csv`, undefined, admin);
  const lines = csv.text.trim().split("\n");
  check("squads-csv header is token_address,receiver,amount", lines[0] === "token_address,receiver,amount", lines[0]);
  const rows = lines.slice(1).map((l) => { const [token, receiver, amount] = l.split(","); return { token, receiver, amount }; });
  check("rows pay USDC to alice's base58 wallet", rows.length === 2 && rows.every((r) => r.token === USDC.toBase58() && r.receiver === alice.publicKey.toBase58()), JSON.stringify(rows));
  const claimed = (await solBatches()).find((x: any) => x.id === first.id);
  check("export claims the batch (EXECUTING)", claimed.status === "EXECUTING", claimed.status);
  const csvAgain = await api("GET", `/admin/batches/${first.id}/squads-csv`, undefined, admin);
  check("re-export while EXECUTING returns the same CSV", csvAgain.status === 200 && csvAgain.text === csv.text, `${csvAgain.status}`);

  const pay = (row: { token: string; receiver: string; amount: string }) => {
    const base = BigInt(Math.round(Number(row.amount) * 1e6));
    const to = new PublicKey(row.receiver);
    return viaVault(YIELD, [
      createAssociatedTokenAccountIdempotentInstruction(vault(YIELD), ata(to), to, USDC),
      createTransferCheckedInstruction(ata(vault(YIELD)), USDC, ata(to), vault(YIELD), base, 6),
    ]);
  };
  const before = (await getAccount(conn, ata(alice.publicKey))).amount;
  await pay(rows[0]);
  const after = (await getAccount(conn, ata(alice.publicKey))).amount;
  check("first CSV row executed from the yield vault", after - before === BigInt(Math.round(Number(rows[0].amount) * 1e6)), `${after - before}`);
  const partial = await until("partial reconcile", async () => {
    const r = await api("POST", `/admin/batches/${first.id}/reconcile`, {}, admin);
    const row = (await solBatches()).find((x: any) => x.id === first.id);
    return r.status === 200 && row.paid === 1 ? row : null;
  });
  check("reconcile marks one of two items paid, batch stays EXECUTING", partial?.paid === 1 && partial?.status === "EXECUTING", JSON.stringify(partial));

  if (PAUSE) {
    console.log(`\nPAUSED at the partial batch ${first.id}; create ${PAUSE} to continue`);
    while (!existsSync(PAUSE)) await sleep(1000);
  }

  const close = await api("POST", `/admin/batches/${first.id}/cancel`, undefined, admin);
  const closed = (await solBatches()).find((x: any) => x.id === first.id);
  check("cancel closes the partial batch as PARTIAL", close.status === 200 && closed.status === "PARTIAL" && closed.failed === 1, `${close.status} ${close.text.slice(0, 120)} ${JSON.stringify(closed)}`);
  const requeued = await q(`select count(*)::int n from yield_accruals where position_id = any($1) and status = 'ELIGIBLE' and batch_id is null and paid_at is null`, [[a.body.positionId, b.body.positionId]]).catch((e) => [{ n: -1, e: String(e) }]);
  check("the unpaid coupon is back in the queue", requeued[0].n === 1, JSON.stringify(requeued[0]));

  const reassembly = await cron("yield-assembly");
  const second = (await solBatches()).find((x: any) => x.id !== first.id && x.status === "PENDING");
  check("re-assembly puts the returned coupon in a new batch", reassembly.status === 200 && second?.items === 1, JSON.stringify(second));
  if (second) {
    await api("POST", `/admin/batches/${second.id}/approve`, undefined, admin);
    const csv2 = await api("GET", `/admin/batches/${second.id}/squads-csv`, undefined, admin);
    const row2 = csv2.text.trim().split("\n").slice(1).map((l) => { const [token, receiver, amount] = l.split(","); return { token, receiver, amount }; });
    check("new CSV carries the unpaid amount", row2.length === 1 && row2[0].amount !== rows[0].amount, JSON.stringify(row2));
    await pay(row2[0]);
    const executed = await until("cron reconciles the batch", async () => {
      await cron("solana-sync");
      const row = (await solBatches()).find((x: any) => x.id === second.id);
      return row.status === "EXECUTED" ? row : null;
    });
    check("cron/solana-sync reconciles the full batch to EXECUTED", executed?.paid === 1, JSON.stringify(executed));
    const firstAfter = (await solBatches()).find((x: any) => x.id === first.id);
    check("the closed batch is not reopened by the sweep", firstAfter.status === "PARTIAL" && firstAfter.paid === 1, JSON.stringify(firstAfter));
    const payouts = await q(`select count(*)::int n from pool_events where event_type = 'YIELD_PAID' and position_id = any($1)`, [[a.body.positionId, b.body.positionId]]).catch(() => [{ n: -1 }]);
    check("exactly two yield payments indexed", payouts[0].n === 2, `${payouts[0].n}`);
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(` - ${f.name}: ${f.detail}`);
  exitCode = failed.length === 0 ? 0 : 1;
} catch (e) {
  console.error(e);
} finally {
  await db.end();
  L.stop();
  process.exit(exitCode);
}
