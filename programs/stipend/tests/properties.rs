use anchor_lang::prelude::Pubkey;
use stipend::state::Stipend;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + (self.next() % (hi - lo + 1))
    }
}

fn make_stipend(
    per_payment_limit: u64,
    period_limit: u64,
    period_seconds: i64,
    period_start: i64,
    expires_at: i64,
) -> Stipend {
    Stipend {
        owner: Pubkey::default(),
        agent: Pubkey::default(),
        per_payment_limit,
        period_limit,
        period_seconds,
        period_start,
        spent_in_period: 0,
        total_spent: 0,
        payment_count: 0,
        expires_at,
        paused: false,
        bump: 255,
        _reserved: [0; 32],
    }
}

#[test]
fn regression_i64_max_period_seconds_does_not_overflow() {
    let mut s = make_stipend(100, 1_000, i64::MAX, 1_700_000_000, 0);
    s.apply_payment(50, 1_700_000_010, || Ok(500))
        .expect("i64::MAX period_seconds must not overflow");
    assert_eq!(s.spent_in_period, 50);
    assert_eq!(s.total_spent, 50);
    assert_eq!(s.payment_count, 1);
    assert_eq!(s.period_start, 1_700_000_000);
}

#[test]
fn property_check_limits_enforces_strict_ordering() {
    let mut rng = Rng(0x1234_5678_9ABC_DEF0u64);
    for _ in 0..500 {
        let per = rng.range(0, 1_000_000);
        let period = rng.range(0, 1_000_000);
        let res = Stipend::check_limits(per, period);
        assert_eq!(res.is_ok(), per > 0 && period >= per);
    }
}

#[test]
fn property_randomized_payment_sequences_preserve_all_invariants() {
    let mut rng = Rng(0x5719_E4D0_CAFE_BABEu64);
    for _case in 0..300 {
        let per_pay = rng.range(1, 10_000);
        let period_lim = rng.range(per_pay, per_pay.saturating_mul(10));
        let period_secs = if rng.next() % 10 == 0 {
            i64::MAX
        } else {
            rng.range(1, 3_600) as i64
        };
        let mut now = rng.range(1_000_000, 2_000_000_000) as i64;
        let expires_at = if rng.next() % 3 == 0 {
            now + rng.range(1, 10_000) as i64
        } else {
            0
        };
        let rent_floor = rng.range(890_880, 2_500_000);
        let mut stipend_lamports = rent_floor + rng.range(0, 500_000);
        let mut recipient_lamports: u64 = 0;

        let mut s = make_stipend(per_pay, period_lim, period_secs, now, expires_at);

        for _step in 0..50 {
            let dt = rng.range(0, 5_000) as i64;
            now = now.saturating_add(dt);

            if rng.next() % 12 == 0 {
                s.paused = !s.paused;
            }
            if rng.next() % 15 == 0 {
                let np = rng.range(1, 20_000);
                let npl = rng.range(np, np.saturating_mul(8));
                assert!(Stipend::check_limits(np, npl).is_ok());
                s.per_payment_limit = np;
                s.period_limit = npl;
            }
            if rng.next() % 10 == 0 {
                stipend_lamports = stipend_lamports.saturating_add(rng.range(1, 50_000));
            }

            let amount = rng.range(0, s.per_payment_limit.saturating_mul(2));
            let spendable = stipend_lamports.saturating_sub(rent_floor);
            let prev_total = s.total_spent;
            let prev_count = s.payment_count;
            let prev_start = s.period_start;
            let prev_spent = s.spent_in_period;
            let lamports_sum_before = stipend_lamports as u128 + recipient_lamports as u128;

            match s.apply_payment(amount, now, || Ok(spendable)) {
                Ok(()) => {
                    stipend_lamports -= amount;
                    recipient_lamports += amount;

                    assert!(amount > 0 && amount <= s.per_payment_limit);
                    assert!(!s.paused);
                    assert!(s.expires_at == 0 || now < s.expires_at);
                    assert!(s.spent_in_period <= s.period_limit);
                    assert!(s.period_start >= prev_start);
                    assert_eq!(s.total_spent, prev_total + amount);
                    assert_eq!(s.payment_count, prev_count + 1);
                    assert!(stipend_lamports >= rent_floor);
                    assert_eq!(
                        stipend_lamports as u128 + recipient_lamports as u128,
                        lamports_sum_before
                    );
                }
                Err(_) => {
                    // Rejected payment MUST NOT mutate state
                    assert_eq!(s.spent_in_period, prev_spent);
                    assert_eq!(s.period_start, prev_start);
                    assert_eq!(s.total_spent, prev_total);
                    assert_eq!(s.payment_count, prev_count);
                }
            }
        }
    }
}

#[test]
fn property_u64_overflow_rejected_without_state_mutation() {
    let mut s = make_stipend(u64::MAX, u64::MAX, 60, 1_000, 0);
    s.total_spent = u64::MAX - 5;
    assert!(s.apply_payment(10, 1_010, || Ok(100)).is_err());
    assert_eq!(s.total_spent, u64::MAX - 5);
    assert_eq!(s.spent_in_period, 0);
    assert_eq!(s.payment_count, 0);

    s.total_spent = 0;
    s.payment_count = u64::MAX;
    assert!(s.apply_payment(1, 1_010, || Ok(100)).is_err());
    assert_eq!(s.payment_count, u64::MAX);
    assert_eq!(s.spent_in_period, 0);
}
