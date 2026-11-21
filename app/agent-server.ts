import type { Plugin } from 'vite';

// The page's agent is a real model. This dev-server route calls it, so the API key
// stays on this machine and never reaches the browser.
const SYSTEM = `You are a purchasing agent with your own Solana wallet. You buy services for the person you work for by calling the pay tool.

Vendors and prices:
- "an inference API": 0.001 SOL for each call
- "a data feed": 0.001 SOL for each pull
- "a GPU host": 0.002 SOL for a small job, 0.020 SOL for a large job

Make one payment per tool call and pay for each unit separately. You have not been told what your spending limits are. If a payment is refused, do not try the same payment again. Once a payment is refused, stop paying and finish.

When you are done, answer in two short plain sentences: what you paid for and what was refused and why. Do not use lists, bold text or dashes.`;

const TOOLS = [
  {
    name: 'pay',
    description: 'Pay a vendor from your wallet. Returns whether the payment went through.',
    input_schema: {
      type: 'object',
      properties: {
        vendor: { type: 'string', enum: ['an inference API', 'a data feed', 'a GPU host'] },
        amount_sol: { type: 'number', description: 'The amount in SOL' },
      },
      required: ['vendor', 'amount_sol'],
    },
  },
];

export function agentServer(): Plugin {
  return {
    name: 'stipend-agent',
    configureServer(server) {
      server.middlewares.use('/api/agent', async (req, res) => {
        const reply = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(body));
        };
        const key = process.env.ANTHROPIC_API_KEY;
        if (req.method !== 'POST') return reply(405, { error: 'Use POST' });
        if (!key) return reply(503, { error: 'ANTHROPIC_API_KEY is not set where the dev server runs' });
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const upstream = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 600, system: SYSTEM, tools: TOOLS, messages }),
          });
          reply(upstream.status, await upstream.json());
        } catch (error) {
          reply(502, { error: error instanceof Error ? error.message : String(error) });
        }
      });
    },
  };
}
