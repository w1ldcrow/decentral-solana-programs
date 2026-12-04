use decentral_payout::BatchExecuted;
use decentral_tests::*;
use std::collections::{HashMap, HashSet};

struct Model {
    dep_paused: bool,
    pay_paused: bool,
    executed: HashSet<[u8; 32]>,
    frozen: HashSet<Pubkey>,
    bal: HashMap<Pubkey, u64>,
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[test]
fn invariant_zero_custody_and_model_agreement() {
    for seed in [1u64, 0xDEADBEEF, 0x5EED_0003] {
        run(seed, 250);
    }
}

fn run(seed: u64, ops: usize) {
    let mut rng = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
    let mut env = Env::ready();
    let (t, y, p) = (
        env.treasury.pubkey(),
        env.yield_vault.pubkey(),
        env.principal_vault.pubkey(),
    );
    let mut m = Model {
        dep_paused: false,
        pay_paused: false,
        executed: HashSet::new(),
        frozen: HashSet::new(),
        bal: HashMap::new(),
    };

    let fund = 1_000_000_000_000u64;
    m.bal.insert(ata(&y, &USDC), 0);
    m.bal.insert(ata(&p, &USDC), 0);
    m.bal.insert(ata(&t, &USDC), 0);
    for v in [y, p] {
        env.fund(&USDC, &v, fund);
        m.bal.insert(ata(&v, &USDC), fund);
    }
    let lps: Vec<Keypair> = (0..20).map(|_| env.lp()).collect();
    for lp in &lps {
        let a = env.fund(&USDC, &lp.pubkey(), 50 * MIN);
        m.bal.insert(a, 50 * MIN);
    }

    for _ in 0..ops {
        match rng.below(10) {
            0..=3 => {
                let lp = &lps[rng.below(lps.len() as u64) as usize];
                let amount = MIN - 1_000 + rng.below(3 * MIN);
                let a = ata(&lp.pubkey(), &USDC);
                let ok =
                    !m.dep_paused && amount >= MIN && !m.frozen.contains(&a) && m.bal[&a] >= amount;
                let res = env.send(
                    &[dep::deposit(
                        &lp.pubkey(),
                        &USDC,
                        &t,
                        amount,
                        r(1 + rng.below(1 << 20)),
                    )],
                    lp,
                );
                assert_eq!(res.is_ok(), ok, "deposit {res:?}");
                if ok {
                    *m.bal.get_mut(&a).unwrap() -= amount;
                    *m.bal.get_mut(&ata(&t, &USDC)).unwrap() += amount;
                }
            }
            4..=7 => {
                let is_yield = rng.below(2) == 0;
                let vault = if is_yield { y } else { p };
                let src = ata(&vault, &USDC);
                let id = r(1 + rng.below(40));
                let n = 1 + rng.below(15) as usize;
                let batch: Vec<Payment> = (0..n)
                    .map(|i| {
                        let lp = lps[rng.below(lps.len() as u64) as usize].pubkey();
                        if rng.below(20) == 0 {
                            let a = ata(&lp, &USDC);
                            if m.frozen.insert(a) {
                                env.freeze(&USDC, &a);
                            }
                        }
                        payment(lp, 1 + rng.below(1_000_000), i as u64 + 1)
                    })
                    .collect();
                let ok = !m.pay_paused && !m.executed.contains(&id);
                let res = env.pay(is_yield, &USDC, id, batch.clone());
                assert_eq!(res.is_ok(), ok, "payout {res:?}");
                if ok {
                    m.executed.insert(id);
                    let (mut paid, mut total) = (0, 0);
                    for pmt in &batch {
                        let a = ata(&pmt.lp, &USDC);
                        if !m.frozen.contains(&a) && m.bal[&src] >= pmt.amount {
                            *m.bal.get_mut(&src).unwrap() -= pmt.amount;
                            *m.bal.get_mut(&a).unwrap() += pmt.amount;
                            paid += 1;
                            total += pmt.amount;
                        }
                    }
                    let b = &events::<BatchExecuted>(&res.unwrap())[0];
                    assert_eq!(
                        (b.items, b.paid, b.failed, b.total),
                        (n as u64, paid, n as u64 - paid, total)
                    );
                }
            }
            _ => {
                let callers = [
                    env.guardian.insecure_clone(),
                    env.treasury.insecure_clone(),
                    lps[0].insecure_clone(),
                ];
                let who = &callers[rng.below(3) as usize];
                let flag = rng.below(2) == 0;
                let ok_pay = who.pubkey() == env.guardian.pubkey();
                assert_eq!(
                    env.send(&[pay::set_paused(&who.pubkey(), flag)], who)
                        .is_ok(),
                    ok_pay
                );
                if ok_pay {
                    m.pay_paused = flag;
                }
                let ok_dep = who.pubkey() == t;
                assert_eq!(
                    env.send(&[dep::set_paused(&who.pubkey(), flag)], who)
                        .is_ok(),
                    ok_dep
                );
                if ok_dep {
                    m.dep_paused = flag;
                }
            }
        }

        for (acct, want) in &m.bal {
            assert_eq!(balance(&env.svm, acct), *want, "model drift on {acct}");
        }
        for owner in [
            dep::config(),
            pay::config(),
            decentral_deposit::ID,
            decentral_payout::ID,
        ] {
            assert!(
                env.svm.get_account(&ata(&owner, &USDC)).is_none(),
                "INV-ZERO-CUSTODY"
            );
        }
    }
}
