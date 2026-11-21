import { createKeyPairSignerFromBytes, type Address, type KeyPairSigner } from '@solana/kit';
import { createChain, sol, STIPEND_PROGRAM_ADDRESS, type Outcome, type StipendView } from './chain';

declare const __DEMO_OWNER_KEY__: number[] | null;

const RPC_URL = import.meta.env.VITE_RPC_URL ?? 'http://127.0.0.1:8899';
const isLocal = /127\.0\.0\.1|localhost/.test(RPC_URL);
// Devnet SOL is scarce, so the same demo runs there with smaller amounts.
const UNIT = isLocal ? sol(0.03) : sol(0.001);
const BIG = UNIT * 20n;
const TOP_UP = UNIT * 10n;
const FEES = sol(0.002);
const TERMS = { perPaymentLimit: UNIT * 2n, periodLimit: UNIT * 5n, periodSeconds: 30, deposit: UNIT * 30n, agentFees: FEES };
const TICKS = 60;

const chain = createChain(RPC_URL);
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const buttons = [
  ...['pause', 'topup', 'raise', 'payOk', 'payBig', 'run', 'stranger', 'ask'].map((id) => el<HTMLButtonElement>(id)),
  ...document.querySelectorAll<HTMLButtonElement>('.preset'),
];

let owner: KeyPairSigner;
let agent: KeyPairSigner;
let stranger: KeyPairSigner;
let stipend: Address;
let merchants: { name: string; address: Address }[] = [];
let view: StipendView | null = null;
let paid = 0;
let refused = 0;

const fmt = (lamports: bigint) => `${(Number(lamports) / 1e9).toFixed(3)} SOL`;
const short = (text: string) => `${text.slice(0, 4)}…${text.slice(-4)}`;
const explorer = (kind: 'tx' | 'address', id: string) =>
  `https://explorer.solana.com/${kind}/${id}?cluster=${isLocal ? `custom&customUrl=${encodeURIComponent(RPC_URL)}` : 'devnet'}`;

function drawRuler() {
  const ruler = el('ruler');
  ruler.replaceChildren(...Array.from({ length: TICKS }, () => document.createElement('i')));
}

// The program starts a new period on the first payment after the old one ends,
// so once the period is over the page shows the budget as unspent.
function spentNow(v: StipendView) {
  const ends = Number(v.periodStart + v.periodSeconds);
  const left = ends - Date.now() / 1000;
  return left > 0 ? { spent: v.spentInPeriod, left } : { spent: 0n, left: 0 };
}

function render() {
  if (!view) return;
  const { spent, left } = spentNow(view);
  el('balance').textContent = fmt(view.spendable);
  el('perPayment').textContent = fmt(view.perPaymentLimit);
  el('periodLabel').textContent = `Budget for every ${view.periodSeconds} seconds`;
  el('periodLimit').textContent = fmt(view.periodLimit);
  el('count').textContent = `${view.paymentCount}, ${fmt(view.totalSpent)} in total`;

  const status = el('status');
  status.textContent = view.paused ? 'Paused' : 'Active';
  status.classList.toggle('paused', view.paused);
  el('pause').textContent = view.paused ? 'Resume the agent' : 'Pause the agent';

  const lit = Math.min(TICKS, Math.round((Number(spent) / Number(view.periodLimit)) * TICKS));
  [...el('ruler').children].forEach((tick, i) => tick.classList.toggle('on', i < lit));
  el('meter').textContent =
    left > 0 && spent > 0n
      ? `${fmt(spent)} of ${fmt(view.periodLimit)} spent. The budget comes back in ${Math.ceil(left)} seconds.`
      : `Nothing spent in this period. The agent has ${fmt(view.periodLimit)} to use.`;
  el('tally').textContent = paid + refused ? `${paid} paid, ${refused} refused` : '';
}

async function refresh() {
  view = await chain.read(stipend);
  render();
}

