// Writes openapi.json at the repository root: npm run openapi
import fs from 'node:fs';
import { buildOpenApi } from '../src/openapi.ts';
const out = process.argv[2] || 'openapi.json';
fs.writeFileSync(out, JSON.stringify(buildOpenApi(process.env.PUBLIC_URL || 'http://localhost:4000'), null, 2) + '\n');
console.log('Wrote ' + out);
