use anchor_lang::prelude::*;
use anchor_lang::system_program;

use crate::errors::StipendError;
use crate::events::*;
use crate::state::Stipend;

#[derive(Accounts)]
pub struct Open<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: only the address is stored. The agent proves it holds the key when it pays.
    pub agent: UncheckedAccount<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + Stipend::INIT_SPACE,
        seeds = [Stipend::SEED_PREFIX, owner.key().as_ref(), agent.key().as_ref()],
        bump
    )]
    pub stipend: Account<'info, Stipend>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct TopUp<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        has_one = owner @ StipendError::NotTheOwner,
        seeds = [Stipend::SEED_PREFIX, stipend.owner.as_ref(), stipend.agent.as_ref()],
        bump = stipend.bump
    )]
    pub stipend: Account<'info, Stipend>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Pay<'info> {
    pub agent: Signer<'info>,
    #[account(
        mut,
        has_one = agent @ StipendError::NotTheAgent,
        seeds = [Stipend::SEED_PREFIX, stipend.owner.as_ref(), stipend.agent.as_ref()],
        bump = stipend.bump
    )]
    pub stipend: Account<'info, Stipend>,
    #[account(mut)]
    pub recipient: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct Manage<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        has_one = owner @ StipendError::NotTheOwner,
        seeds = [Stipend::SEED_PREFIX, stipend.owner.as_ref(), stipend.agent.as_ref()],
        bump = stipend.bump
    )]
    pub stipend: Account<'info, Stipend>,
}

#[derive(Accounts)]
pub struct Close<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        close = owner,
        has_one = owner @ StipendError::NotTheOwner,
        seeds = [Stipend::SEED_PREFIX, stipend.owner.as_ref(), stipend.agent.as_ref()],
        bump = stipend.bump
    )]
    pub stipend: Account<'info, Stipend>,
}

fn check_limits(per_payment_limit: u64, period_limit: u64) -> Result<()> {
    require!(per_payment_limit > 0, StipendError::InvalidLimits);
    require!(period_limit >= per_payment_limit, StipendError::InvalidLimits);
    Ok(())
}

fn deposit_from_owner<'info>(
    owner: &Signer<'info>,
    stipend: &Account<'info, Stipend>,
    system_program: &Program<'info, System>,
    amount: u64,
) -> Result<()> {
    system_program::transfer(
        CpiContext::new(
            system_program.to_account_info(),
            system_program::Transfer {
                from: owner.to_account_info(),
                to: stipend.to_account_info(),
            },
        ),
        amount,
    )
}

pub fn open(
    ctx: Context<Open>,
    per_payment_limit: u64,
    period_limit: u64,
    period_seconds: i64,
    expires_at: i64,
    deposit: u64,
) -> Result<()> {
    check_limits(per_payment_limit, period_limit)?;
    require!(period_seconds > 0, StipendError::InvalidLimits);
    let now = Clock::get()?.unix_timestamp;
    require!(expires_at == 0 || expires_at > now, StipendError::InvalidExpiry);

    let stipend = &mut ctx.accounts.stipend;
    stipend.set_inner(Stipend {
        owner: ctx.accounts.owner.key(),
        agent: ctx.accounts.agent.key(),
        per_payment_limit,
        period_limit,
        period_seconds,
        period_start: now,
        spent_in_period: 0,
        total_spent: 0,
        payment_count: 0,
        expires_at,
        paused: false,
        bump: ctx.bumps.stipend,
        _reserved: [0; 32],
    });

    if deposit > 0 {
        deposit_from_owner(
            &ctx.accounts.owner,
            &ctx.accounts.stipend,
            &ctx.accounts.system_program,
            deposit,
        )?;
    }

    emit!(Opened {
        stipend: ctx.accounts.stipend.key(),
        owner: ctx.accounts.owner.key(),
        agent: ctx.accounts.agent.key(),
        per_payment_limit,
        period_limit,
        period_seconds,
        deposit,
    });
    Ok(())
}

pub fn top_up(ctx: Context<TopUp>, amount: u64) -> Result<()> {
    require!(amount > 0, StipendError::ZeroAmount);
    deposit_from_owner(
        &ctx.accounts.owner,
        &ctx.accounts.stipend,
        &ctx.accounts.system_program,
        amount,
    )?;
    emit!(ToppedUp {
        stipend: ctx.accounts.stipend.key(),
        amount,
    });
    Ok(())
}

pub fn pay(ctx: Context<Pay>, amount: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let stipend = &mut ctx.accounts.stipend;

    require!(amount > 0, StipendError::ZeroAmount);
    require!(!stipend.paused, StipendError::Paused);
    require!(
        stipend.expires_at == 0 || now < stipend.expires_at,
        StipendError::Expired
    );
    require!(
        amount <= stipend.per_payment_limit,
        StipendError::PerPaymentLimitExceeded
    );

    let period_end = stipend
        .period_start
        .checked_add(stipend.period_seconds)
        .ok_or(StipendError::Overflow)?;
    if now >= period_end {
        stipend.period_start = now;
        stipend.spent_in_period = 0;
    }

    let spent = stipend
        .spent_in_period
        .checked_add(amount)
        .ok_or(StipendError::Overflow)?;
    require!(spent <= stipend.period_limit, StipendError::PeriodLimitExceeded);

    // The account must stay rent exempt, so only the SOL above that floor can be spent.
    let info = stipend.to_account_info();
    let floor = Rent::get()?.minimum_balance(info.data_len());
    let spendable = info.lamports().saturating_sub(floor);
    require!(amount <= spendable, StipendError::InsufficientFunds);

    stipend.spent_in_period = spent;
    stipend.total_spent = stipend
        .total_spent
        .checked_add(amount)
        .ok_or(StipendError::Overflow)?;
    stipend.payment_count = stipend
        .payment_count
        .checked_add(1)
        .ok_or(StipendError::Overflow)?;

    stipend.sub_lamports(amount)?;
    ctx.accounts.recipient.add_lamports(amount)?;

    emit!(Paid {
        stipend: stipend.key(),
        recipient: ctx.accounts.recipient.key(),
        amount,
        spent_in_period: stipend.spent_in_period,
        payment_count: stipend.payment_count,
    });
    Ok(())
}

pub fn set_limits(ctx: Context<Manage>, per_payment_limit: u64, period_limit: u64) -> Result<()> {
    check_limits(per_payment_limit, period_limit)?;
    let stipend = &mut ctx.accounts.stipend;
    stipend.per_payment_limit = per_payment_limit;
    stipend.period_limit = period_limit;
    emit!(LimitsChanged {
        stipend: stipend.key(),
        per_payment_limit,
        period_limit,
    });
    Ok(())
}

pub fn set_paused(ctx: Context<Manage>, paused: bool) -> Result<()> {
    let stipend = &mut ctx.accounts.stipend;
    stipend.paused = paused;
    emit!(PauseChanged {
        stipend: stipend.key(),
        paused,
    });
    Ok(())
}

pub fn close(ctx: Context<Close>) -> Result<()> {
    emit!(Closed {
        stipend: ctx.accounts.stipend.key(),
        returned: ctx.accounts.stipend.to_account_info().lamports(),
    });
    Ok(())
}
