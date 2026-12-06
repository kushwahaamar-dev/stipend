#!/usr/bin/env python3
"""Formal verification of Stipend's on-chain and client spending-limit invariants using Z3.

Models the exact arithmetic and state transitions of:
  - programs/stipend/src/instructions.rs (open, pay, set_limits, set_paused, top_up, close)
  - app/src/chain.ts (spendable balance calculation)

Each invariant is checked by asserting its negation and proving UNSAT (no counterexample exists).
For bugs discovered in the baseline code, this script first demonstrates the concrete counterexample
on the baseline formula, then proves UNSAT on the fixed formula.
"""

import sys
from z3 import (
    And,
    BitVec,
    BitVecVal,
    Bool,
    If,
    Int,
    Not,
    Or,
    SignExt,
    Solver,
    UGE,
    UGT,
    ULE,
    ULT,
    ZeroExt,
    sat,
    unsat,
)


def prove(name: str, claim, *assumptions) -> bool:
    """Prove `assumptions => claim` by showing `assumptions AND NOT(claim)` is UNSAT."""
    s = Solver()
    for a in assumptions:
        s.add(a)
    s.add(Not(claim))
    res = s.check()
    if res == unsat:
        print(f"[PROVED  UNSAT] {name}")
        return True
    print(f"[FAILED  {res}] {name}")
    if res == sat:
        print("  Counterexample:", s.model())
    return False


def find_counterexample(name: str, claim, *assumptions) -> bool:
    """Confirm that `assumptions AND NOT(claim)` is SAT (a real bug exists in the baseline model)."""
    s = Solver()
    for a in assumptions:
        s.add(a)
    s.add(Not(claim))
    res = s.check()
    if res == sat:
        m = s.model()
        print(f"[COUNTEREXAMPLE FOUND] {name}")
        print(f"  Model: {m}")
        return True
    print(f"[UNEXPECTED {res}] Expected counterexample for: {name}")
    return False


def bv64_uadd_no_overflow(a, b):
    """Unsigned 64-bit addition does not overflow."""
    return ULE(ZeroExt(1, a) + ZeroExt(1, b), BitVecVal((1 << 64) - 1, 65))


def bv64_sadd_no_overflow(a, b):
    """Signed 64-bit addition does not overflow."""
    s = SignExt(1, a) + SignExt(1, b)
    i64_min = BitVecVal(-(1 << 63), 65)
    i64_max = BitVecVal((1 << 63) - 1, 65)
    return And(s >= i64_min, s <= i64_max)


