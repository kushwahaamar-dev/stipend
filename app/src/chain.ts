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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function customCode(err: unknown): number | null {
  const text = JSON.stringify(err, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  const match = /"Custom":"?(\d+)/.exec(text);
  return match ? Number(match[1]) : null;
}

function reasonFor(code: number | null, err: unknown): string {
  if (code !== null && code >= 6000 && code <= 6010) return getStipendErrorMessage(code as StipendError);
  if (code === 2006) return 'The stipend address does not match its owner and agent';
  if (code === 3012) return 'There is no stipend at this address';
  return `The transaction failed: ${JSON.stringify(err, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`;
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
  let rentFloor: bigint | null = null;
  let sequence = 0;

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

    const deadline = Date.now() + 30_000;
    for (;;) {
      // A failed status request, such as a rate limit, is tried again until the deadline.
      const status = await rpc
        .getSignatureStatuses([signature])
        .send()
        .then((r) => r.value[0])
        .catch(() => null);
      if (status && status.confirmationStatus !== 'processed') {
        const ms = Math.round(performance.now() - started);
        if (!status.err) return { ok: true, signature, ms };
        const code = customCode(status.err);
        return { ok: false, signature, ms, code, reason: reasonFor(code, status.err) };
      }
      if (Date.now() > deadline) throw new Error(`Transaction ${signature} was not confirmed in 30 seconds`);
      await sleep(pollMs);
    }
  }

  async function airdrop(to: Address, amount: bigint) {
    const signature = await rpc.requestAirdrop(to, lamports(amount)).send();
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { value } = await rpc.getSignatureStatuses([signature]).send();
      if (value[0] && value[0].confirmationStatus !== 'processed') return;
      if (Date.now() > deadline) throw new Error('The airdrop was not confirmed in 30 seconds');
      await sleep(150);
    }
  }

  async function stipendAddress(owner: Address, agent: Address) {
    const [pda] = await findStipendPda({ owner, agent });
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
    return { ...account.data, address: stipend, balance, spendable: balance - rentFloor };
  }

  const balanceOf = async (who: Address) => BigInt((await rpc.getBalance(who, { commitment: 'confirmed' }).send()).value);
  const slot = async () => (await rpc.getSlot({ commitment: 'confirmed' }).send()) as bigint;
  const newSigner = () => generateKeyPairSigner();
  const transfer = (from: KeyPairSigner, to: Address, amount: bigint) =>
    send(from, [getTransferSolInstruction({ source: from, destination: to, amount })]);

  return { rpc, send, airdrop, stipendAddress, open, pay, topUp, setPaused, setLimits, close, read, balanceOf, slot, newSigner, transfer };
}

export type Chain = ReturnType<typeof createChain>;
