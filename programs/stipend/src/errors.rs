use anchor_lang::prelude::*;

#[error_code]
pub enum StipendError {
    #[msg("The amount must be greater than zero")]
    ZeroAmount,
    #[msg("The limits are not valid")]
    InvalidLimits,
    #[msg("The expiry must be in the future")]
    InvalidExpiry,
    #[msg("Only the agent named in this stipend can pay from it")]
    NotTheAgent,
    #[msg("Only the owner of this stipend can change it")]
    NotTheOwner,
    #[msg("The owner has paused this stipend")]
    Paused,
    #[msg("This stipend has expired")]
    Expired,
    #[msg("The payment is larger than the limit for one payment")]
    PerPaymentLimitExceeded,
    #[msg("The payment would go over the budget for this period")]
    PeriodLimitExceeded,
    #[msg("The stipend does not hold enough SOL for this payment")]
    InsufficientFunds,
    #[msg("Arithmetic overflow")]
    Overflow,
}
