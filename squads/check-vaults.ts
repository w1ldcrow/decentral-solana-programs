import { Connection, PublicKey } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
};

const conn = new Connection(env("RPC_URL"), "confirmed");
const roles = ["TREASURY", "YIELD", "PRINCIPAL", "GUARDIAN"].map((role) => {
  const [ms, index] = env(`${role}_MULTISIG`).split(":");
  return { role, address: new PublicKey(env(`${role}_VAULT`)), multisigPda: new PublicKey(ms), index: Number(index ?? 0) };
});

let ok = true;
const fail = (msg: string) => {
  ok = false;
  console.log(`FAIL ${msg}`);
};

for (const r of roles) {
  const [derived] = multisig.getVaultPda({ multisigPda: r.multisigPda, index: r.index });
  if (!derived.equals(r.address)) fail(`${r.role}: ${r.address} is not vault ${r.index} of ${r.multisigPda} (expected ${derived})`);
  if (PublicKey.isOnCurve(r.address.toBytes())) fail(`${r.role}: ${r.address} is on the ed25519 curve, so it is a plain wallet, not a PDA`);
  const info = await conn.getAccountInfo(r.multisigPda);
  if (!info || !info.owner.equals(multisig.PROGRAM_ID)) {
    fail(`${r.role}: ${r.multisigPda} is not owned by the Squads v4 program`);
    continue;
  }
  const [m] = multisig.accounts.Multisig.fromAccountInfo(info);
  const vaultInfo = await conn.getAccountInfo(r.address);
  console.log(`${r.role}: vault ${r.address} = multisig ${r.multisigPda} index ${r.index}; threshold ${m.threshold}/${m.members.length}; timeLock ${m.timeLock}s; configAuthority ${m.configAuthority}; vault SOL ${(vaultInfo?.lamports ?? 0) / 1e9}`);
  if (m.threshold < 2) fail(`${r.role}: threshold ${m.threshold} < 2`);
  if (!m.configAuthority.equals(PublicKey.default)) fail(`${r.role}: controlled multisig (configAuthority ${m.configAuthority}); expected autonomous`);
}

const keys = roles.map((r) => r.address.toBase58());
if (new Set(keys).size !== keys.length) fail("role addresses must all differ");
console.log(ok ? "OK all four roles are Squads v4 vault PDAs" : "NOT OK");
process.exit(ok ? 0 : 1);
