pub use anchor_lang::prelude::Pubkey;
pub use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
pub use anchor_lang::{AnchorDeserialize, Discriminator, InstructionData, ToAccountMetas};
pub use anchor_spl::associated_token::get_associated_token_address as ata;
pub use decentral_payout::Payment;
pub use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
pub use litesvm::LiteSVM;
pub use solana_keypair::Keypair;
pub use solana_signer::Signer;

use litesvm_token::spl_token;
use solana_account::Account;
use solana_message::{Message, VersionedMessage};
use solana_program_pack::Pack;
use solana_transaction::versioned::VersionedTransaction;

pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

pub const SOL: u64 = 1_000_000_000;
pub const MIN: u64 = 1_000_000_000;
pub const USDC: Pubkey = Pubkey::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const USDT: Pubkey = Pubkey::from_str_const("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
pub const TOKEN_2022: Pubkey =
    Pubkey::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const LOADER_V3: Pubkey = Pubkey::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
pub const COMPUTE_BUDGET: Pubkey =
    Pubkey::from_str_const("ComputeBudget111111111111111111111111111111");

pub fn r(n: u64) -> [u8; 32] {
    let mut b = [0u8; 32];
    b[24..].copy_from_slice(&n.to_be_bytes());
    b
}

pub fn programdata(program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[program.as_ref()], &LOADER_V3).0
}

pub fn set_upgrade_authority(svm: &mut LiteSVM, program: &Pubkey, auth: Option<Pubkey>) {
    let pd = programdata(program);
    let mut acc = svm.get_account(&pd).unwrap();
    match auth {
        Some(a) => {
            acc.data[12] = 1;
            acc.data[13..45].copy_from_slice(a.as_ref());
        }
        None => acc.data[12..45].fill(0),
    }
    svm.set_account(pd, acc).unwrap();
}

pub fn mint_at(svm: &mut LiteSVM, address: Pubkey, authority: &Pubkey, owner: Pubkey) {
    let mut data = vec![0u8; spl_token::state::Mint::LEN];
    spl_token::state::Mint {
        mint_authority: Some(*authority).into(),
        supply: 0,
        decimals: 6,
        is_initialized: true,
        freeze_authority: Some(*authority).into(),
    }
    .pack_into_slice(&mut data);
    let lamports = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(
        address,
        Account {
            lamports,
            data,
            owner,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
}

pub fn create_ata(svm: &mut LiteSVM, payer: &Keypair, mint: &Pubkey, owner: &Pubkey) -> Pubkey {
    litesvm_token::CreateAssociatedTokenAccount::new(svm, payer, mint)
        .owner(owner)
        .send()
        .unwrap()
}

pub fn mint_to(svm: &mut LiteSVM, authority: &Keypair, mint: &Pubkey, dest: &Pubkey, amount: u64) {
    let ix = spl_token::instruction::mint_to(
        &spl_token::ID,
        mint,
        dest,
        &authority.pubkey(),
        &[],
        amount,
    )
    .unwrap();
    send(svm, &[ix], authority, &[]).unwrap();
}

pub fn freeze(svm: &mut LiteSVM, authority: &Keypair, mint: &Pubkey, account: &Pubkey) {
    let ix = spl_token::instruction::freeze_account(
        &spl_token::ID,
        account,
        mint,
        &authority.pubkey(),
        &[],
    )
    .unwrap();
    send(svm, &[ix], authority, &[]).unwrap();
}

pub fn balance(svm: &LiteSVM, account: &Pubkey) -> u64 {
    svm.get_account(account)
        .map(|a| spl_token::state::Account::unpack(&a.data).unwrap().amount)
        .unwrap_or(0)
}

pub fn cu_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data,
    }
}

pub fn send(
    svm: &mut LiteSVM,
    ixs: &[Instruction],
    payer: &Keypair,
    signers: &[&Keypair],
) -> TxResult {
    svm.expire_blockhash();
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &svm.latest_blockhash());
    let mut all: Vec<&Keypair> = vec![payer];
    for s in signers {
        if all.iter().all(|k| k.pubkey() != s.pubkey()) {
            all.push(s);
        }
    }
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).unwrap();
    svm.send_transaction(tx)
}

pub fn custom_code(res: &TxResult) -> Option<u32> {
    let err = format!("{:?}", res.as_ref().err()?.err);
    let start = err.find("Custom(")? + 7;
    err[start..].split(')').next()?.parse().ok()
}

#[track_caller]
pub fn assert_err(res: TxResult, code: impl Into<u32>) {
    let code = code.into();
    if let Err(f) = &res {
        assert_eq!(
            custom_code(&res),
            Some(code),
            "{:?}\n{}",
            f.err,
            f.meta.pretty_logs()
        );
    } else {
        panic!("expected error {code}, tx succeeded");
    }
}

