use anchor_lang::prelude::*;

use crate::errors::StipendError;

#[account]
#[derive(InitSpace)]
pub struct Stipend {
    pub owner: Pubkey,
    pub agent: Pubkey,
    /// The most one payment may move, in lamports.
    pub per_payment_limit: u64,
    /// The most the agent may spend inside one period, in lamports.
    pub period_limit: u64,
    pub period_seconds: i64,
    pub period_start: i64,
    pub spent_in_period: u64,
    pub total_spent: u64,
    pub payment_count: u64,
    /// Unix time after which the agent can no longer pay. Zero means no expiry.
    pub expires_at: i64,
    pub paused: bool,
    pub bump: u8,
    pub _reserved: [u8; 32],
}

impl Stipend {
    pub const SEED_PREFIX: &'static [u8] = b"stipend";

    pub fn check_limits(per_payment_limit: u64, period_limit: u64) -> Result<()> {
        require!(per_payment_limit > 0, StipendError::InvalidLimits);
        require!(period_limit >= per_payment_limit, StipendError::InvalidLimits);
        Ok(())
    }

    /// Validates all spending limits and updates accounting state atomically.
    /// Uses i128 for period-end comparison so any valid i64 period_seconds cannot overflow.
    pub fn apply_payment(
        &mut self,
        amount: u64,
        now: i64,
        get_spendable: impl FnOnce() -> Result<u64>,
    ) -> Result<()> {
        require!(amount > 0, StipendError::ZeroAmount);
        require!(!self.paused, StipendError::Paused);
        require!(self.expires_at == 0 || now < self.expires_at, StipendError::Expired);
        require!(amount <= self.per_payment_limit, StipendError::PerPaymentLimitExceeded);

        let rolled_over =
            (now as i128) >= (self.period_start as i128) + (self.period_seconds as i128);
        let base_spent = if rolled_over { 0 } else { self.spent_in_period };

        let spent = base_spent.checked_add(amount).ok_or(StipendError::Overflow)?;
        require!(spent <= self.period_limit, StipendError::PeriodLimitExceeded);
        require!(amount <= get_spendable()?, StipendError::InsufficientFunds);

        let total_spent = self.total_spent.checked_add(amount).ok_or(StipendError::Overflow)?;
        let payment_count = self.payment_count.checked_add(1).ok_or(StipendError::Overflow)?;

        if rolled_over {
            self.period_start = now;
        }
        self.spent_in_period = spent;
        self.total_spent = total_spent;
        self.payment_count = payment_count;
        Ok(())
    }
}
