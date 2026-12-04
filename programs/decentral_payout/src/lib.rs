use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_lang::system_program::{self, Allocate, Assign, CreateAccount, Transfer};
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

declare_id!("6sGvAYAE89LVURLHZ8K181mpd7pjXsKhWWoKzS72Srey");

pub const CONFIG_SEED: &[u8] = b"config";
pub const BATCH_SEED: &[u8] = b"batch";
pub const MAX_MINTS: usize = 8;

#[program]
pub mod decentral_payout {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        yield_vault: Pubkey,
        principal_vault: Pubkey,
        guardian: Pubkey,
        mints: Vec<Pubkey>,
    ) -> Result<()> {
        require!(
            yield_vault != Pubkey::default()
                && principal_vault != Pubkey::default()
                && guardian != Pubkey::default(),
            PayoutError::ZeroAddress
        );
        require_keys_neq!(yield_vault, principal_vault, PayoutError::SafesEqual);
        require!(
            guardian != yield_vault && guardian != principal_vault,
            PayoutError::GuardianIsSafe
        );
        require!(!mints.is_empty(), PayoutError::EmptyTokenList);
        require!(mints.len() <= MAX_MINTS, PayoutError::TooManyTokens);
        for (i, m) in mints.iter().enumerate() {
            require_keys_neq!(*m, Pubkey::default(), PayoutError::ZeroToken);
            require!(!mints[..i].contains(m), PayoutError::DuplicateToken);
        }

        let config = &mut ctx.accounts.config;
        config.yield_vault = yield_vault;
        config.principal_vault = principal_vault;
        config.guardian = guardian;
        config.paused = false;
        config.mints = mints.clone();

        for mint in mints {
            emit_cpi!(TokenAllowed { mint });
        }
        Ok(())
    }

    pub fn pay_yield<'info>(
        ctx: Context<'info, Pay<'info>>,
        batch_id: [u8; 32],
        payments: Vec<Payment>,
    ) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.vault.key(),
            ctx.accounts.config.yield_vault,
            PayoutError::NotYieldSafe
        );
        execute(ctx, batch_id, payments, true)
    }

    pub fn pay_principal<'info>(
        ctx: Context<'info, Pay<'info>>,
        batch_id: [u8; 32],
        payments: Vec<Payment>,
    ) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.vault.key(),
            ctx.accounts.config.principal_vault,
            PayoutError::NotPrincipalSafe
        );
        execute(ctx, batch_id, payments, false)
    }

    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        emit_cpi!(PausedSet { paused });
        Ok(())
    }
}

