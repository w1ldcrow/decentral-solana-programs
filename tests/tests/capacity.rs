use decentral_payout::BatchExecuted;
use decentral_tests::*;
use solana_message::{v0, AddressLookupTableAccount, Message, VersionedMessage};

const PACKET: usize = 1232;

fn tx_size(msg: VersionedMessage) -> usize {
    1 + 64 + msg.serialize().len()
}

fn sizes(env: &Env, ixs: &[Instruction]) -> (usize, usize) {
    let payer = env.yield_vault.pubkey();
    let bh = env.svm.latest_blockhash();
    let legacy = tx_size(VersionedMessage::Legacy(Message::new_with_blockhash(
        ixs,
        Some(&payer),
        &bh,
    )));
    let mut addresses: Vec<Pubkey> = ixs
        .iter()
        .flat_map(|ix| ix.accounts.iter().map(|a| a.pubkey))
        .collect();
    addresses.sort();
    addresses.dedup();
    addresses.retain(|a| *a != payer);
    let table = AddressLookupTableAccount {
        key: Pubkey::new_unique(),
        addresses,
    };
    let v0 = tx_size(VersionedMessage::V0(
        v0::Message::try_compile(&payer, ixs, &[table], bh).unwrap(),
    ));
    (legacy, v0)
}

fn run(n: usize, all_paid: bool) -> (Result<u64, String>, usize, usize) {
    let mut env = Env::ready();
    let y = env.yield_vault.pubkey();
    env.fund(&USDC, &y, 1_000_000_000_000);
    let batch: Vec<Payment> = (0..n)
        .map(|i| {
            let lp = Pubkey::new_unique();
            if all_paid {
                env.ata(&USDC, &lp);
            }
            payment(lp, 1_000_000, i as u64 + 1)
        })
        .collect();
    let ixs = [
        cu_limit(1_400_000),
        pay::pay(true, &y, &USDC, r(0xC0FFEE), batch),
    ];
    let (legacy, v0) = sizes(&env, &ixs);
    let vault = env.yield_vault.insecure_clone();
    let res = send(&mut env.svm, &ixs, &vault, &[]);
    let res = res
        .map(|m| {
            assert_eq!(events::<BatchExecuted>(&m)[0].items, n as u64);
            m.compute_units_consumed
        })
        .map_err(|f| format!("{:?}", f.err));
    (res, legacy, v0)
}

#[test]
fn max_payments_per_transaction() {
    let mut last_ok = 0;
    let mut first_err = String::new();
    println!("items | legacy bytes | v0+ALT bytes | CU (all paid)");
    for n in 1..=40 {
        let (res, legacy, v0) = run(n, true);
        println!("{n:>5} | {legacy:>12} | {v0:>12} | {res:?}");
        match res {
            Ok(_) => last_ok = n,
            Err(e) => {
                first_err = e;
                break;
            }
        }
    }
    let legacy_max = (1..=40)
        .take_while(|&n| run(n, true).1 <= PACKET)
        .last()
        .unwrap();
    let v0_max = (1..=40)
        .take_while(|&n| run(n, true).2 <= PACKET)
        .last()
        .unwrap();
    println!("execution max (all paid) = {last_ok}, first failure: {first_err}");
    println!("size max: legacy = {legacy_max}, v0 + lookup table = {v0_max}");
    let (all_failed, _, _) = run(last_ok + 1, false);
    println!("{} all-failed items: {:?}", last_ok + 1, all_failed);
    assert_eq!(last_ok, 30);
    assert_eq!(legacy_max, 7);
    assert_eq!(v0_max, 12);
}
