import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import anchor from "@anchor-lang/core";
import * as multisig from "@sqds/multisig";

const { AnchorProvider, BN, Program, Wallet } = anchor;

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
};

const ROOT = new URL("..", import.meta.url).pathname;
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const USDT = new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
const MIN = new BN("1000000000");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const conn = new Connection(env("RPC_URL"), "confirmed");
const deployer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(env("DEPLOYER_KEYPAIR"), "utf8"))));
const provider = new AnchorProvider(conn, new Wallet(deployer), { commitment: "confirmed" });
const idl = (name: string) => JSON.parse(readFileSync(join(ROOT, `target/idl/${name}.json`), "utf8"));
const dep = new Program(idl("decentral_deposit"), provider);
const pda = (seed: string, program: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed)], program)[0];
const programData = (id: PublicKey) => PublicKey.findProgramAddressSync([id.toBuffer()], LOADER)[0];
const common = (id: PublicKey) => ({
  authority: deployer.publicKey, config: pda("config", id), programData: programData(id),
  systemProgram: SystemProgram.programId, eventAuthority: pda("__event_authority", id), program: id,
});

const treasury = new PublicKey(env("TREASURY_VAULT"));
const [treasuryMultisig, treasuryIndex] = env("TREASURY_MULTISIG").split(":");
const [derivedTreasury] = multisig.getVaultPda({ multisigPda: new PublicKey(treasuryMultisig), index: Number(treasuryIndex ?? 0) });
if (!derivedTreasury.equals(treasury)) throw new Error(`TREASURY_VAULT ${treasury} is not vault ${treasuryIndex ?? 0} of ${treasuryMultisig} (expected ${derivedTreasury})`);
if (PublicKey.isOnCurve(treasury.toBytes())) throw new Error(`TREASURY_VAULT ${treasury} is on the ed25519 curve: a plain wallet, not a Squads vault PDA`);

console.log(`deployer ${deployer.publicKey}\ndeposit ${dep.programId} treasury ${treasury} = vault ${treasuryIndex ?? 0} of multisig ${treasuryMultisig}\nmints USDC ${USDC} USDT ${USDT}\ndeposit min ${MIN} base units each = ${MIN.divn(1_000_000)} USDC / USDT at 6 decimals`);
if (process.env.CONFIRM !== "yes") {
  console.log("dry run; set CONFIRM=yes to send");
  process.exit(0);
}

const tx = new Transaction().add(
  await dep.methods.initialize(treasury, [{ mint: USDC, min: MIN }, { mint: USDT, min: MIN }]).accountsStrict(common(dep.programId)).instruction(),
);
console.log(`initialized: ${await sendAndConfirmTransaction(conn, tx, [deployer])}`);
console.log(JSON.stringify({ deposit: await dep.account.config.fetch(pda("config", dep.programId)) }, null, 2));
