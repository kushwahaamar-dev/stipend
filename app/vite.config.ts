import { existsSync, readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { agentServer } from './agent-server.ts';

// On devnet the page cannot airdrop, so it signs as a throwaway key that was funded by hand.
// The key lives in .demo/owner.json, which is ignored by git. Never put a real wallet there.
const keyPath = new URL('../.demo/owner.json', import.meta.url);
const demoKey = existsSync(keyPath) ? readFileSync(keyPath, 'utf8').trim() : 'null';

// The generated client reads process.env.NODE_ENV to decide whether to include error messages.
export default defineConfig(({ mode }) => ({
  plugins: [agentServer()],
  define: { __DEMO_OWNER_KEY__: demoKey, 'process.env.NODE_ENV': JSON.stringify(mode) },
  server: { port: 5173, fs: { allow: ['..'] } },
}));