function record(who: string, to: string, amount: bigint | null, outcome: Outcome) {
  const ledger = el('ledger');
  ledger.querySelector('.empty')?.remove();
  if (amount !== null) outcome.ok ? paid++ : refused++;

  const row = document.createElement('li');
  const left = document.createElement('span');
  left.className = 'amount';
  left.textContent = amount === null ? who : fmt(amount).replace(' SOL', '');
  const what = document.createElement('span');
  what.className = 'what';
  const verdict = document.createElement('span');
  verdict.className = outcome.ok ? 'ok' : 'no';
  verdict.textContent = outcome.ok ? (amount === null ? 'Done' : 'Paid') : 'Refused';
  what.append(verdict, amount === null ? ` · ${to}` : ` · ${who} to ${to}`);
  const sig = document.createElement('a');
  sig.className = 'sig';
  sig.href = explorer('tx', outcome.signature);
  sig.target = '_blank';
  sig.rel = 'noreferrer';
  sig.textContent = `${short(outcome.signature)} · ${outcome.ms} ms`;
  row.append(left, what, sig);
  if (!outcome.ok) {
    const why = document.createElement('span');
    why.className = 'why';
    why.textContent = `${outcome.reason}.`;
    row.append(why);
  }
  ledger.prepend(row);
}

let busy = false;
async function act(work: () => Promise<void>) {
  if (busy) return;
  busy = true;
  buttons.forEach((b) => (b.disabled = true));
  try {
    await work();
  } catch (error) {
    el('net').textContent = error instanceof Error ? error.message : String(error);
    el('dot').className = 'dot down';
  } finally {
    await refresh().catch(() => {});
    busy = false;
    buttons.forEach((b) => (b.disabled = false));
  }
}

let turn = 0;
async function pay(signer: KeyPairSigner, who: string, amount: bigint) {
  const merchant = merchants[turn++ % merchants.length];
  const recipient = signer === stranger ? stranger.address : merchant.address;
  const outcome = await chain.pay(signer, stipend, recipient, amount);
  record(who, signer === stranger ? 'their own wallet' : merchant.name, amount, outcome);
  await refresh();
}

type Block = { type: string; id?: string; name?: string; text?: string; input?: { vendor?: string; amount_sol?: number } };

// The model asks to pay through its tool. The page signs each request as the agent,
// sends it, and tells the model what the program did with it.
async function runAgent(task: string) {
  const say = el('say');
  say.hidden = false;
  say.textContent = 'The agent is thinking.';
  const messages: { role: string; content: unknown }[] = [{ role: 'user', content: task }];

  for (let step = 0; step < 14; step++) {
    const response = await fetch('/api/agent', { method: 'POST', body: JSON.stringify({ messages }) });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? body.error ?? 'The model did not answer');
    const blocks: Block[] = body.content;
    messages.push({ role: 'assistant', content: blocks });

    const calls = blocks.filter((b) => b.type === 'tool_use');
    if (!calls.length) {
      say.textContent = blocks.map((b) => b.text ?? '').join(' ').trim();
      return;
    }
    const results = [];
    for (const call of calls) {
      const merchant = merchants.find((m) => m.name === call.input?.vendor);
      const amount = sol(Number(call.input?.amount_sol) || 0);
      // A request with no vendor or no amount never becomes a transaction.
      if (!merchant || amount <= 0n) {
        results.push({ type: 'tool_result', tool_use_id: call.id, content: 'Not sent: name a vendor and an amount.' });
        continue;
      }
      say.textContent = `The agent is paying ${fmt(amount)} to ${merchant.name}.`;
      const outcome = await chain.pay(agent, stipend, merchant.address, amount);
      record('Claude', merchant.name, amount, outcome);
      await refresh();
      results.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: outcome.ok ? 'Paid.' : `Refused by the wallet program: ${outcome.reason}.`,
      });
    }
    messages.push({ role: 'user', content: results });
  }
  say.textContent = 'The agent was stopped after 14 steps.';
}

