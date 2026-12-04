use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

declare_id!("BzpeMWKroT3c1Vwib18pWXyBA3D6X89YuRygAvoh8nck");

pub const CONFIG_SEED: &[u8] = b"config";
pub const MAX_TOKENS: usize = 8;

#[program]
pub mod decentral_deposit {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        treasury: Pubkey,
        tokens: Vec<AllowedToken>,
    ) -> Result<()> {
        require_keys_neq!(treasury, Pubkey::default(), DepositError::ZeroTreasury);
        require!(!tokens.is_empty(), DepositError::EmptyTokenList);
        require!(tokens.len() <= MAX_TOKENS, DepositError::TooManyTokens);
        for (i, t) in tokens.iter().enumerate() {
            require_keys_neq!(t.mint, Pubkey::default(), DepositError::ZeroToken);
            require!(t.min > 0, DepositError::ZeroMin);
            require!(
                !tokens[..i].iter().any(|p| p.mint == t.mint),
                DepositError::DuplicateToken
            );
        }

        let config = &mut ctx.accounts.config;
        config.treasury = treasury;
        config.paused = false;
        config.tokens = tokens.clone();

        for t in tokens {
            emit_cpi!(TokenAllowed {
                mint: t.mint,
                min: t.min,
            });
        }
        Ok(())
    }

    pub fn deposit(ctx: Context<MakeDeposit>, amount: u64, r#ref: [u8; 32]) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, DepositError::DepositsPaused);
        let mint = ctx.accounts.mint.key();
        let min = config
            .tokens
            .iter()
            .find(|t| t.mint == mint)
            .ok_or(DepositError::TokenNotAllowed)?
            .min;
        require!(amount >= min, DepositError::BelowMinDeposit);
        require!(r#ref != [0u8; 32], DepositError::ZeroRef);

        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.lp_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.treasury_token.to_account_info(),
                    authority: ctx.accounts.lp.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;

        emit_cpi!(Deposit {
            lp: ctx.accounts.lp.key(),
            mint,
            amount,
            r#ref,
        });
        Ok(())
    }

    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        emit_cpi!(PausedSet { paused });
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct AllowedToken {
    pub mint: Pubkey,
    pub min: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub treasury: Pubkey,
    pub paused: bool,
    #[max_len(MAX_TOKENS)]
    pub tokens: Vec<AllowedToken>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    #[account(
        address = Pubkey::find_program_address(&[crate::ID.as_ref()], &bpf_loader_upgradeable::ID).0,
        constraint = program_data.upgrade_authority_address == Some(authority.key()) @ DepositError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct MakeDeposit<'info> {
    pub lp: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = lp)]
    pub lp_token: Account<'info, TokenAccount>,
    #[account(
        mut,
        address = get_associated_token_address(&config.treasury, &mint.key()) @ DepositError::InvalidDestination,
        constraint = treasury_token.owner == config.treasury @ DepositError::InvalidDestination,
        constraint = treasury_token.mint == mint.key() @ DepositError::InvalidDestination
    )]
    pub treasury_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetPaused<'info> {
    pub treasury: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump, constraint = config.treasury == treasury.key() @ DepositError::NotGuardian)]
    pub config: Account<'info, Config>,
}

#[event]
pub struct Deposit {
    pub lp: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub r#ref: [u8; 32],
}

#[event]
pub struct PausedSet {
    pub paused: bool,
}

#[event]
pub struct TokenAllowed {
    pub mint: Pubkey,
    pub min: u64,
}

#[error_code]
pub enum DepositError {
    #[msg("Signer is not the treasury vault")]
    NotGuardian,
    #[msg("Deposits are paused")]
    DepositsPaused,
    #[msg("Mint is not allowed")]
    TokenNotAllowed,
    #[msg("Amount is below the minimum deposit")]
    BelowMinDeposit,
    #[msg("Ref is zero")]
    ZeroRef,
    #[msg("Mint is zero")]
    ZeroToken,
    #[msg("Minimum is zero")]
    ZeroMin,
    #[msg("Duplicate mint")]
    DuplicateToken,
    #[msg("Treasury is zero")]
    ZeroTreasury,
    #[msg("Token list is empty")]
    EmptyTokenList,
    #[msg("Too many tokens")]
    TooManyTokens,
    #[msg("Signer is not the program upgrade authority")]
    NotUpgradeAuthority,
    #[msg("Destination is not the treasury token account for this mint")]
    InvalidDestination,
}
