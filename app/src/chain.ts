import {
  appendTransactionMessageInstructions,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from '@solana/kit';
import { getSetComputeUnitLimitInstruction } from '@solana-program/compute-budget';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  fetchMaybeStipend,
  findStipendPda,
  getCloseInstruction,
  getOpenInstructionAsync,
  getPayInstruction,
  getSetLimitsInstruction,
  getSetPausedInstruction,
  getStipendErrorMessage,
  getStipendSize,
  getTopUpInstruction,
  STIPEND_PROGRAM_ADDRESS,
  type Stipend,
  type StipendError,
} from '../../clients/js/src/index';

export { STIPEND_PROGRAM_ADDRESS };
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const sol = (n: number) => BigInt(Math.round(n * 1e9));

export type Outcome =
  | { ok: true; signature: Signature; ms: number }
  | { ok: false; signature: Signature; ms: number; code: number | null; reason: string };

export type Terms = {
  perPaymentLimit: bigint;
  periodLimit: bigint;
  periodSeconds: number;
  deposit: bigint;
  agentFees: bigint;
};

export type StipendView = Stipend & { address: Address; balance: bigint; spendable: bigint };

export const spendableOf = (balance: bigint, rentFloor: bigint): bigint =>
  balance > rentFloor ? balance - rentFloor : 0n;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bigintReplacer = (_: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export function customCode(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  if (Array.isArray(err)) {
    for (const item of err) {
      const found = customCode(item);
      if (found !== null) return found;
    }
    return null;
  }
  const rec = err as Record<string, unknown>;
  const c = rec.Custom;
  if (typeof c === 'number' && Number.isInteger(c) && c >= 0) return c;
  if (typeof c === 'bigint' && c >= 0n) return Number(c);
  if (typeof c === 'string' && /^\d+$/.test(c)) return Number(c);
  for (const key in rec) {
    const found = customCode(rec[key]);
    if (found !== null) return found;
  }
  return null;
}

function reasonFor(code: number | null, err: unknown): string {
  if (code !== null && code >= 6000 && code <= 6010) return getStipendErrorMessage(code as StipendError);
  if (code === 2006) return 'The stipend address does not match its owner and agent';
  if (code === 3012) return 'There is no stipend at this address';
  return `The transaction failed: ${JSON.stringify(err, bigintReplacer)}`;
}

export function createChain(rpcUrl: string) {
  // A public RPC answers 429 when it is asked too often. Every request is tried again
  // with a longer wait each time, and the page asks a remote cluster less often.
  const base = createDefaultRpcTransport({ url: rpcUrl });
  const transport = (async (...args: Parameters<typeof base>) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await base(...args);
      } catch (error) {
        if (attempt >= 7) throw error;
        await sleep(400 * (attempt + 1));
      }
    }
  }) as typeof base;
  const rpc = createSolanaRpcFromTransport(transport);
  const pollMs = /127\.0\.0\.1|localhost/.test(rpcUrl) ? 120 : 700;
  const pdaCache = new Map<string, Address>();
  let rentFloor: bigint | null = null;
  let sequence = 0;

  async function confirm(signature: Signature, intervalMs: number, timeoutMsg: string) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const status = await rpc
        .getSignatureStatuses([signature])
        .send()
        .then((r) => r.value[0])
        .catch(() => null);
      if (status && status.confirmationStatus !== 'processed') return status;
      if (Date.now() > deadline) throw new Error(timeoutMsg);
      await sleep(intervalMs);
    }
  }

  // Every transaction carries a slightly different compute limit, so two identical
  // payments in the same slot are still two transactions with two signatures.
  async function send(payer: KeyPairSigner, instructions: Instruction[]): Promise<Outcome> {
    const started = performance.now();
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const units = 60_000 + (sequence++ % 10_000);
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions([getSetComputeUnitLimitInstruction({ units }), ...instructions], m),
    );
    const transaction = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(transaction);
    // Preflight is skipped on purpose: a refused payment should land and be visible on chain.
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), { encoding: 'base64', skipPreflight: true })
      .send();

    const status = await confirm(signature, pollMs, `Transaction ${signature} was not confirmed in 30 seconds`);
    const ms = Math.round(performance.now() - started);
    if (!status.err) return { ok: true, signature, ms };
    const code = customCode(status.err);
    return { ok: false, signature, ms, code, reason: reasonFor(code, status.err) };
  }

  async function airdrop(to: Address, amount: bigint) {
    const signature = await rpc.requestAirdrop(to, lamports(amount)).send();
    await confirm(signature, 150, 'The airdrop was not confirmed in 30 seconds');
  }

  async function stipendAddress(owner: Address, agent: Address) {
    const key = `${owner}:${agent}`;
    const cached = pdaCache.get(key);
    if (cached) return cached;
    const [pda] = await findStipendPda({ owner, agent });
    pdaCache.set(key, pda);
    return pda;
  }

  async function open(owner: KeyPairSigner, agent: Address, terms: Terms) {
    const instruction = await getOpenInstructionAsync({
      owner,
      agent,
      perPaymentLimit: terms.perPaymentLimit,
      periodLimit: terms.periodLimit,
      periodSeconds: BigInt(terms.periodSeconds),
      expiresAt: 0n,
      deposit: terms.deposit,
    });
    // The agent pays its own network fees, so the owner sends it a little SOL for them.
    const fees = getTransferSolInstruction({ source: owner, destination: agent, amount: terms.agentFees });
    return send(owner, [instruction, fees]);
  }

  const pay = (signer: KeyPairSigner, stipend: Address, recipient: Address, amount: bigint) =>
    send(signer, [getPayInstruction({ agent: signer, stipend, recipient, amount })]);
  const topUp = (owner: KeyPairSigner, stipend: Address, amount: bigint) =>
    send(owner, [getTopUpInstruction({ owner, stipend, amount })]);
  const setPaused = (owner: KeyPairSigner, stipend: Address, paused: boolean) =>
    send(owner, [getSetPausedInstruction({ owner, stipend, paused })]);
  const setLimits = (owner: KeyPairSigner, stipend: Address, perPaymentLimit: bigint, periodLimit: bigint) =>
    send(owner, [getSetLimitsInstruction({ owner, stipend, perPaymentLimit, periodLimit })]);
  const close = (owner: KeyPairSigner, stipend: Address) => send(owner, [getCloseInstruction({ owner, stipend })]);

  async function read(stipend: Address): Promise<StipendView | null> {
    const account = await fetchMaybeStipend(rpc, stipend, { commitment: 'confirmed' });
    if (!account.exists) return null;
    rentFloor ??= BigInt(await rpc.getMinimumBalanceForRentExemption(BigInt(getStipendSize())).send());
    const balance = BigInt(account.lamports);
    return { ...account.data, address: stipend, balance, spendable: spendableOf(balance, rentFloor) };
  }

  const balanceOf = async (who: Address) => BigInt((await rpc.getBalance(who, { commitment: 'confirmed' }).send()).value);
  const slot = async () => (await rpc.getSlot({ commitment: 'confirmed' }).send()) as bigint;
  const newSigner = () => generateKeyPairSigner();
  const transfer = (from: KeyPairSigner, to: Address, amount: bigint) =>
    send(from, [getTransferSolInstruction({ source: from, destination: to, amount })]);

  return { rpc, send, airdrop, stipendAddress, open, pay, topUp, setPaused, setLimits, close, read, balanceOf, slot, newSigner, transfer };
}

export type Chain = ReturnType<typeof createChain>;
