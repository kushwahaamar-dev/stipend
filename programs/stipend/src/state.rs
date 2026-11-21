use anchor_lang::prelude::*;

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
}