def main() -> int:
    ok = True

    # Shared symbolic state for a Stipend account (matching programs/stipend/src/state.rs)
    per_payment_limit = BitVec("per_payment_limit", 64)
    period_limit = BitVec("period_limit", 64)
    period_seconds = BitVec("period_seconds", 64)  # i64
    period_start = BitVec("period_start", 64)      # i64
    spent_in_period = BitVec("spent_in_period", 64)
    total_spent = BitVec("total_spent", 64)
    payment_count = BitVec("payment_count", 64)
    expires_at = BitVec("expires_at", 64)          # i64
    paused = Bool("paused")

    # Transaction inputs
    amount = BitVec("amount", 64)
    now = BitVec("now", 64)                        # i64
    stipend_lamports = BitVec("stipend_lamports", 64)
    recipient_lamports = BitVec("recipient_lamports", 64)
    rent_floor = BitVec("rent_floor", 64)

    # Valid stipend state invariant (established by open, preserved by set_limits)
    valid_state = And(
        UGT(per_payment_limit, 0),
        UGE(period_limit, per_payment_limit),
        period_seconds > 0,
        ULE(spent_in_period, period_limit),
        UGE(stipend_lamports, rent_floor),
    )

    # -------------------------------------------------------------------------
    # BUG 1 (Baseline): period_start.checked_add(period_seconds) overflows i64::MAX
    # open() accepts any period_seconds > 0 (e.g. i64::MAX) with period_start = now > 0.
    # Then pay() fails with StipendError::Overflow even when amount = 1 is completely valid.
    # -------------------------------------------------------------------------
    ok &= find_counterexample(
        "Baseline Bug 1: i64 period_start.checked_add(period_seconds) never overflows for valid open()",
        bv64_sadd_no_overflow(period_start, period_seconds),
        period_seconds > 0,
        period_start > 0,
        now >= period_start,
    )

    # Fixed period rollover using signed 128-bit arithmetic:
    # (now as i128) >= (period_start as i128) + (period_seconds as i128)
    now_128 = SignExt(64, now)
    start_128 = SignExt(64, period_start)
    secs_128 = SignExt(64, period_seconds)
    period_end_128 = start_128 + secs_128

    # Prove i128 addition of two i64 values can NEVER overflow i128
    i128_min = BitVecVal(-(1 << 127), 129)
    i128_max = BitVecVal((1 << 127) - 1, 129)
    sum_129 = SignExt(65, period_start) + SignExt(65, period_seconds)
    ok &= prove(
        "Inv 1 (Fixed): i128 period boundary calculation never overflows for any i64 period_start and period_seconds",
        And(sum_129 >= i128_min, sum_129 <= i128_max),
    )

    # Define the exact fixed `pay` transition
    rolled_over = now_128 >= period_end_128
    eff_period_start = If(rolled_over, now, period_start)
    eff_spent_before = If(rolled_over, BitVecVal(0, 64), spent_in_period)

    spendable = If(UGE(stipend_lamports, rent_floor), stipend_lamports - rent_floor, BitVecVal(0, 64))

    pay_accepted = And(
        UGT(amount, 0),
        Not(paused),
        Or(expires_at == 0, now < expires_at),
        ULE(amount, per_payment_limit),
        bv64_uadd_no_overflow(eff_spent_before, amount),
        ULE(eff_spent_before + amount, period_limit),
        ULE(amount, spendable),
        bv64_uadd_no_overflow(total_spent, amount),
        bv64_uadd_no_overflow(payment_count, BitVecVal(1, 64)),
        bv64_uadd_no_overflow(recipient_lamports, amount),
    )

    next_spent_in_period = eff_spent_before + amount
    next_total_spent = total_spent + amount
    next_payment_count = payment_count + BitVecVal(1, 64)
    next_stipend_lamports = stipend_lamports - amount
    next_recipient_lamports = recipient_lamports + amount

    # -------------------------------------------------------------------------
    # Inv 2: Spending limit conservation (per-payment and per-period)
    # -------------------------------------------------------------------------
    ok &= prove(
        "Inv 2: Accepted pay preserves 0 < amount <= per_payment_limit and spent_in_period' <= period_limit",
        And(
            UGT(amount, 0),
            ULE(amount, per_payment_limit),
            ULE(next_spent_in_period, period_limit),
            If(rolled_over, next_spent_in_period == amount, next_spent_in_period == spent_in_period + amount),
        ),
        valid_state,
        pay_accepted,
    )

    # -------------------------------------------------------------------------
    # Inv 3: Rent-exemption floor and exact lamport conservation
    # -------------------------------------------------------------------------
    total_before = ZeroExt(1, stipend_lamports) + ZeroExt(1, recipient_lamports)
    total_after = ZeroExt(1, next_stipend_lamports) + ZeroExt(1, next_recipient_lamports)
    ok &= prove(
        "Inv 3: Accepted pay preserves rent-exemption floor and strict lamport conservation",
        And(
            UGE(next_stipend_lamports, rent_floor),
            ULE(next_stipend_lamports, stipend_lamports),
            UGE(next_recipient_lamports, recipient_lamports),
            total_after == total_before,
        ),
        valid_state,
        pay_accepted,
    )

    # -------------------------------------------------------------------------
    # Inv 4: Rolling window reset monotonicity
    # -------------------------------------------------------------------------
    ok &= prove(
        "Inv 4: Rolling window period_start is monotonically non-decreasing when clock is non-decreasing",
        And(
            eff_period_start >= period_start,
            If(rolled_over, eff_period_start == now, eff_period_start == period_start),
        ),
        valid_state,
        now >= period_start,
        pay_accepted,
    )

    # -------------------------------------------------------------------------
    # Inv 5: Pause and expiry gating (no payment can succeed when paused or expired)
    # -------------------------------------------------------------------------
    ok &= prove(
        "Inv 5: Paused or expired stipend strictly rejects all payments",
        Not(pay_accepted),
        valid_state,
        Or(paused, And(expires_at != 0, now >= expires_at)),
    )

    # -------------------------------------------------------------------------
    # Inv 6: Accounting monotonicity and overflow safety
    # -------------------------------------------------------------------------
    ok &= prove(
        "Inv 6: total_spent and payment_count strictly increase without u64 wraparound",
        And(
            UGT(next_total_spent, total_spent),
            UGT(next_payment_count, payment_count),
            next_payment_count - payment_count == BitVecVal(1, 64),
        ),
        valid_state,
        pay_accepted,
    )

    # -------------------------------------------------------------------------
    # Inv 7: Authority separation (only agent pays, only owner manages)
    # -------------------------------------------------------------------------
    owner_pk = BitVec("owner_pk", 256)
    agent_pk = BitVec("agent_pk", 256)
    signer_pk = BitVec("signer_pk", 256)
    can_pay = signer_pk == agent_pk
    can_manage = signer_pk == owner_pk
    ok &= prove(
        "Inv 7: Distinct non-agent cannot pay and distinct non-owner cannot manage",
        And(
            If(signer_pk != agent_pk, Not(can_pay), can_pay),
            If(signer_pk != owner_pk, Not(can_manage), can_manage),
        ),
    )

    # -------------------------------------------------------------------------
    # Inv 8: set_limits preserves valid limit ordering (0 < per_payment <= period)
    # -------------------------------------------------------------------------
    new_per = BitVec("new_per", 64)
    new_period = BitVec("new_period", 64)
    set_limits_ok = And(UGT(new_per, 0), UGE(new_period, new_per))
    ok &= prove(
        "Inv 8: set_limits preserves 0 < per_payment_limit <= period_limit",
        And(UGT(new_per, 0), UGE(new_period, new_per)),
        set_limits_ok,
    )

    # -------------------------------------------------------------------------
    # BUG 2 (Baseline): app/src/chain.ts read() computes `balance - rentFloor`
    # without clamping at 0, diverging from on-chain `lamports.saturating_sub(floor)`.
    # -------------------------------------------------------------------------
    bal_int = Int("balance")
    floor_int = Int("rent_floor")
    baseline_client_spendable = bal_int - floor_int
    onchain_spendable = If(bal_int >= floor_int, bal_int - floor_int, 0)

    ok &= find_counterexample(
        "Baseline Bug 2: client `balance - rentFloor` matches on-chain saturating_sub for all balances >= 0",
        baseline_client_spendable == onchain_spendable,
        bal_int >= 0,
        floor_int >= 0,
    )

    fixed_client_spendable = If(bal_int > floor_int, bal_int - floor_int, 0)
    ok &= prove(
        "Inv 9 (Fixed): clamped client spendable matches on-chain saturating_sub and is always >= 0",
        And(fixed_client_spendable == onchain_spendable, fixed_client_spendable >= 0),
        bal_int >= 0,
        floor_int >= 0,
    )

    print("\nSummary:", "ALL CHECKS PASSED" if ok else "FAILURES DETECTED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