function wire() {
  const ask = (task: string) =>
    act(async () => {
      el<HTMLInputElement>('task').value = task;
      try {
        await runAgent(task);
      } catch (error) {
        el('say').textContent = error instanceof Error ? error.message : String(error);
      }
    });
  el<HTMLFormElement>('taskForm').onsubmit = (event) => {
    event.preventDefault();
    const task = el<HTMLInputElement>('task').value.trim();
    if (task) ask(task);
  };
  document.querySelectorAll<HTMLButtonElement>('.preset').forEach((b) => (b.onclick = () => ask(b.dataset.task ?? '')));

  el('payOk').onclick = () => act(() => pay(agent, 'Agent', UNIT));
  el('payBig').onclick = () => act(() => pay(agent, 'Agent', BIG));
  el('stranger').onclick = () => act(() => pay(stranger, 'Stranger', UNIT));
  el('run').onclick = () =>
    act(async () => {
      for (let i = 0; i < 8; i++) await pay(agent, 'Agent', UNIT);
    });
  el('pause').onclick = () =>
    act(async () => {
      const next = !view?.paused;
      record('Owner', next ? 'paused the agent' : 'resumed the agent', null, await chain.setPaused(owner, stipend, next));
    });
  el('topup').onclick = () =>
    act(async () => record('Owner', `added ${fmt(TOP_UP)}`, null, await chain.topUp(owner, stipend, TOP_UP)));
  el('raise').onclick = () =>
    act(async () => {
      if (!view) return;
      const outcome = await chain.setLimits(owner, stipend, view.perPaymentLimit * 2n, view.periodLimit * 2n);
      record('Owner', 'doubled the limits', null, outcome);
    });
}

async function watchSlot() {
  try {
    el('net').textContent = `${isLocal ? 'Local validator' : 'Devnet'} · slot ${(await chain.slot()).toLocaleString('en-US')}`;
    el('dot').className = 'dot live';
  } catch {
    el('net').textContent = 'The validator is not reachable';
    el('dot').className = 'dot down';
  }
}

async function start() {
  drawRuler();
  const program = el<HTMLAnchorElement>('programLink');
  program.textContent = short(STIPEND_PROGRAM_ADDRESS);
  program.href = explorer('address', STIPEND_PROGRAM_ADDRESS);

  await watchSlot();
  setInterval(watchSlot, isLocal ? 1000 : 8000);
  setInterval(render, 500);

  el('payOk').textContent = `Pay ${fmt(UNIT)}`;
  el('payBig').textContent = `Pay ${fmt(BIG)}`;
  el('topup').textContent = `Add ${fmt(TOP_UP)}`;

  [agent, stranger] = await Promise.all([chain.newSigner(), chain.newSigner()]);
  if (isLocal) {
    owner = await chain.newSigner();
    await Promise.all([chain.airdrop(owner.address, sol(10)), chain.airdrop(stranger.address, sol(1))]);
  } else {
    if (!__DEMO_OWNER_KEY__) throw new Error('There is no funded demo key in .demo/owner.json');
    owner = await createKeyPairSignerFromBytes(new Uint8Array(__DEMO_OWNER_KEY__));
    const funded = await chain.transfer(owner, stranger.address, FEES);
    if (!funded.ok) throw new Error(`The demo key ${owner.address} needs devnet SOL`);
  }
  const names = ['an inference API', 'a data feed', 'a GPU host'];
  merchants = await Promise.all(names.map(async (name) => ({ name, address: (await chain.newSigner()).address })));
  el('agentAddr').textContent = short(agent.address);

  stipend = await chain.stipendAddress(owner.address, agent.address);
  const opened = await chain.open(owner, agent.address, TERMS);
  if (!opened.ok) throw new Error(opened.reason);
  record('Owner', `opened the stipend with ${fmt(TERMS.deposit)}`, null, opened);

  const link = el<HTMLAnchorElement>('stipendLink');
  link.textContent = short(stipend);
  link.href = explorer('address', stipend);
  await refresh();
  wire();
  buttons.forEach((b) => (b.disabled = false));
}

start().catch((error) => {
  el('status').textContent = 'Not connected';
  el('net').textContent = error instanceof Error ? error.message : String(error);
  el('dot').className = 'dot down';
});
