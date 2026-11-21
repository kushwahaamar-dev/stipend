import { readFileSync, writeFileSync } from 'node:fs';
import { createFromRoot } from 'codama';
import { rootNodeFromAnchor } from '@codama/nodes-from-anchor';
import { renderVisitor } from '@codama/renderers-js';

const idl = JSON.parse(readFileSync('target/idl/stipend.json', 'utf8'));
const codama = createFromRoot(rootNodeFromAnchor(idl));
await codama.accept(renderVisitor('clients/js', { formatCode: false }));
console.log('Generated clients/js/src/generated');

// The renderer writes a package.json without a module type. The client is ES modules.
const manifestPath = 'clients/js/package.json';
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
writeFileSync(manifestPath, JSON.stringify({ ...manifest, name: 'stipend-client', type: 'module' }, null, 2) + '\n');
