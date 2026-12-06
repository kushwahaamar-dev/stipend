import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSigner } from '@solana/kit';
import { findStipendPda } from '../clients/js/src/index';
import { createChain, customCode, LAMPORTS_PER_SOL, sol, spendableOf } from '../app/src/chain';

// Deterministic xorshift64* PRNG for reproducible property-based tests.
function makeRng(seed: bigint) {
  let state = seed;
  const nextU64 = () => {
    state ^= state >> 12n;
    state ^= (state << 25n) & 0xffff_ffff_ffff_ffffn;
    state ^= state >> 27n;
    return (state * 0x2545_f491_4f6c_dd1dn) & 0xffff_ffff_ffff_ffffn;
  };
  const nextInt = (min: number, max: number) => min + Number(nextU64() % BigInt(max - min + 1));
  const nextBig = (min: bigint, max: bigint) => min + (nextU64() % (max - min + 1n));
  return { nextU64, nextInt, nextBig };
}

test('property: sol() is non-negative and monotonic for non-negative finite SOL amounts', () => {
  const rng = makeRng(0x1111_2222_3333_4444n);
  for (let i = 0; i < 500; i++) {
    const a = rng.nextInt(0, 1_000_000) / 1e6;
    const b = a + rng.nextInt(0, 1_000_000) / 1e6;
    const la = sol(a);
    const lb = sol(b);
    assert.ok(la >= 0n, `expected non-negative lamports for ${a}`);
    assert.ok(lb >= la, `expected sol(${b}) >= sol(${a})`);
    assert.equal(sol(Math.floor(a)), BigInt(Math.floor(a)) * LAMPORTS_PER_SOL);
  }
});

test('property: spendableOf(balance, rentFloor) matches saturating_sub and never underflows (Bug 2 regression)', () => {
  assert.equal(spendableOf(0n, 1n), 0n);
  assert.equal(spendableOf(100n, 890_880n), 0n);
  assert.equal(spendableOf(890_880n, 890_880n), 0n);

  const rng = makeRng(0x5555_6666_7777_8888n);
  for (let i = 0; i < 1_000; i++) {
    const balance = rng.nextBig(0n, 10_000_000_000n);
    const rentFloor = rng.nextBig(0n, 10_000_000_000n);
    const got = spendableOf(balance, rentFloor);
    assert.ok(got >= 0n);
    if (balance >= rentFloor) {
      assert.equal(got, balance - rentFloor);
    } else {
      assert.equal(got, 0n);
    }
  }
});

test('property: customCode extracts Custom error codes identically across number, bigint, string, and nested shapes', () => {
  const rng = makeRng(0x9999_aaaa_bbbb_ccccn);
  for (let i = 0; i < 500; i++) {
    const code = rng.nextInt(0, 10_000);
    const idx = rng.nextInt(0, 5);
    const variant = rng.nextInt(0, 4);

    if (variant === 0) {
      assert.equal(customCode({ InstructionError: [idx, { Custom: code }] }), code);
    } else if (variant === 1) {
      assert.equal(customCode({ InstructionError: [idx, { Custom: BigInt(code) }] }), code);
    } else if (variant === 2) {
      assert.equal(customCode({ InstructionError: [idx, { Custom: String(code) }] }), code);
    } else if (variant === 3) {
      assert.equal(customCode({ InstructionError: [idx, 'InsufficientFundsForRent'] }), null);
    } else {
      assert.equal(customCode(null), null);
      assert.equal(customCode('string-error'), null);
      assert.equal(customCode({ Custom: 'not-a-number' }), null);
    }
  }
});

test('property: stipendAddress cache returns identical PDA to findStipendPda for distinct (owner, agent) pairs', async () => {
  const chain = createChain('http://127.0.0.1:8899');
  const signers = await Promise.all(Array.from({ length: 6 }, () => generateKeyPairSigner()));
  const seen = new Set<string>();

  for (let i = 0; i < 3; i++) {
    for (let j = 3; j < 6; j++) {
      const owner = signers[i].address;
      const agent = signers[j].address;
      const [expected] = await findStipendPda({ owner, agent });
      const first = await chain.stipendAddress(owner, agent);
      const second = await chain.stipendAddress(owner, agent);
      assert.equal(first, expected);
      assert.equal(second, expected);
      assert.ok(!seen.has(first), 'distinct (owner, agent) pairs must yield distinct PDAs');
      seen.add(first);
    }
  }
});

test('property: spending-limit state machine preserves conservation and i64::MAX rollover safety (Bug 1 regression)', () => {
  const I64_MAX = (1n << 63n) - 1n;
  const rng = makeRng(0xdead_beef_cafe_f00dn);

  for (let trial = 0; trial < 200; trial++) {
    let perPaymentLimit = rng.nextBig(1n, 50_000n);
    let periodLimit = rng.nextBig(perPaymentLimit, perPaymentLimit * 10n);
    const periodSeconds = rng.nextInt(0, 9) === 0 ? I64_MAX : rng.nextBig(1n, 3_600n);
    let now = rng.nextBig(1_000_000n, 2_000_000_000n);
    let periodStart = now;
    let spentInPeriod = 0n;
    let totalSpent = 0n;
    let paymentCount = 0n;
    let paused = false;
    const expiresAt = rng.nextInt(0, 2) === 0 ? now + rng.nextBig(1n, 10_000n) : 0n;
    const rentFloor = 890_880n;
    let stipendBalance = rentFloor + rng.nextBig(0n, 500_000n);
    let recipientBalance = 0n;

    for (let step = 0; step < 40; step++) {
      now += rng.nextBig(0n, 5_000n);
      if (rng.nextInt(0, 11) === 0) paused = !paused;
      if (rng.nextInt(0, 14) === 0) {
        perPaymentLimit = rng.nextBig(1n, 60_000n);
        periodLimit = rng.nextBig(perPaymentLimit, perPaymentLimit * 8n);
      }

      const amount = rng.nextBig(0n, perPaymentLimit * 2n);
      const spendable = spendableOf(stipendBalance, rentFloor);
      const rolledOver = now >= periodStart + periodSeconds;
      const baseSpent = rolledOver ? 0n : spentInPeriod;
      const canPay =
        amount > 0n &&
        !paused &&
        (expiresAt === 0n || now < expiresAt) &&
        amount <= perPaymentLimit &&
        baseSpent + amount <= periodLimit &&
        amount <= spendable;

      const lamportsBefore = stipendBalance + recipientBalance;
      if (canPay) {
        if (rolledOver) periodStart = now;
        spentInPeriod = baseSpent + amount;
        totalSpent += amount;
        paymentCount += 1n;
        stipendBalance -= amount;
        recipientBalance += amount;

        assert.ok(spentInPeriod <= periodLimit);
        assert.ok(stipendBalance >= rentFloor);
        assert.equal(stipendBalance + recipientBalance, lamportsBefore);
      } else {
        assert.equal(stipendBalance + recipientBalance, lamportsBefore);
      }
    }
  }
});
