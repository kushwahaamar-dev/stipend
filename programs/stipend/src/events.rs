use anchor_lang::prelude::*;

#[event]
pub struct Opened {
    pub stipend: Pubkey,
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub per_payment_limit: u64,
    pub period_limit: u64,
    pub period_seconds: i64,
    pub deposit: u64,
}

#[event]
pub struct ToppedUp {
    pub stipend: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Paid {
    pub stipend: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub spent_in_period: u64,
    pub payment_count: u64,
}

#[event]
pub struct LimitsChanged {
    pub stipend: Pubkey,
    pub per_payment_limit: u64,
    pub period_limit: u64,
}

#[event]
pub struct PauseChanged {
    pub stipend: Pubkey,
    pub paused: bool,
}

#[event]
pub struct Closed {
    pub stipend: Pubkey,
    pub returned: u64,
}
