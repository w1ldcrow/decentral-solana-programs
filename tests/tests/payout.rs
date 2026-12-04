use anchor_lang::error::ErrorCode as AnchorError;
use decentral_payout::{
    BatchExecuted, PausedSet, PaymentFailed, PayoutError, PrincipalPaid, TokenAllowed, YieldPaid,
};
use decentral_tests::*;
use litesvm_token::spl_token;

const BATCH: u64 = 0xBA7C;

struct Fx {
    env: Env,
    lps: [Pubkey; 3],
}

fn fx() -> Fx {
    let mut env = Env::ready();
    let (y, p) = (env.yield_vault.pubkey(), env.principal_vault.pubkey());
    for mint in [USDC, USDT] {
        env.fund(&mint, &y, 1_000_000_000_000);
        env.fund(&mint, &p, 1_000_000_000_000);
    }
    let lps = [
        Pubkey::new_unique(),
        Pubkey::new_unique(),
        Pubkey::new_unique(),
    ];
    for lp in &lps {
        for mint in [USDC, USDT] {
            env.ata(&mint, lp);
        }
    }
    Fx { env, lps }
}

impl Fx {
    fn batch3(&self) -> Vec<Payment> {
        vec![
            payment(self.lps[0], 100, 1),
            payment(self.lps[1], 200, 2),
            payment(self.lps[2], 300, 3),
        ]
    }
    fn bal(&self, owner: &Pubkey) -> u64 {
        balance(&self.env.svm, &ata(owner, &USDC))
    }
    fn executed(&self, id: u64) -> bool {
        self.env
            .svm
            .get_account(&pay::batch(&r(id)))
            .is_some_and(|a| a.owner == decentral_payout::ID)
    }
}

fn batch_event(meta: &TransactionMetadata) -> BatchExecuted {
    let ev = events::<BatchExecuted>(meta);
    assert_eq!(ev.len(), 1);
    ev.into_iter().next().unwrap()
}

