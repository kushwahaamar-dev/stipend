import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSigner } from '@solana/kit';
import {
  findStipendPda,
  getOpenInstructionAsync,
  getPayInstruction,
  getSetPausedInstruction,
  getStipendErrorMessage,
  getStipendSize,
  STIPEND_PROGRAM_ADDRESS,
  type StipendError,
} from '../clients/js/src/index';
import { LAMPORTS_PER_SOL, sol } from '../app/src/chain';

test('sol converts SOL amounts into lamports accurately', () => {
  assert.equal(sol(1), LAMPORTS_PER_SOL);
  assert.equal(sol(0.05), 50_000_000n);
  assert.equal(sol(0), 0n);
});

test('findStipendPda is deterministic and distinguishes owner and agent pairs', async () => {
  const owner = (await generateKeyPairSigner()).address;
  const agentA = (await generateKeyPairSigner()).address;
  const agentB = (await generateKeyPairSigner()).address;

  const [pda1, bump1] = await findStipendPda({ owner, agent: agentA });
  const [pda2, bump2] = await findStipendPda({ owner, agent: agentA });
  const [pdaOther] = await findStipendPda({ owner, agent: agentB });

  assert.equal(pda1, pda2);
  assert.equal(bump1, bump2);
  assert.notEqual(pda1, pdaOther);
});

test('generated instruction builders target the Stipend program address', async () => {
  const owner = await generateKeyPairSigner();
  const agent = await generateKeyPairSigner();
  const merchant = (await generateKeyPairSigner()).address;
  const [stipend] = await findStipendPda({ owner: owner.address, agent: agent.address });

  const openIx = await getOpenInstructionAsync({
    owner,
    agent: agent.address,
    perPaymentLimit: sol(0.05),
    periodLimit: sol(0.12),
    periodSeconds: 60n,
    expiresAt: 0n,
    deposit: sol(0.3),
  });
  assert.equal(openIx.programAddress, STIPEND_PROGRAM_ADDRESS);
  assert.ok(openIx.data.length > 8);

  const payIx = getPayInstruction({
    agent,
    stipend,
    recipient: merchant,
    amount: sol(0.02),
  });
  assert.equal(payIx.programAddress, STIPEND_PROGRAM_ADDRESS);
  assert.ok(payIx.data.length > 8);

  const pauseIx = getSetPausedInstruction({
    owner,
    stipend,
    paused: true,
  });
  assert.equal(pauseIx.programAddress, STIPEND_PROGRAM_ADDRESS);
});

test('account size and custom program error messages are defined', () => {
  assert.ok(getStipendSize() > 0);
  for (let code = 6000; code <= 6009; code++) {
    const msg = getStipendErrorMessage(code as StipendError);
    assert.equal(typeof msg, 'string');
    assert.ok(msg.length > 0, `missing error message for code ${code}`);
  }
});