pub fn events<E: AnchorDeserialize + Discriminator>(meta: &TransactionMetadata) -> Vec<E> {
    meta.inner_instructions
        .iter()
        .flatten()
        .filter_map(|ii| {
            let d = &ii.instruction.data;
            let body = d.strip_prefix(anchor_lang::event::EVENT_IX_TAG_LE)?;
            let fields = body.strip_prefix(E::DISCRIMINATOR)?;
            Some(E::deserialize(&mut &fields[..]).unwrap())
        })
        .collect()
}

pub fn event_authority(program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"__event_authority"], program).0
}

pub mod dep {
    use super::*;
    use decentral_deposit::{accounts, instruction, AllowedToken, ID};

    pub fn config() -> Pubkey {
        Pubkey::find_program_address(&[decentral_deposit::CONFIG_SEED], &ID).0
    }

    pub fn initialize(
        authority: &Pubkey,
        treasury: Pubkey,
        tokens: &[(Pubkey, u64)],
    ) -> Instruction {
        Instruction {
            program_id: ID,
            accounts: accounts::Initialize {
                authority: *authority,
                config: config(),
                program_data: programdata(&ID),
                system_program: anchor_lang::system_program::ID,
                event_authority: event_authority(&ID),
                program: ID,
            }
            .to_account_metas(None),
            data: instruction::Initialize {
                treasury,
                tokens: tokens
                    .iter()
                    .map(|&(mint, min)| AllowedToken { mint, min })
                    .collect(),
            }
            .data(),
        }
    }

