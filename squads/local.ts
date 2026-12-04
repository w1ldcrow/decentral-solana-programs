import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionExpiredBlockheightExceededError,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { MintLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as multisig from "@sqds/multisig";
import anchor from "@anchor-lang/core";

const { AnchorProvider, Program, Wallet } = anchor;

export const ROOT = new URL("..", import.meta.url).pathname;
export const SQUADS = multisig.PROGRAM_ID;
export const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const USDT = new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
export const MIN = 1_000_000_000n;
export const depIdl = JSON.parse(readFileSync(join(ROOT, "target/idl/decentral_deposit.json"), "utf8"));
export const payIdl = JSON.parse(readFileSync(join(ROOT, "target/idl/decentral_payout.json"), "utf8"));
export const DEP = new PublicKey(depIdl.address);
export const PAY = new PublicKey(payIdl.address);
export const TREASURY = 0, YIELD = 1, PRINCIPAL = 2, GUARDIAN = 3;
const EVENT_IX_TAG_LE = Buffer.from("e445a52e51cb9a1d", "hex");

export const ref = (n: number) => {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(n >>> 0, 28);
  b.writeUInt32BE(Math.floor(n / 2 ** 32), 24);
  return [...b];
};
export const pda = (seeds: Buffer[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
export const ata = (owner: PublicKey, mint = USDC) => getAssociatedTokenAddressSync(mint, owner, true);
export const eventAuthority = (program: PublicKey) => pda([Buffer.from("__event_authority")], program);
export const batchPda = (id: number) => pda([Buffer.from("batch"), Buffer.from(ref(id))], PAY);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Payment = { lp: PublicKey; amount: bigint; ref: number };
export type Local = Awaited<ReturnType<typeof boot>>;

function writeMintAccount(path: string, mint: PublicKey, authority: PublicKey) {
  const data = Buffer.alloc(MintLayout.span);
  MintLayout.encode(
    { mintAuthorityOption: 1, mintAuthority: authority, supply: 0n, decimals: 6, isInitialized: true, freezeAuthorityOption: 1, freezeAuthority: authority },
    data,
  );
  writeFileSync(
    path,
    JSON.stringify({
      pubkey: mint.toBase58(),
      account: { lamports: 1_461_600, data: [data.toString("base64"), "base64"], owner: TOKEN_PROGRAM_ID.toBase58(), executable: false, rentEpoch: 0, space: data.length },
    }),
  );
}

export async function boot(opts: { port: number; squads: boolean }) {
  const { port } = opts;
  const dir = mkdtempSync(join(tmpdir(), "decentral-local-"));
  const deployer = Keypair.generate();
  const mintAuthority = Keypair.generate();
  const members = [Keypair.generate(), Keypair.generate()];
  const keyVaults = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const vault = (index: number) => (opts.squads ? multisig.getVaultPda({ multisigPda, index })[0] : keyVaults[index].publicKey);

  writeFileSync(join(dir, "deployer.json"), JSON.stringify([...deployer.secretKey]));
  writeMintAccount(join(dir, "usdc.json"), USDC, mintAuthority.publicKey);
  writeMintAccount(join(dir, "usdt.json"), USDT, mintAuthority.publicKey);
  const [programConfig] = multisig.getProgramConfigPda({});
  const clone = opts.squads ? ["--url", "mainnet-beta", "--clone-upgradeable-program", SQUADS.toBase58(), "--clone", programConfig.toBase58()] : [];
  const validator: ChildProcess = spawn("solana-test-validator", [
    "--reset", "--quiet", "--ledger", join(dir, "ledger"), "--rpc-port", String(port),
    "--faucet-port", String(port + 1000), "--gossip-port", String(port + 1100), "--dynamic-port-range", `${port + 1200}-${port + 1240}`,
    ...clone,
    "--upgradeable-program", DEP.toBase58(), join(ROOT, "target/deploy/decentral_deposit.so"), join(dir, "deployer.json"),
    "--upgradeable-program", PAY.toBase58(), join(ROOT, "target/deploy/decentral_payout.so"), join(dir, "deployer.json"),
    "--account", USDC.toBase58(), join(dir, "usdc.json"),
    "--account", USDT.toBase58(), join(dir, "usdt.json"),
  ], { stdio: "inherit" });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const conn = new Connection(rpcUrl, "confirmed");
  for (let i = 0; ; i++) {
    try { await conn.getLatestBlockhash(); break; } catch { if (i > 120) throw new Error("validator did not start"); await sleep(1000); }
  }
  async function airdrop(to: PublicKey, lamports: number, attempt = 1): Promise<void> {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    const signature = await conn.requestAirdrop(to, lamports);
    try {
      await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    } catch (e) {
      if (e instanceof TransactionExpiredBlockheightExceededError && attempt < 3) return airdrop(to, lamports, attempt + 1);
      throw e;
    }
  }
  for (const k of [deployer, mintAuthority, ...members, ...keyVaults]) await airdrop(k.publicKey, 100 * LAMPORTS_PER_SOL);
  const provider = new AnchorProvider(conn, new Wallet(deployer), { commitment: "confirmed" });
  const dep = new Program(depIdl, provider);
  const pay = new Program(payIdl, provider);

  async function send(ixs: TransactionInstruction[], payer: Keypair, signers: Keypair[] = [], alts: AddressLookupTableAccount[] = [], attempt = 1): Promise<string> {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(alts);
    const tx = new VersionedTransaction(msg);
    tx.sign([payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))]);
    const sig = await conn.sendTransaction(tx, { skipPreflight: true });
    let res;
    try {
      res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    } catch (e) {
      if (e instanceof TransactionExpiredBlockheightExceededError && attempt < 3) return send(ixs, payer, signers, alts, attempt + 1);
      throw e;
    }
    if (res.value.err) {
      const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      const err = new Error(`tx failed: ${JSON.stringify(res.value.err)}\n${t?.meta?.logMessages?.join("\n")}`);
      (err as any).logs = t?.meta?.logMessages ?? [];
      (err as any).sig = sig;
      throw err;
    }
    return sig;
  }

  async function events(sig: string, program: InstanceType<typeof Program>) {
    const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const keys = t!.transaction.message.getAccountKeys({ accountKeysFromLookups: t!.meta!.loadedAddresses });
    const out: { name: string; data: any }[] = [];
    for (const inner of t!.meta!.innerInstructions ?? []) {
      for (const ix of inner.instructions) {
        if (!keys.get(ix.programIdIndex)!.equals(program.programId)) continue;
        const data = Buffer.from(anchor.utils.bytes.bs58.decode(ix.data));
        if (!data.subarray(0, 8).equals(EVENT_IX_TAG_LE)) continue;
        const ev = program.coder.events.decode(data.subarray(8).toString("base64"));
        if (ev) out.push(ev);
      }
    }
    return out;
  }

  async function lookupTable(addresses: PublicKey[]) {
    const payer = members[0];
    const slot = await conn.getSlot("finalized");
    const [create, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
    await send([create], payer);
    for (let i = 0; i < addresses.length; i += 25) {
      await send([AddressLookupTableProgram.extendLookupTable({ lookupTable: table, authority: payer.publicKey, payer: payer.publicKey, addresses: addresses.slice(i, i + 25) })], payer);
    }
    await sleep(1000);
    return (await conn.getAddressLookupTable(table)).value!;
  }

  async function nextIndex() {
    const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, multisigPda);
    return BigInt(ms.transactionIndex.toString()) + 1n;
  }

  async function approveAndExecute(index: bigint, cu = 1_400_000) {
    await conn.confirmTransaction(await multisig.rpc.proposalCreate({ connection: conn, feePayer: members[0], creator: members[0], multisigPda, transactionIndex: index }), "confirmed");
    for (const m of members) {
      const sig = await multisig.rpc.proposalApprove({ connection: conn, feePayer: m, member: m, multisigPda, transactionIndex: index });
      await conn.confirmTransaction(sig, "confirmed");
    }
    const { instruction, lookupTableAccounts } = await multisig.instructions.vaultTransactionExecute({ connection: conn, multisigPda, transactionIndex: index, member: members[0].publicKey });
    return send([ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), instruction], members[0], [], lookupTableAccounts);
  }

  async function viaVault(vaultIndex: number, ixs: TransactionInstruction[], alts: AddressLookupTableAccount[] = []) {
    if (!opts.squads) return send(ixs, keyVaults[vaultIndex], [], alts);
    const index = await nextIndex();
    const { blockhash } = await conn.getLatestBlockhash();
    const transactionMessage = new TransactionMessage({ payerKey: vault(vaultIndex), recentBlockhash: blockhash, instructions: ixs });
    const sig = await multisig.rpc.vaultTransactionCreate({
      connection: conn, feePayer: members[0], multisigPda, transactionIndex: index, creator: members[0].publicKey,
      vaultIndex, ephemeralSigners: 0, transactionMessage, addressLookupTableAccounts: alts,
    });
    await conn.confirmTransaction(sig, "confirmed");
    return approveAndExecute(index);
  }

  async function viaVaultBuffered(vaultIndex: number, ixs: TransactionInstruction[], alts: AddressLookupTableAccount[]) {
    if (!opts.squads) return viaVault(vaultIndex, ixs, alts);
    const index = await nextIndex();
    const creator = members[0];
    const { blockhash } = await conn.getLatestBlockhash();
    const message = new TransactionMessage({ payerKey: vault(vaultIndex), recentBlockhash: blockhash, instructions: ixs });
    const bytes = Buffer.from(multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: alts, vaultPda: vault(vaultIndex) }));
    const bufferIndex = Number(index % 256n);
    const buffer = pda([Buffer.from("multisig"), multisigPda.toBuffer(), Buffer.from("transaction_buffer"), creator.publicKey.toBuffer(), Buffer.from([bufferIndex])], SQUADS);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))];
    const CHUNK = 900;
    await send([
      multisig.generated.createTransactionBufferCreateInstruction(
        { multisig: multisigPda, transactionBuffer: buffer, creator: creator.publicKey, rentPayer: creator.publicKey, systemProgram: SystemProgram.programId },
        { args: { bufferIndex, vaultIndex, finalBufferHash: hash, finalBufferSize: bytes.length, buffer: bytes.subarray(0, CHUNK) } },
      ),
    ], creator);
    for (let i = CHUNK; i < bytes.length; i += CHUNK) {
      await send([
        multisig.generated.createTransactionBufferExtendInstruction(
          { multisig: multisigPda, transactionBuffer: buffer, creator: creator.publicKey },
          { args: { buffer: bytes.subarray(i, i + CHUNK) } },
        ),
      ], creator);
    }
    const [transaction] = multisig.getTransactionPda({ multisigPda, index });
    await send([
      multisig.generated.createVaultTransactionCreateFromBufferInstruction(
        {
          vaultTransactionCreateItemMultisig: multisigPda,
          vaultTransactionCreateItemTransaction: transaction,
          vaultTransactionCreateItemCreator: creator.publicKey,
          vaultTransactionCreateItemRentPayer: creator.publicKey,
          vaultTransactionCreateItemSystemProgram: SystemProgram.programId,
          transactionBuffer: buffer,
          creator: creator.publicKey,
        },
        { args: { vaultIndex, ephemeralSigners: 0, transactionMessage: new Uint8Array([0, 0, 0, 0, 0, 0]), memo: null } },
      ),
    ], creator);
    return approveAndExecute(index);
  }

  async function payIx(method: "payYield" | "payPrincipal", vaultKey: PublicKey, batchId: number, payments: Payment[], mint = USDC) {
    const id = ref(batchId);
    const ix = await pay.methods[method](id, [])
      .accountsStrict({
        vault: vaultKey, config: pda([Buffer.from("config")], PAY), mint, source: ata(vaultKey, mint),
        batch: pda([Buffer.from("batch"), Buffer.from(id)], PAY), tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId, eventAuthority: eventAuthority(PAY), program: PAY,
      })
      .remainingAccounts(payments.map((p) => ({ pubkey: ata(p.lp, mint), isSigner: false, isWritable: true })))
      .instruction();
    const len = Buffer.alloc(4);
    len.writeUInt32LE(payments.length);
    const items = payments.map((p) => {
      const amount = Buffer.alloc(8);
      amount.writeBigUInt64LE(p.amount);
      return Buffer.concat([p.lp.toBuffer(), amount, Buffer.from(ref(p.ref))]);
    });
    ix.data = Buffer.concat([ix.data.subarray(0, 8 + 32), len, ...items]);
    return ix;
  }

  function roleEnv(overrides: Record<string, string> = {}) {
    const roles = { TREASURY, YIELD, PRINCIPAL, GUARDIAN };
    const out: Record<string, string> = { RPC_URL: rpcUrl };
    for (const [name, index] of Object.entries(roles)) {
      out[`${name}_VAULT`] = vault(index).toBase58();
      out[`${name}_MULTISIG`] = `${multisigPda.toBase58()}:${index}`;
    }
    return { ...out, ...overrides };
  }

  if (opts.squads) {
    const config = await multisig.accounts.ProgramConfig.fromAccountAddress(conn, programConfig);
    await multisig.rpc.multisigCreateV2({
      connection: conn, treasury: config.treasury, createKey, creator: members[0], multisigPda, configAuthority: null,
      threshold: 2, members: members.map((m) => ({ key: m.publicKey, permissions: multisig.types.Permissions.all() })),
      timeLock: 0, rentCollector: null, sendOptions: { skipPreflight: true },
    }).then((s) => conn.confirmTransaction(s, "confirmed"));
  }
  const programData = (id: PublicKey) => pda([id.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"));
  const common = (id: PublicKey) => ({ authority: deployer.publicKey, config: pda([Buffer.from("config")], id), programData: programData(id), systemProgram: SystemProgram.programId, eventAuthority: eventAuthority(id), program: id });
  if (opts.squads) {
    const init = spawnSync(process.execPath, [join(ROOT, "squads/initialize.ts")], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, ...roleEnv(), DEPLOYER_KEYPAIR: join(dir, "deployer.json"), CONFIRM: "yes" },
      encoding: "utf8",
    });
    if (init.status !== 0) throw new Error(init.stdout + init.stderr);
  } else {
    await send([await dep.methods.initialize(vault(TREASURY), [{ mint: USDC, min: new anchor.BN(MIN.toString()) }, { mint: USDT, min: new anchor.BN(MIN.toString()) }]).accountsStrict(common(DEP)).instruction()], deployer);
  }
  await send([await pay.methods.initialize(vault(YIELD), vault(PRINCIPAL), vault(GUARDIAN), [USDC, USDT]).accountsStrict(common(PAY)).instruction()], deployer);

  return {
    dir, conn, rpcUrl, dep, pay, deployer, mintAuthority, members, keyVaults, multisigPda, vault, validator,
    send, airdrop, events, lookupTable, viaVault, viaVaultBuffered, payIx, roleEnv,
    stop: () => validator.kill("SIGINT"),
  };
}
