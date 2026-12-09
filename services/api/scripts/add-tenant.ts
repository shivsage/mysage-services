// Adds a tenant (a calling app) to config/tenants.json and prints its API key and webhook secret ONCE.
//   npm run tenant:add -- --id saas-recon --name "SaaS Recon" [--from finance@example.com] [--file config/tenants.json]
// Then edit the file to add smtp, gemini and microsoft settings (secrets may be "env:VARIABLE_NAME").
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { hashKey, newApiKey, Tenants } from '../src/tenants.ts';

const { values: a } = parseArgs({ options: { id: { type: 'string' }, name: { type: 'string' }, from: { type: 'string' }, file: { type: 'string' }, 'rotate-key': { type: 'boolean' } } });
if (!a.id || !a.name && !a['rotate-key']) { console.error('Usage: npm run tenant:add -- --id my-app --name "My app" [--from sender@example.com]\n       npm run tenant:add -- --id my-app --rotate-key'); process.exit(1); }
const file = path.resolve(a.file || process.env.TENANTS_FILE || 'config/tenants.json');
const doc: { tenants: any[] } = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { tenants: [] };
const key = newApiKey();
const existing = doc.tenants.find((t) => t.id === a.id);
if (a['rotate-key']) {
  if (!existing) { console.error('No tenant ' + a.id); process.exit(1); }
  existing.api_key_sha256 = hashKey(key);
} else {
  if (existing) { console.error('Tenant ' + a.id + ' already exists. Use --rotate-key for a new API key.'); process.exit(1); }
  doc.tenants.push({
    id: a.id, name: a.name, api_key_sha256: hashKey(key), webhook_secret: 'whsec_' + crypto.randomBytes(24).toString('base64url'),
    branding: { product: 'mySage', product_suffix: a.name },
    email: { transport: 'log', from: { email: a.from || 'no-reply@example.com', name: a.name } }
  });
}
new Tenants(doc.tenants); // refuse to write a file the server would not start with
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
const t = doc.tenants.find((x) => x.id === a.id);
console.log('Tenant ' + a.id + (a['rotate-key'] ? ': new API key' : ' added') + ' in ' + file);
console.log('API key (shown once, store it in the calling app):\n  ' + key);
if (!a['rotate-key']) console.log('Webhook secret (to check X-MySage-Signature):\n  ' + t.webhook_secret);
