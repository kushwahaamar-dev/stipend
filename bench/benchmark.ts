// Repeatable microbenchmark for Stipend client hot paths.
// Run with: npx tsx bench/benchmark.ts
import { generateKeyPairSigner } from '@solana/kit';
import { findStipendPda } from '../clients/js/src/index';
import { createChain, customCode } from '../app/src/chain';

// Baseline implementation prior to overhaul (JSON.stringify + regex).
function baselineCustomCode(err: unknown): number | null {
  const text = JSON.stringify(err, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  const match = /"Custom":"?(\d+)/.exec(text);
  return match ? Number(match[1]) : null;
}

const errorSamples = [
  { InstructionError: [1, { Custom: 6008 }] },
  { InstructionError: [0, { Custom: 6005n }] },
  { InstructionError: [1, { Custom: '6007' }] },
  { InstructionError: [0, 'InsufficientFundsForRent'] },
  { InstructionError: [2, { Custom: 3012 }] },
];

type Stats = { median: number; min: number; max: number; opsPerSec: number };

function summarize(times: number[], opsPerRun: number): Stats {
  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    opsPerSec: Math.round(opsPerRun / (median / 1000)),
  };
}

function benchSync(iters: number, runs: number, fn: () => void): Stats {
  for (let i = 0; i < 3; i++) fn();
  const times: number[] = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn();
    times.push(performance.now() - t0);
  }
  return summarize(times, iters * errorSamples.length);
}

async function benchAsync(iters: number, runs: number, fn: () => Promise<void>): Promise<Stats> {
  await fn();
  const times: number[] = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) await fn();
    times.push(performance.now() - t0);
  }
  return summarize(times, iters);
}

function fmt(label: string, s: Stats) {
  console.log(
    `${label.padEnd(36)} median=${s.median.toFixed(3)}ms  spread=[${s.min.toFixed(3)}, ${s.max.toFixed(3)}]ms  (${s.opsPerSec.toLocaleString()} ops/s)`,
  );
}

async function main() {
  const runs = 11;
  let sink = 0;

  console.log(`=== Hot Path 1: customCode() error parsing (50,000 calls/run, ${runs} runs) ===`);
  const baseErr = benchSync(10_000, runs, () => {
    for (const s of errorSamples) sink += baselineCustomCode(s) ?? 0;
  });
  const optErr = benchSync(10_000, runs, () => {
    for (const s of errorSamples) sink += customCode(s) ?? 0;
  });
  fmt('baseline (JSON.stringify + regex)', baseErr);
  fmt('optimized (direct object walk)', optErr);
  console.log(`speedup: ${(baseErr.median / optErr.median).toFixed(2)}x\n`);

  const chain = createChain('http://127.0.0.1:8899');
  const owner = (await generateKeyPairSigner()).address;
  const agent = (await generateKeyPairSigner()).address;

  console.log(`=== Hot Path 2: stipendAddress() PDA lookup (500 calls/run, ${runs} runs) ===`);
  const basePda = await benchAsync(500, runs, async () => {
    await findStipendPda({ owner, agent });
  });
  const optPda = await benchAsync(500, runs, async () => {
    await chain.stipendAddress(owner, agent);
  });
  fmt('baseline (uncached findStipendPda)', basePda);
  fmt('optimized (cached stipendAddress)', optPda);
  console.log(`speedup: ${(basePda.median / optPda.median).toFixed(2)}x`);

  if (sink === -1) console.log(sink);
}

main();
