use anchor_lang::error::ErrorCode as AnchorError;
use decentral_deposit::{Config, Deposit, DepositError, PausedSet, TokenAllowed};
use decentral_tests::*;

const REF: u64 = 0xABC;

fn funded_lp(env: &mut Env, mint: &Pubkey, amount: u64) -> Keypair {
    let lp = env.lp();
    env.fund(mint, &lp.pubkey(), amount);
    lp
}

fn config(env: &Env) -> Config {
    let acc = env.svm.get_account(&dep::config()).unwrap();
    anchor_lang::AccountDeserialize::try_deserialize(&mut &acc.data[..]).unwrap()
}

#[test]
fn deposit_happy() {
    let mut env = Env::ready();
    let lp = funded_lp(&mut env, &USDC, 10 * MIN);
    let t = env.treasury.pubkey();
    let meta = env
        .send(&[dep::deposit(&lp.pubkey(), &USDC, &t, MIN, r(REF))], &lp)
        .unwrap();

    let ev = events::<Deposit>(&meta);
    assert_eq!(ev.len(), 1);
    assert_eq!(
        (ev[0].lp, ev[0].mint, ev[0].amount, ev[0].r#ref),
        (lp.pubkey(), USDC, MIN, r(REF))
    );
    assert_eq!(balance(&env.svm, &ata(&t, &USDC)), MIN, "treasury funded");
    assert_eq!(
        balance(&env.svm, &ata(&lp.pubkey(), &USDC)),
        9 * MIN,
        "lp debited"
    );
    assert!(
        env.svm.get_account(&ata(&dep::config(), &USDC)).is_none(),
        "program holds nothing"
    );
}

#[test]
fn revert_token_not_allowed() {
    let mut env = Env::ready();
    let other = Pubkey::new_unique();
    let ma = env.mint_authority.pubkey();
    mint_at(&mut env.svm, other, &ma, litesvm_token::TOKEN_ID);
    let lp = funded_lp(&mut env, &other, MIN);
    let t = env.treasury.pubkey();
    env.ata(&other, &t);
    let res = env.send(&[dep::deposit(&lp.pubkey(), &other, &t, MIN, r(REF))], &lp);
    assert_err(res, DepositError::TokenNotAllowed);
}

#[test]
fn revert_below_min() {
    let mut env = Env::ready();
    let lp = funded_lp(&mut env, &USDC, MIN);
    let t = env.treasury.pubkey();
    let res = env.send(
        &[dep::deposit(&lp.pubkey(), &USDC, &t, MIN - 1, r(REF))],
        &lp,
    );
    assert_err(res, DepositError::BelowMinDeposit);
}

#[test]
fn revert_zero_ref() {
    let mut env = Env::ready();
    let lp = funded_lp(&mut env, &USDC, MIN);
    let t = env.treasury.pubkey();
    let res = env.send(
        &[dep::deposit(&lp.pubkey(), &USDC, &t, MIN, [0u8; 32])],
        &lp,
    );
    assert_err(res, DepositError::ZeroRef);
}

#[test]
fn pause_blocks_deposit_and_unpause_resumes() {
    let mut env = Env::ready();
    let lp = funded_lp(&mut env, &USDC, MIN);
    let treasury = env.treasury.insecure_clone();
    let t = treasury.pubkey();
    let meta = env.send(&[dep::set_paused(&t, true)], &treasury).unwrap();
    assert!(events::<PausedSet>(&meta)[0].paused);
    assert!(config(&env).paused);

    let res = env.send(&[dep::deposit(&lp.pubkey(), &USDC, &t, MIN, r(REF))], &lp);
    assert_err(res, DepositError::DepositsPaused);
    assert_eq!(
        balance(&env.svm, &ata(&lp.pubkey(), &USDC)),
        MIN,
        "pausing moves no funds"
    );

    env.send(&[dep::set_paused(&t, false)], &treasury).unwrap();
    env.send(&[dep::deposit(&lp.pubkey(), &USDC, &t, MIN, r(REF))], &lp)
        .unwrap();
    assert_eq!(balance(&env.svm, &ata(&t, &USDC)), MIN);
}

#[test]
fn set_paused_only_guardian() {
    let mut env = Env::ready();
    let lp = env.lp();
    let res = env.send(&[dep::set_paused(&lp.pubkey(), true)], &lp);
    assert_err(res, DepositError::NotGuardian);
    let deployer = env.deployer.insecure_clone();
    let res = env.send(&[dep::set_paused(&deployer.pubkey(), true)], &deployer);
    assert_err(res, DepositError::NotGuardian);
}

#[test]
fn init_zero_token() {
    let mut env = Env::new();
    assert_err(
        env.init_deposit(&[(Pubkey::default(), MIN)]),
        DepositError::ZeroToken,
    );
}

#[test]
fn init_zero_min() {
    let mut env = Env::new();
    assert_err(env.init_deposit(&[(USDC, 0)]), DepositError::ZeroMin);
}

#[test]
fn init_empty_list() {
    let mut env = Env::new();
    assert_err(env.init_deposit(&[]), DepositError::EmptyTokenList);
}

#[test]
fn init_too_many_tokens() {
    let mut env = Env::new();
    let tokens: Vec<_> = (0..9).map(|_| (Pubkey::new_unique(), MIN)).collect();
    assert_err(env.init_deposit(&tokens), DepositError::TooManyTokens);
}

#[test]
fn init_zero_treasury() {
    let mut env = Env::new();
    let d = env.deployer.insecure_clone();
    let res = env.send(
        &[dep::initialize(
            &d.pubkey(),
            Pubkey::default(),
            &[(USDC, MIN)],
        )],
        &d,
    );
    assert_err(res, DepositError::ZeroTreasury);
}

#[test]
fn init_duplicate_token() {
    let mut env = Env::new();
    assert_err(
        env.init_deposit(&[(USDC, MIN), (USDC, 1)]),
        DepositError::DuplicateToken,
    );
}

#[test]
fn init_emits_token_allowed_and_stores_config() {
    let mut env = Env::new();
    let meta = env.init_deposit(&[(USDC, MIN), (USDT, MIN)]).unwrap();
    let ev = events::<TokenAllowed>(&meta);
    assert_eq!(
        ev.iter().map(|e| (e.mint, e.min)).collect::<Vec<_>>(),
        vec![(USDC, MIN), (USDT, MIN)]
    );
    let c = config(&env);
    assert_eq!(c.treasury, env.treasury.pubkey());
    assert!(!c.paused);
    assert_eq!(c.tokens.len(), 2);
}

#[test]
fn init_only_upgrade_authority() {
    let mut env = Env::new();
    let attacker = env.lp();
    let t = env.treasury.pubkey();
    let res = env.send(
        &[dep::initialize(&attacker.pubkey(), t, &[(USDC, MIN)])],
        &attacker,
    );
    assert_err(res, DepositError::NotUpgradeAuthority);
}

#[test]
fn init_once() {
    let mut env = Env::new();
    env.init_deposit(&[(USDC, MIN)]).unwrap();
    assert!(env.init_deposit(&[(USDT, 1)]).is_err());
    assert_eq!(config(&env).tokens[0].mint, USDC);
}

#[test]
fn init_impossible_when_immutable() {
    let mut env = Env::new();
    set_upgrade_authority(&mut env.svm, &decentral_deposit::ID, None);
    assert_err(
        env.init_deposit(&[(USDC, MIN)]),
        DepositError::NotUpgradeAuthority,
    );
}

#[test]
fn usdt_deposit_works() {
    let mut env = Env::ready();
    let lp = funded_lp(&mut env, &USDT, MIN);
    let t = env.treasury.pubkey();
    env.send(&[dep::deposit(&lp.pubkey(), &USDT, &t, MIN, r(REF))], &lp)
        .unwrap();
    assert_eq!(balance(&env.svm, &ata(&t, &USDT)), MIN);
}

#[test]
fn redirect_to_attacker_account_rejected() {
    let mut env = Env::ready();
    let lp = funded_lp(&mut env, &USDC, MIN);
    let attacker = env.lp();
    let evil = env.ata(&USDC, &attacker.pubkey());
    let res = env.send(
        &[dep::deposit_to(&lp.pubkey(), &USDC, evil, MIN, r(REF))],
        &lp,
    );
    assert_err(res, DepositError::InvalidDestination);
    assert_eq!(balance(&env.svm, &evil), 0);
}

#[test]
fn treasury_ata_with_changed_owner_rejected() {
    let mut env = Env::ready();
    let lp = funded_lp(&mut env, &USDC, MIN);
    let treasury = env.treasury.insecure_clone();
    let attacker = env.lp();
    let tata = ata(&treasury.pubkey(), &USDC);
    let ix = litesvm_token::spl_token::instruction::set_authority(
        &litesvm_token::TOKEN_ID,
        &tata,
        Some(&attacker.pubkey()),
        litesvm_token::spl_token::instruction::AuthorityType::AccountOwner,
        &treasury.pubkey(),
        &[],
    )
    .unwrap();
    env.send(&[ix], &treasury).unwrap();
    let res = env.send(
        &[dep::deposit(
            &lp.pubkey(),
            &USDC,
            &treasury.pubkey(),
            MIN,
            r(REF),
        )],
        &lp,
    );
    assert_err(res, DepositError::InvalidDestination);
}

#[test]
fn missing_treasury_ata_fails_without_moving_funds() {
    let mut env = Env::new();
    env.init_deposit(&[(USDC, MIN)]).unwrap();
    let lp = funded_lp(&mut env, &USDC, MIN);
    let t = env.treasury.pubkey();
    let res = env.send(&[dep::deposit(&lp.pubkey(), &USDC, &t, MIN, r(REF))], &lp);
    assert_err(res, AnchorError::AccountNotInitialized);
    assert_eq!(balance(&env.svm, &ata(&lp.pubkey(), &USDC)), MIN);
}

#[test]
fn delegate_cannot_deposit_from_someone_elses_account() {
    let mut env = Env::ready();
    let victim = funded_lp(&mut env, &USDC, MIN);
    let thief = env.lp();
    let vata = ata(&victim.pubkey(), &USDC);
    let approve = litesvm_token::spl_token::instruction::approve(
        &litesvm_token::TOKEN_ID,
        &vata,
        &thief.pubkey(),
        &victim.pubkey(),
        &[],
        MIN,
    )
    .unwrap();
    env.send(&[approve], &victim).unwrap();
    let t = env.treasury.pubkey();
    let mut ix = dep::deposit(&thief.pubkey(), &USDC, &t, MIN, r(REF));
    ix.accounts[3].pubkey = vata;
    let res = env.send(&[ix], &thief);
    assert_err(res, AnchorError::ConstraintTokenOwner);
    assert_eq!(balance(&env.svm, &vata), MIN);
}

#[test]
fn poc_direct_transfer_is_permanently_stuck() {
    let mut env = Env::ready();
    let stray = env.fund(&USDC, &dep::config(), 1000);
    assert_eq!(
        balance(&env.svm, &stray),
        1000,
        "stuck: no sweep/rescue instruction exists"
    );
}

#[test]
fn poc_fuzz_deposit_fidelity() {
    let mut env = Env::ready();
    let t = env.treasury.pubkey();
    let mut seed = 0x9E3779B97F4A7C15u64;
    let mut expected = 0u64;
    for i in 0..64u64 {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let amount = MIN + seed % (u64::MAX / 128);
        let lp = funded_lp(&mut env, &USDC, amount);
        env.send(
            &[dep::deposit(&lp.pubkey(), &USDC, &t, amount, r(i + 1))],
            &lp,
        )
        .unwrap();
        expected += amount;
        assert_eq!(balance(&env.svm, &ata(&lp.pubkey(), &USDC)), 0);
        assert_eq!(
            balance(&env.svm, &ata(&t, &USDC)),
            expected,
            "treasury got exactly amount"
        );
    }
}