    pub fn deposit_to(
        lp: &Pubkey,
        mint: &Pubkey,
        treasury_token: Pubkey,
        amount: u64,
        r#ref: [u8; 32],
    ) -> Instruction {
        Instruction {
            program_id: ID,
            accounts: accounts::MakeDeposit {
                lp: *lp,
                config: config(),
                mint: *mint,
                lp_token: ata(lp, mint),
                treasury_token,
                token_program: spl_token::ID,
                event_authority: event_authority(&ID),
                program: ID,
            }
            .to_account_metas(None),
            data: instruction::Deposit { amount, r#ref }.data(),
        }
    }

    pub fn deposit(
        lp: &Pubkey,
        mint: &Pubkey,
        treasury: &Pubkey,
        amount: u64,
        r#ref: [u8; 32],
    ) -> Instruction {
        deposit_to(lp, mint, ata(treasury, mint), amount, r#ref)
    }

    pub fn set_paused(signer: &Pubkey, paused: bool) -> Instruction {
        Instruction {
            program_id: ID,
            accounts: accounts::SetPaused {
                treasury: *signer,
                config: config(),
                event_authority: event_authority(&ID),
                program: ID,
            }
            .to_account_metas(None),
            data: instruction::SetPaused { paused }.data(),
        }
    }
}

pub mod pay {
    use super::*;
    use decentral_payout::{accounts, instruction, ID};

    pub fn config() -> Pubkey {
        Pubkey::find_program_address(&[decentral_payout::CONFIG_SEED], &ID).0
    }

    pub fn batch(batch_id: &[u8; 32]) -> Pubkey {
        Pubkey::find_program_address(&[decentral_payout::BATCH_SEED, batch_id], &ID).0
    }

    pub fn initialize(
        authority: &Pubkey,
        yield_vault: Pubkey,
        principal_vault: Pubkey,
        guardian: Pubkey,
        mints: Vec<Pubkey>,
    ) -> Instruction {
        Instruction {
            program_id: ID,
            accounts: accounts::Initialize {
                authority: *authority,
                config: config(),
                program_data: programdata(&ID),
                system_program: anchor_lang::system_program::ID,
                event_authority: event_authority(&ID),
                program: ID,
            }
            .to_account_metas(None),
            data: instruction::Initialize {
                yield_vault,
                principal_vault,
                guardian,
                mints,
            }
            .data(),
        }
    }

    pub fn pay_from(
        is_yield: bool,
        vault: &Pubkey,
        mint: &Pubkey,
        source: Pubkey,
        batch_id: [u8; 32],
        payments: Vec<Payment>,
    ) -> Instruction {
        let mut accounts = accounts::Pay {
            vault: *vault,
            config: config(),
            mint: *mint,
            source,
            batch: batch(&batch_id),
            token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
            event_authority: event_authority(&ID),
            program: ID,
        }
        .to_account_metas(None);
        accounts.extend(
            payments
                .iter()
                .map(|p| AccountMeta::new(ata(&p.lp, mint), false)),
        );
        let data = if is_yield {
            instruction::PayYield { batch_id, payments }.data()
        } else {
            instruction::PayPrincipal { batch_id, payments }.data()
        };
        Instruction {
            program_id: ID,
            accounts,
            data,
        }
    }

    pub fn pay(
        is_yield: bool,
        vault: &Pubkey,
        mint: &Pubkey,
        batch_id: [u8; 32],
        payments: Vec<Payment>,
    ) -> Instruction {
        pay_from(is_yield, vault, mint, ata(vault, mint), batch_id, payments)
    }

    pub fn set_paused(signer: &Pubkey, paused: bool) -> Instruction {
        Instruction {
            program_id: ID,
            accounts: accounts::SetPaused {
                guardian: *signer,
                config: config(),
                event_authority: event_authority(&ID),
                program: ID,
            }
            .to_account_metas(None),
            data: instruction::SetPaused { paused }.data(),
        }
    }
}

pub struct Env {
    pub svm: LiteSVM,
    pub deployer: Keypair,
    pub mint_authority: Keypair,
    pub treasury: Keypair,
    pub yield_vault: Keypair,
    pub principal_vault: Keypair,
    pub guardian: Keypair,
}

impl Env {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(
            decentral_deposit::ID,
            include_bytes!("../../target/deploy/decentral_deposit.so"),
        )
        .unwrap();
        svm.add_program(
            decentral_payout::ID,
            include_bytes!("../../target/deploy/decentral_payout.so"),
        )
        .unwrap();
        let env = Env {
            svm,
            deployer: Keypair::new(),
            mint_authority: Keypair::new(),
            treasury: Keypair::new(),
            yield_vault: Keypair::new(),
            principal_vault: Keypair::new(),
            guardian: Keypair::new(),
        };
        let mut env = env;
        for k in [
            &env.deployer,
            &env.mint_authority,
            &env.treasury,
            &env.yield_vault,
            &env.principal_vault,
            &env.guardian,
        ] {
            env.svm.airdrop(&k.pubkey(), 100 * SOL).unwrap();
        }
        let d = env.deployer.pubkey();
        set_upgrade_authority(&mut env.svm, &decentral_deposit::ID, Some(d));
        set_upgrade_authority(&mut env.svm, &decentral_payout::ID, Some(d));
        let ma = env.mint_authority.pubkey();
        mint_at(&mut env.svm, USDC, &ma, spl_token::ID);
        mint_at(&mut env.svm, USDT, &ma, spl_token::ID);
        env
    }

    pub fn ready() -> Self {
        let mut env = Self::new();
        env.init_deposit(&[(USDC, MIN), (USDT, MIN)]).unwrap();
        env.init_payout(vec![USDC, USDT]).unwrap();
        for owner in [
            env.treasury.pubkey(),
            env.yield_vault.pubkey(),
            env.principal_vault.pubkey(),
        ] {
            for mint in [USDC, USDT] {
                env.ata(&mint, &owner);
            }
        }
        env
    }

    pub fn init_deposit(&mut self, tokens: &[(Pubkey, u64)]) -> TxResult {
        let ix = dep::initialize(&self.deployer.pubkey(), self.treasury.pubkey(), tokens);
        send(&mut self.svm, &[ix], &self.deployer, &[])
    }

    pub fn init_payout(&mut self, mints: Vec<Pubkey>) -> TxResult {
        let ix = pay::initialize(
            &self.deployer.pubkey(),
            self.yield_vault.pubkey(),
            self.principal_vault.pubkey(),
            self.guardian.pubkey(),
            mints,
        );
        send(&mut self.svm, &[ix], &self.deployer, &[])
    }

    pub fn ata(&mut self, mint: &Pubkey, owner: &Pubkey) -> Pubkey {
        create_ata(&mut self.svm, &self.mint_authority, mint, owner)
    }

    pub fn fund(&mut self, mint: &Pubkey, owner: &Pubkey, amount: u64) -> Pubkey {
        let a = ata(owner, mint);
        if self.svm.get_account(&a).is_none() {
            self.ata(mint, owner);
        }
        mint_to(&mut self.svm, &self.mint_authority, mint, &a, amount);
        a
    }

    pub fn freeze(&mut self, mint: &Pubkey, account: &Pubkey) {
        freeze(&mut self.svm, &self.mint_authority, mint, account);
    }

    pub fn lp(&mut self) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10 * SOL).unwrap();
        k
    }

    pub fn send(&mut self, ixs: &[Instruction], payer: &Keypair) -> TxResult {
        send(&mut self.svm, ixs, payer, &[])
    }

    pub fn pay(
        &mut self,
        is_yield: bool,
        mint: &Pubkey,
        batch_id: [u8; 32],
        payments: Vec<Payment>,
    ) -> TxResult {
        let vault = if is_yield {
            self.yield_vault.insecure_clone()
        } else {
            self.principal_vault.insecure_clone()
        };
        let ix = pay::pay(is_yield, &vault.pubkey(), mint, batch_id, payments);
        send(&mut self.svm, &[cu_limit(1_400_000), ix], &vault, &[])
    }
}

pub fn payment(lp: Pubkey, amount: u64, r#ref: u64) -> Payment {
    Payment {
        lp,
        amount,
        r#ref: r(r#ref),
    }
}