#[test]
fn pay_yield_happy() {
    let mut f = fx();
    let meta = f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    assert_eq!(
        [f.bal(&f.lps[0]), f.bal(&f.lps[1]), f.bal(&f.lps[2])],
        [100, 200, 300]
    );
    let paid = events::<YieldPaid>(&meta);
    assert_eq!(paid.len(), 3);
    assert_eq!(
        (paid[1].lp, paid[1].mint, paid[1].amount, paid[1].r#ref),
        (f.lps[1], USDC, 200, r(2))
    );
    assert!(events::<PrincipalPaid>(&meta).is_empty());
    let b = batch_event(&meta);
    assert_eq!(
        (b.batch_id, b.safe, b.mint),
        (r(BATCH), f.env.yield_vault.pubkey(), USDC)
    );
    assert_eq!((b.items, b.paid, b.failed, b.total), (3, 3, 0, 600));
    assert!(
        f.env.svm.get_account(&ata(&pay::config(), &USDC)).is_none(),
        "router holds nothing"
    );
}

#[test]
fn pay_principal_happy() {
    let mut f = fx();
    let meta = f.env.pay(false, &USDC, r(BATCH), f.batch3()).unwrap();
    assert_eq!(f.bal(&f.lps[0]), 100);
    assert_eq!(f.bal(&f.lps[2]), 300);
    assert_eq!(events::<PrincipalPaid>(&meta).len(), 3);
    assert!(events::<YieldPaid>(&meta).is_empty());
    assert_eq!(batch_event(&meta).safe, f.env.principal_vault.pubkey());
}

#[test]
fn pay_yield_only_yield_safe() {
    let mut f = fx();
    let p = f.env.principal_vault.insecure_clone();
    let ix = pay::pay(true, &p.pubkey(), &USDC, r(BATCH), f.batch3());
    assert_err(f.env.send(&[ix], &p), PayoutError::NotYieldSafe);
}

#[test]
fn pay_principal_only_principal_safe() {
    let mut f = fx();
    let y = f.env.yield_vault.insecure_clone();
    let ix = pay::pay(false, &y.pubkey(), &USDC, r(BATCH), f.batch3());
    assert_err(f.env.send(&[ix], &y), PayoutError::NotPrincipalSafe);
}

#[test]
fn skip_failed_frozen_recipient() {
    let mut f = fx();
    let lp2 = ata(&f.lps[1], &USDC);
    f.env.freeze(&USDC, &lp2);
    let meta = f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    let failed = events::<PaymentFailed>(&meta);
    assert_eq!(failed.len(), 1);
    assert_eq!(
        (
            failed[0].lp,
            failed[0].mint,
            failed[0].amount,
            failed[0].r#ref
        ),
        (f.lps[1], USDC, 200, r(2))
    );
    assert_eq!(
        [f.bal(&f.lps[0]), f.bal(&f.lps[1]), f.bal(&f.lps[2])],
        [100, 0, 300]
    );
    let b = batch_event(&meta);
    assert_eq!((b.items, b.paid, b.failed, b.total), (3, 2, 1, 400));
}

#[test]
fn skip_failed_missing_recipient_account() {
    let mut f = fx();
    let fresh = Pubkey::new_unique();
    let batch = vec![payment(f.lps[0], 100, 1), payment(fresh, 200, 2)];
    let meta = f.env.pay(true, &USDC, r(BATCH), batch).unwrap();
    assert_eq!(events::<PaymentFailed>(&meta)[0].lp, fresh);
    assert_eq!(f.bal(&f.lps[0]), 100);
    assert!(f.env.svm.get_account(&ata(&fresh, &USDC)).is_none());
}

#[test]
fn skip_failed_recipient_changed_ata_owner() {
    let mut f = fx();
    let owner = f.env.lp();
    let a = f.env.ata(&USDC, &owner.pubkey());
    let ix = spl_token::instruction::set_authority(
        &spl_token::ID,
        &a,
        Some(&Pubkey::new_unique()),
        spl_token::instruction::AuthorityType::AccountOwner,
        &owner.pubkey(),
        &[],
    )
    .unwrap();
    f.env.send(&[ix], &owner).unwrap();
    let meta = f
        .env
        .pay(true, &USDC, r(BATCH), vec![payment(owner.pubkey(), 100, 1)])
        .unwrap();
    assert_eq!(events::<PaymentFailed>(&meta).len(), 1);
    assert_eq!(balance(&f.env.svm, &a), 0);
}

#[test]
fn skip_failed_insufficient_source_balance() {
    let mut f = fx();
    let y = f.env.yield_vault.insecure_clone();
    let src = ata(&y.pubkey(), &USDC);
    let sink = f.env.ata(&USDC, &Pubkey::new_unique());
    let drain = spl_token::instruction::transfer(
        &spl_token::ID,
        &src,
        &sink,
        &y.pubkey(),
        &[],
        balance(&f.env.svm, &src) - 250,
    )
    .unwrap();
    f.env.send(&[drain], &y).unwrap();
    let batch = vec![
        payment(f.lps[0], 100, 1),
        payment(f.lps[1], 200, 2),
        payment(f.lps[2], 150, 3),
    ];
    let meta = f.env.pay(true, &USDC, r(BATCH), batch).unwrap();
    let b = batch_event(&meta);
    assert_eq!((b.paid, b.failed, b.total), (2, 1, 250));
    assert_eq!(events::<PaymentFailed>(&meta)[0].lp, f.lps[1]);
    assert_eq!(balance(&f.env.svm, &src), 0);
}

#[test]
fn skip_failed_frozen_source_fails_every_item() {
    let mut f = fx();
    let src = ata(&f.env.yield_vault.pubkey(), &USDC);
    f.env.freeze(&USDC, &src);
    let meta = f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    let b = batch_event(&meta);
    assert_eq!((b.paid, b.failed, b.total), (0, 3, 0));
}

#[test]
fn duplicate_lp_in_batch_paid_twice() {
    let mut f = fx();
    let batch = vec![payment(f.lps[0], 100, 1), payment(f.lps[0], 50, 2)];
    let meta = f.env.pay(true, &USDC, r(BATCH), batch).unwrap();
    assert_eq!(f.bal(&f.lps[0]), 150);
    assert_eq!(batch_event(&meta).paid, 2);
}

#[test]
fn replay_same_batch_id_reverts() {
    let mut f = fx();
    f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    assert_err(
        f.env.pay(true, &USDC, r(BATCH), f.batch3()),
        PayoutError::BatchAlreadyExecuted,
    );
    assert_eq!(f.bal(&f.lps[0]), 100, "paid once");
    assert!(f.executed(BATCH));
}

#[test]
fn replay_guard_spans_both_flows() {
    let mut f = fx();
    f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    assert_err(
        f.env.pay(false, &USDC, r(BATCH), f.batch3()),
        PayoutError::BatchAlreadyExecuted,
    );
}

#[test]
fn replay_all_failed_batch_still_consumed() {
    let mut f = fx();
    for lp in f.lps {
        f.env.freeze(&USDC, &ata(&lp, &USDC));
    }
    f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    assert_err(
        f.env.pay(true, &USDC, r(BATCH), f.batch3()),
        PayoutError::BatchAlreadyExecuted,
    );
}

#[test]
fn replay_reverted_call_does_not_consume() {
    let mut f = fx();
    let g = f.env.guardian.insecure_clone();
    f.env
        .send(&[pay::set_paused(&g.pubkey(), true)], &g)
        .unwrap();
    assert_err(
        f.env.pay(true, &USDC, r(BATCH), f.batch3()),
        PayoutError::PayoutsPaused,
    );
    assert!(!f.executed(BATCH));
    f.env
        .send(&[pay::set_paused(&g.pubkey(), false)], &g)
        .unwrap();
    f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    assert_eq!(f.bal(&f.lps[2]), 300);
}

#[test]
fn replay_late_item_revert_does_not_consume() {
    let mut f = fx();
    let mut b = f.batch3();
    b[2].amount = 0;
    assert_err(f.env.pay(true, &USDC, r(BATCH), b), PayoutError::ZeroAmount);
    assert!(!f.executed(BATCH));
    assert_eq!(f.bal(&f.lps[0]), 0, "earlier items rolled back");
}

#[test]
fn replay_distinct_batch_ids_pay_independently() {
    let mut f = fx();
    f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    f.env.pay(true, &USDC, r(0xBA7D), f.batch3()).unwrap();
    assert_eq!(f.bal(&f.lps[0]), 200);
}

#[test]
fn replay_prefunded_batch_pda_does_not_block() {
    let mut f = fx();
    let pda = pay::batch(&r(BATCH));
    let grief = f.env.svm.minimum_balance_for_rent_exemption(0);
    f.env.svm.airdrop(&pda, grief).unwrap();
    f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    assert!(f.executed(BATCH));
    assert_err(
        f.env.pay(true, &USDC, r(BATCH), f.batch3()),
        PayoutError::BatchAlreadyExecuted,
    );
}

#[test]
fn batch_rent_paid_by_vault() {
    let mut f = fx();
    let y = f.env.yield_vault.pubkey();
    let before = f.env.svm.get_balance(&y).unwrap();
    f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    let rent = f.env.svm.minimum_balance_for_rent_exemption(8);
    assert_eq!(
        f.env
            .svm
            .get_account(&pay::batch(&r(BATCH)))
            .unwrap()
            .lamports,
        rent
    );
    assert!(before - f.env.svm.get_balance(&y).unwrap() >= rent);
}

#[test]
fn revert_zero_batch_id() {
    let mut f = fx();
    assert_err(
        f.env.pay(true, &USDC, [0u8; 32], f.batch3()),
        PayoutError::ZeroBatchId,
    );
}

#[test]
fn revert_empty_batch() {
    let mut f = fx();
    assert_err(
        f.env.pay(true, &USDC, r(BATCH), vec![]),
        PayoutError::EmptyBatch,
    );
}

#[test]
fn revert_zero_ref() {
    let mut f = fx();
    let mut b = f.batch3();
    b[1].r#ref = [0u8; 32];
    assert_err(f.env.pay(true, &USDC, r(BATCH), b), PayoutError::ZeroRef);
}

#[test]
fn revert_token_not_a_mint() {
    let mut f = fx();
    let y = f.env.yield_vault.insecure_clone();
    let eoa = f.env.lp().pubkey();
    let ix = pay::pay_from(
        true,
        &y.pubkey(),
        &eoa,
        ata(&y.pubkey(), &USDC),
        r(BATCH),
        f.batch3(),
    );
    assert_err(
        f.env.send(&[ix], &y),
        AnchorError::AccountOwnedByWrongProgram,
    );
}

#[test]
fn revert_recipient_not_lp_ata() {
    let mut f = fx();
    let y = f.env.yield_vault.insecure_clone();
    let mut ix = pay::pay(true, &y.pubkey(), &USDC, r(BATCH), f.batch3());
    let n = ix.accounts.len();
    ix.accounts[n - 1].pubkey = ata(&f.lps[0], &USDC);
    assert_err(
        f.env.send(&[cu_limit(1_400_000), ix], &y),
        PayoutError::InvalidRecipient,
    );
}

#[test]
fn revert_recipient_count_mismatch() {
    let mut f = fx();
    let y = f.env.yield_vault.insecure_clone();
    let mut ix = pay::pay(true, &y.pubkey(), &USDC, r(BATCH), f.batch3());
    ix.accounts.pop();
    assert_err(f.env.send(&[ix], &y), PayoutError::RecipientCountMismatch);
}

#[test]
fn revert_recipient_not_writable() {
    let mut f = fx();
    let y = f.env.yield_vault.insecure_clone();
    let mut ix = pay::pay(true, &y.pubkey(), &USDC, r(BATCH), f.batch3());
    let n = ix.accounts.len();
    ix.accounts[n - 1].is_writable = false;
    assert_err(f.env.send(&[ix], &y), PayoutError::InvalidRecipient);
}

#[test]
fn pause_blocks_payout() {
    let mut f = fx();
    let g = f.env.guardian.insecure_clone();
    let meta = f
        .env
        .send(&[pay::set_paused(&g.pubkey(), true)], &g)
        .unwrap();
    assert!(events::<PausedSet>(&meta)[0].paused);
    assert_err(
        f.env.pay(true, &USDC, r(BATCH), f.batch3()),
        PayoutError::PayoutsPaused,
    );
    assert_err(
        f.env.pay(false, &USDC, r(BATCH), f.batch3()),
        PayoutError::PayoutsPaused,
    );
}

#[test]
fn set_paused_only_guardian() {
    let mut f = fx();
    for k in [
        f.env.yield_vault.insecure_clone(),
        f.env.principal_vault.insecure_clone(),
        f.env.deployer.insecure_clone(),
    ] {
        assert_err(
            f.env.send(&[pay::set_paused(&k.pubkey(), true)], &k),
            PayoutError::NotGuardian,
        );
    }
}

#[test]
fn usdt_paid_as_success() {
    let mut f = fx();
    f.env.pay(true, &USDT, r(BATCH), f.batch3()).unwrap();
    assert_eq!(balance(&f.env.svm, &ata(&f.lps[0], &USDT)), 100);
    assert_eq!(balance(&f.env.svm, &ata(&f.lps[1], &USDT)), 200);
}

fn init(env: &mut Env, y: Pubkey, p: Pubkey, g: Pubkey, mints: Vec<Pubkey>) -> TxResult {
    let d = env.deployer.insecure_clone();
    env.send(&[pay::initialize(&d.pubkey(), y, p, g, mints)], &d)
}

#[test]
fn init_safes_equal() {
    let mut env = Env::new();
    let (y, g) = (env.yield_vault.pubkey(), env.guardian.pubkey());
    assert_err(init(&mut env, y, y, g, vec![USDC]), PayoutError::SafesEqual);
}

#[test]
fn init_zero_addr() {
    let mut env = Env::new();
    let (p, g) = (env.principal_vault.pubkey(), env.guardian.pubkey());
    assert_err(
        init(&mut env, Pubkey::default(), p, g, vec![USDC]),
        PayoutError::ZeroAddress,
    );
}

#[test]
fn init_guardian_is_safe() {
    let mut env = Env::new();
    let (y, p) = (env.yield_vault.pubkey(), env.principal_vault.pubkey());
    assert_err(
        init(&mut env, y, p, y, vec![USDC]),
        PayoutError::GuardianIsSafe,
    );
    assert_err(
        init(&mut env, y, p, p, vec![USDC]),
        PayoutError::GuardianIsSafe,
    );
}

#[test]
fn init_mint_list_checks() {
    let mut env = Env::new();
    assert_err(env.init_payout(vec![]), PayoutError::EmptyTokenList);
    assert_err(
        env.init_payout(vec![Pubkey::default()]),
        PayoutError::ZeroToken,
    );
    assert_err(
        env.init_payout(vec![USDC, USDT, USDC]),
        PayoutError::DuplicateToken,
    );
    assert_err(
        env.init_payout((0..9).map(|_| Pubkey::new_unique()).collect()),
        PayoutError::TooManyTokens,
    );
}

#[test]
fn init_only_upgrade_authority_once() {
    let mut env = Env::new();
    let attacker = env.lp();
    let (y, p, g) = (
        env.yield_vault.pubkey(),
        env.principal_vault.pubkey(),
        env.guardian.pubkey(),
    );
    let res = env.send(
        &[pay::initialize(&attacker.pubkey(), y, p, g, vec![USDC])],
        &attacker,
    );
    assert_err(res, PayoutError::NotUpgradeAuthority);
    let meta = env.init_payout(vec![USDC, USDT]).unwrap();
    assert_eq!(
        events::<TokenAllowed>(&meta)
            .iter()
            .map(|e| e.mint)
            .collect::<Vec<_>>(),
        vec![USDC, USDT]
    );
    assert!(env.init_payout(vec![USDC]).is_err());
}

#[test]
fn init_impossible_when_immutable() {
    let mut env = Env::new();
    set_upgrade_authority(&mut env.svm, &decentral_payout::ID, None);
    assert_err(
        env.init_payout(vec![USDC]),
        PayoutError::NotUpgradeAuthority,
    );
}

#[test]
fn fix_non_allowlisted_mint_rejected() {
    let mut f = fx();
    let bad = Pubkey::new_unique();
    let ma = f.env.mint_authority.pubkey();
    mint_at(&mut f.env.svm, bad, &ma, spl_token::ID);
    let y = f.env.yield_vault.pubkey();
    f.env.fund(&bad, &y, 1_000_000);
    for lp in f.lps {
        f.env.ata(&bad, &lp);
    }
    assert_err(
        f.env.pay(true, &bad, r(BATCH), f.batch3()),
        PayoutError::TokenNotAllowed,
    );
}

#[test]
fn fix_token_2022_mint_rejected_even_if_allowlisted() {
    let mut env = Env::new();
    let fee_mint = Pubkey::new_unique();
    let ma = env.mint_authority.pubkey();
    mint_at(&mut env.svm, fee_mint, &ma, TOKEN_2022);
    env.init_payout(vec![fee_mint]).unwrap();
    let y = env.yield_vault.insecure_clone();
    let ix = pay::pay_from(
        true,
        &y.pubkey(),
        &fee_mint,
        Pubkey::new_unique(),
        r(BATCH),
        vec![payment(Pubkey::new_unique(), 1, 1)],
    );
    assert_err(env.send(&[ix], &y), AnchorError::AccountOwnedByWrongProgram);
}

#[test]
fn fix_zero_amount_reverts() {
    let mut f = fx();
    assert_err(
        f.env
            .pay(true, &USDC, r(BATCH), vec![payment(f.lps[0], 0, 4)]),
        PayoutError::ZeroAmount,
    );
}

#[test]
fn fix_failing_items_fail_item_not_batch() {
    let mut f = fx();
    for lp in f.lps {
        f.env.freeze(&USDC, &ata(&lp, &USDC));
    }
    let meta = f.env.pay(true, &USDC, r(BATCH), f.batch3()).unwrap();
    assert_eq!(events::<PaymentFailed>(&meta).len(), 3);
    let b = batch_event(&meta);
    assert_eq!((b.items, b.paid, b.failed, b.total), (3, 0, 3, 0));
}

#[test]
fn safety_foreign_token_program_rejected() {
    let mut f = fx();
    let y = f.env.yield_vault.insecure_clone();
    let mut ix = pay::pay(true, &y.pubkey(), &USDC, r(BATCH), f.batch3());
    ix.accounts[5].pubkey = decentral_deposit::ID;
    assert_err(f.env.send(&[ix], &y), AnchorError::InvalidProgramId);
}

#[test]
fn safety_no_arbitrary_from_segregation_holds() {
    let mut f = fx();
    let (y, p) = (
        f.env.yield_vault.insecure_clone(),
        f.env.principal_vault.insecure_clone(),
    );
    let ysrc = ata(&y.pubkey(), &USDC);
    let y_before = balance(&f.env.svm, &ysrc);

    let ix = pay::pay(
        true,
        &p.pubkey(),
        &USDC,
        r(BATCH),
        vec![payment(f.lps[0], 1, 7)],
    );
    assert_err(f.env.send(&[ix], &p), PayoutError::NotYieldSafe);

    let ix = pay::pay_from(
        false,
        &p.pubkey(),
        &USDC,
        ysrc,
        r(BATCH),
        vec![payment(f.lps[0], 1, 8)],
    );
    assert_err(f.env.send(&[ix], &p), AnchorError::ConstraintTokenOwner);

    f.env
        .pay(false, &USDC, r(BATCH), vec![payment(f.lps[0], 1, 8)])
        .unwrap();
    assert_eq!(
        balance(&f.env.svm, &ysrc),
        y_before,
        "yield vault untouched by principal batch"
    );
}

#[test]
fn fuzz_skip_failed_accounting() {
    let mut seed = 0xD1B54A32D192ED03u64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for run in 0..24u64 {
        let mut f = fx();
        let src = ata(&f.env.yield_vault.pubkey(), &USDC);
        let start = balance(&f.env.svm, &src);
        let n = 1 + (next() % 20) as usize;
        let mut batch = Vec::new();
        let mut expect_paid = Vec::new();
        for i in 0..n {
            let lp = Pubkey::new_unique();
            let amt = 1 + next() % 1000;
            match next() % 4 {
                0 => {}
                1 => {
                    let a = f.env.ata(&USDC, &lp);
                    f.env.freeze(&USDC, &a);
                }
                _ => {
                    f.env.ata(&USDC, &lp);
                    expect_paid.push((lp, amt));
                }
            }
            batch.push(payment(lp, amt, i as u64 + 1));
        }
        let meta = f.env.pay(true, &USDC, r(run + 1), batch).unwrap();
        let b = batch_event(&meta);
        let total: u64 = expect_paid.iter().map(|x| x.1).sum();
        assert_eq!(
            (b.items, b.paid, b.failed, b.total),
            (
                n as u64,
                expect_paid.len() as u64,
                (n - expect_paid.len()) as u64,
                total
            )
        );
        assert_eq!(
            start - balance(&f.env.svm, &src),
            total,
            "sum(paid) matches funds that left the vault"
        );
        for (lp, amt) in expect_paid {
            assert_eq!(f.bal(&lp), amt);
        }
        assert_eq!(
            events::<YieldPaid>(&meta).len() as u64 + events::<PaymentFailed>(&meta).len() as u64,
            n as u64
        );
    }
}