fn execute<'info>(
    ctx: Context<'info, Pay<'info>>,
    batch_id: [u8; 32],
    payments: Vec<Payment>,
    is_yield: bool,
) -> Result<()> {
    require!(!ctx.accounts.config.paused, PayoutError::PayoutsPaused);
    require!(batch_id != [0u8; 32], PayoutError::ZeroBatchId);
    require!(
        ctx.accounts.batch.owner != &crate::ID,
        PayoutError::BatchAlreadyExecuted
    );
    mark_executed(&ctx, &batch_id)?;
    require!(!payments.is_empty(), PayoutError::EmptyBatch);
    let mint = ctx.accounts.mint.key();
    require!(
        ctx.accounts.config.mints.contains(&mint),
        PayoutError::TokenNotAllowed
    );
    require!(
        ctx.remaining_accounts.len() == payments.len(),
        PayoutError::RecipientCountMismatch
    );

    let source = &ctx.accounts.source;
    let mut available = if source.is_frozen() { 0 } else { source.amount };
    let (mut paid, mut failed, mut total) = (0u64, 0u64, 0u64);

    for (p, recipient) in payments.iter().zip(ctx.remaining_accounts.iter()) {
        require!(p.r#ref != [0u8; 32], PayoutError::ZeroRef);
        require!(p.amount > 0, PayoutError::ZeroAmount);
        require_keys_eq!(
            recipient.key(),
            get_associated_token_address(&p.lp, &mint),
            PayoutError::InvalidRecipient
        );
        require!(recipient.is_writable, PayoutError::InvalidRecipient);

        if p.amount <= available && recipient_can_receive(recipient, &p.lp, &mint, p.amount) {
            token::transfer_checked(
                CpiContext::new(
                    ctx.accounts.token_program.key(),
                    TransferChecked {
                        from: source.to_account_info(),
                        mint: ctx.accounts.mint.to_account_info(),
                        to: recipient.clone(),
                        authority: ctx.accounts.vault.to_account_info(),
                    },
                ),
                p.amount,
                ctx.accounts.mint.decimals,
            )?;
            available -= p.amount;
            total += p.amount;
            paid += 1;
            if is_yield {
                emit_cpi!(YieldPaid {
                    lp: p.lp,
                    mint,
                    amount: p.amount,
                    r#ref: p.r#ref,
                });
            } else {
                emit_cpi!(PrincipalPaid {
                    lp: p.lp,
                    mint,
                    amount: p.amount,
                    r#ref: p.r#ref,
                });
            }
        } else {
            failed += 1;
            emit_cpi!(PaymentFailed {
                lp: p.lp,
                mint,
                amount: p.amount,
                r#ref: p.r#ref,
            });
        }
    }

    emit_cpi!(BatchExecuted {
        batch_id,
        safe: ctx.accounts.vault.key(),
        mint,
        items: payments.len() as u64,
        paid,
        failed,
        total,
    });
    Ok(())
}

fn mark_executed(ctx: &Context<Pay>, batch_id: &[u8; 32]) -> Result<()> {
    let batch = ctx.accounts.batch.to_account_info();
    let vault = ctx.accounts.vault.to_account_info();
    let sys = ctx.accounts.system_program.key();
    let bump = [ctx.bumps.batch];
    let seeds: &[&[&[u8]]] = &[&[BATCH_SEED, batch_id, &bump]];
    let space = ExecutedBatch::DISCRIMINATOR.len();
    let rent = Rent::get()?.minimum_balance(space);

    if batch.lamports() == 0 {
        system_program::create_account(
            CpiContext::new_with_signer(
                sys,
                CreateAccount {
                    from: vault,
                    to: batch.clone(),
                },
                seeds,
            ),
            rent,
            space as u64,
            &crate::ID,
        )?;
    } else {
        let shortfall = rent.saturating_sub(batch.lamports());
        if shortfall > 0 {
            system_program::transfer(
                CpiContext::new(
                    sys,
                    Transfer {
                        from: vault,
                        to: batch.clone(),
                    },
                ),
                shortfall,
            )?;
        }
        system_program::allocate(
            CpiContext::new_with_signer(
                sys,
                Allocate {
                    account_to_allocate: batch.clone(),
                },
                seeds,
            ),
            space as u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(
                sys,
                Assign {
                    account_to_assign: batch.clone(),
                },
                seeds,
            ),
            &crate::ID,
        )?;
    }
    batch
        .try_borrow_mut_data()?
        .copy_from_slice(ExecutedBatch::DISCRIMINATOR);
    Ok(())
}

fn recipient_can_receive(account: &AccountInfo, lp: &Pubkey, mint: &Pubkey, amount: u64) -> bool {
    if account.owner != &token::ID {
        return false;
    }
    let Ok(data) = account.try_borrow_data() else {
        return false;
    };
    match TokenAccount::try_deserialize(&mut &data[..]) {
        Ok(t) => {
            t.owner == *lp
                && t.mint == *mint
                && !t.is_frozen()
                && t.amount.checked_add(amount).is_some()
        }
        Err(_) => false,
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct Payment {
    pub lp: Pubkey,
    pub amount: u64,
    pub r#ref: [u8; 32],
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub yield_vault: Pubkey,
    pub principal_vault: Pubkey,
    pub guardian: Pubkey,
    pub paused: bool,
    #[max_len(MAX_MINTS)]
    pub mints: Vec<Pubkey>,
}

#[account]
pub struct ExecutedBatch {}

#[event_cpi]
#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    #[account(
        address = Pubkey::find_program_address(&[crate::ID.as_ref()], &bpf_loader_upgradeable::ID).0,
        constraint = program_data.upgrade_authority_address == Some(authority.key()) @ PayoutError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(batch_id: [u8; 32])]
pub struct Pay<'info> {
    #[account(mut)]
    pub vault: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = vault)]
    pub source: Account<'info, TokenAccount>,
    /// CHECK: replay marker PDA, created by the handler
    #[account(mut, seeds = [BATCH_SEED, batch_id.as_ref()], bump)]
    pub batch: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetPaused<'info> {
    pub guardian: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump, constraint = config.guardian == guardian.key() @ PayoutError::NotGuardian)]
    pub config: Account<'info, Config>,
}

#[event]
pub struct YieldPaid {
    pub lp: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub r#ref: [u8; 32],
}

#[event]
pub struct PrincipalPaid {
    pub lp: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub r#ref: [u8; 32],
}

#[event]
pub struct PaymentFailed {
    pub lp: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub r#ref: [u8; 32],
}

#[event]
pub struct BatchExecuted {
    pub batch_id: [u8; 32],
    pub safe: Pubkey,
    pub mint: Pubkey,
    pub items: u64,
    pub paid: u64,
    pub failed: u64,
    pub total: u64,
}

#[event]
pub struct PausedSet {
    pub paused: bool,
}

#[event]
pub struct TokenAllowed {
    pub mint: Pubkey,
}

#[error_code]
pub enum PayoutError {
    #[msg("Signer is not the yield vault")]
    NotYieldSafe,
    #[msg("Signer is not the principal vault")]
    NotPrincipalSafe,
    #[msg("Signer is not the guardian")]
    NotGuardian,
    #[msg("Payouts are paused")]
    PayoutsPaused,
    #[msg("Batch is empty")]
    EmptyBatch,
    #[msg("Ref is zero")]
    ZeroRef,
    #[msg("Amount is zero")]
    ZeroAmount,
    #[msg("Batch id is zero")]
    ZeroBatchId,
    #[msg("Mint is not allowed")]
    TokenNotAllowed,
    #[msg("Mint is zero")]
    ZeroToken,
    #[msg("Duplicate mint")]
    DuplicateToken,
    #[msg("Batch already executed")]
    BatchAlreadyExecuted,
    #[msg("Zero address")]
    ZeroAddress,
    #[msg("Yield and principal vaults are equal")]
    SafesEqual,
    #[msg("Guardian must differ from the yield and principal vaults")]
    GuardianIsSafe,
    #[msg("Token list is empty")]
    EmptyTokenList,
    #[msg("Too many tokens")]
    TooManyTokens,
    #[msg("Signer is not the program upgrade authority")]
    NotUpgradeAuthority,
    #[msg("Recipient accounts do not match the payments")]
    RecipientCountMismatch,
    #[msg("Recipient account is not the writable ATA of the payment lp")]
    InvalidRecipient,
}
