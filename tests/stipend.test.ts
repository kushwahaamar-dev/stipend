// Runs against a local validator with the program loaded: `npm run validator`, then `npm test`.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { Address, KeyPairSigner } from '@solana/kit';
import { createChain, sol, type Outcome } from '../app/src/chain';

const chain = createChain(process.env.RPC_URL ?? 'http://127.0.0.1:8899');
const terms = { perPaymentLimit: sol(0.05), periodLimit: sol(0.12), periodSeconds: 4, deposit: sol(0.3), agentFees: sol(0.02) };

let owner: KeyPairSigner;
let agent: KeyPairSigner;
let stranger: KeyPairSigner;
let merchant: Address;
let stipend: Address;

const refused = (outcome: Outcome, code: number) => {
  assert.equal(outcome.ok, false, 'the program should have refused this');
  if (!outcome.ok) assert.equal(outcome.code, code, outcome.reason);
};
const accepted = (outcome: Outcome) => assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason);

before(async () => {
  [owner, agent, stranger] = await Promise.all([chain.newSigner(), chain.newSigner(), chain.newSigner()]);
  merchant = (await chain.newSigner()).address;
  await Promise.all([chain.airdrop(owner.address, sol(5)), chain.airdrop(stranger.address, sol(1))]);
  stipend = await chain.stipendAddress(owner.address, agent.address);
});

test('open rejects limits that make no sense', async () => {
  refused(await chain.open(owner, agent.address, { ...terms, perPaymentLimit: 0n }), 6001);
  refused(await chain.open(owner, agent.address, { ...terms, periodLimit: sol(0.01) }), 6001);
  refused(await chain.open(owner, agent.address, { ...terms, periodSeconds: 0 }), 6001);
});

test('the owner opens a stipend and the deposit lands in it', async () => {
  accepted(await chain.open(owner, agent.address, terms));
  const view = await chain.read(stipend);
  assert.ok(view);
  assert.equal(view.owner, owner.address);
  assert.equal(view.agent, agent.address);
  assert.equal(view.perPaymentLimit, terms.perPaymentLimit);
  assert.equal(view.spendable, terms.deposit);
  assert.equal(view.paused, false);
});

test('the agent pays inside the limits', async () => {
  accepted(await chain.pay(agent, stipend, merchant, sol(0.05)));
  assert.equal(await chain.balanceOf(merchant), sol(0.05));
  const view = await chain.read(stipend);
  assert.equal(view?.spentInPeriod, sol(0.05));
  assert.equal(view?.paymentCount, 1n);
});

test('a zero payment is refused', async () => {
  refused(await chain.pay(agent, stipend, merchant, 0n), 6000);
});

test('a payment over the limit for one payment is refused', async () => {
  refused(await chain.pay(agent, stipend, merchant, sol(0.05) + 1n), 6007);
});

test('a payment that would go over the period budget is refused, and no SOL moves', async () => {
  accepted(await chain.pay(agent, stipend, merchant, sol(0.05)));
  const beforeRefusal = await chain.balanceOf(merchant);
  refused(await chain.pay(agent, stipend, merchant, sol(0.03)), 6008);
  assert.equal(await chain.balanceOf(merchant), beforeRefusal);
  accepted(await chain.pay(agent, stipend, merchant, sol(0.02)));
  assert.equal((await chain.read(stipend))?.spentInPeriod, terms.periodLimit);
});

test('the budget comes back when the period ends', async () => {
  await new Promise((r) => setTimeout(r, (terms.periodSeconds + 2) * 1000));
  accepted(await chain.pay(agent, stipend, merchant, sol(0.04)));
  assert.equal((await chain.read(stipend))?.spentInPeriod, sol(0.04));
});

test('someone who is not the agent cannot pay from the stipend', async () => {
  refused(await chain.pay(stranger, stipend, stranger.address, sol(0.01)), 6003);
});

test('someone who is not the owner cannot pause, change limits, top up or close', async () => {
  refused(await chain.setPaused(stranger, stipend, true), 6004);
  refused(await chain.setLimits(stranger, stipend, sol(1), sol(1)), 6004);
  refused(await chain.topUp(stranger, stipend, sol(0.1)), 6004);
  refused(await chain.close(stranger, stipend), 6004);
});

test('a paused stipend refuses every payment until the owner resumes it', async () => {
  accepted(await chain.setPaused(owner, stipend, true));
  refused(await chain.pay(agent, stipend, merchant, sol(0.01)), 6005);
  accepted(await chain.setPaused(owner, stipend, false));
  accepted(await chain.pay(agent, stipend, merchant, sol(0.01)));
});

test('the owner can change the limits, and bad limits are refused', async () => {
  refused(await chain.setLimits(owner, stipend, sol(1), sol(0.5)), 6001);
  accepted(await chain.setLimits(owner, stipend, sol(0.2), sol(10)));
  const view = await chain.read(stipend);
  assert.equal(view?.perPaymentLimit, sol(0.2));
  assert.equal(view?.periodLimit, sol(10));
});

test('the agent cannot spend more SOL than the stipend holds', async () => {
  const view = await chain.read(stipend);
  assert.ok(view && view.spendable < sol(0.2));
  refused(await chain.pay(agent, stipend, merchant, view.spendable + 1n), 6009);
  accepted(await chain.topUp(owner, stipend, sol(0.2)));
  assert.equal((await chain.read(stipend))?.spendable, view.spendable + sol(0.2));
  refused(await chain.topUp(owner, stipend, 0n), 6000);
});

test('closing returns everything to the owner', async () => {
  const held = (await chain.read(stipend))!.balance;
  const ownerBefore = await chain.balanceOf(owner.address);
  accepted(await chain.close(owner, stipend));
  assert.equal(await chain.read(stipend), null);
  const gained = (await chain.balanceOf(owner.address)) - ownerBefore;
  assert.ok(gained > held - sol(0.001) && gained <= held, `owner gained ${gained} of ${held}`);
  refused(await chain.pay(agent, stipend, merchant, sol(0.01)), 3012);
});
