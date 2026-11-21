use anchor_lang::prelude::*;

pub mod errors;
pub mod events;
pub mod instructions;
pub mod state;

use instructions::*;

declare_id!("5avjExXebajp1A6n5EdJa4n2ndaXwyZ9Uwaauy79wWeZ");

#[program]
pub mod stipend {
    use super::*;

    /// The owner sets the limits for one agent and deposits the SOL it may spend.
    pub fn open(
        ctx: Context<Open>,
        per_payment_limit: u64,
        period_limit: u64,
        period_seconds: i64,
        expires_at: i64,
        deposit: u64,
    ) -> Result<()> {
        instructions::open(
            ctx,
            per_payment_limit,
            period_limit,
            period_seconds,
            expires_at,
            deposit,
        )
    }

    pub fn top_up(ctx: Context<TopUp>, amount: u64) -> Result<()> {
        instructions::top_up(ctx, amount)
    }

    /// The agent pays a recipient. Every limit is checked before any SOL moves.
    pub fn pay(ctx: Context<Pay>, amount: u64) -> Result<()> {
        instructions::pay(ctx, amount)
    }

    pub fn set_limits(ctx: Context<Manage>, per_payment_limit: u64, period_limit: u64) -> Result<()> {
        instructions::set_limits(ctx, per_payment_limit, period_limit)
    }

    pub fn set_paused(ctx: Context<Manage>, paused: bool) -> Result<()> {
        instructions::set_paused(ctx, paused)
    }

    /// The owner takes back everything that is left.
    pub fn close(ctx: Context<Close>) -> Result<()> {
        instructions::close(ctx)
    }
}
