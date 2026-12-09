// Starts the API. Settings come from the environment:
//   PORT (4000), PUBLIC_URL (http://localhost:PORT; the address people and Microsoft reach this service at),
//   DATA_DIR (./data; where records are stored), TENANTS_FILE (./config/tenants.json), LOG_REQUESTS=1.
import path from 'node:path';
import { JsonFileStore } from '@mysage/store';
import { createApp } from './app.ts';
import { Tenants } from './tenants.ts';

const port = Number(process.env.PORT) || 4000;
const publicUrl = (process.env.PUBLIC_URL || 'http://localhost:' + port).replace(/\/+$/, '');
const dataDir = path.resolve(process.env.DATA_DIR || 'data');
const tenantsFile = path.resolve(process.env.TENANTS_FILE || 'config/tenants.json');

const tenants = Tenants.fromFile(tenantsFile);
if (!tenants.size) console.warn('No tenants in ' + tenantsFile + '. Add one with: npm run tenant:add -- --id my-app --name "My app"');
const { server } = createApp({ store: new JsonFileStore(path.join(dataDir, 'store.json')), tenants, publicUrl });
server.listen(port, () => console.log('mySage services listening on ' + publicUrl + ' (' + tenants.size + ' tenant' + (tenants.size === 1 ? '' : 's') + '). API docs: ' + publicUrl + '/openapi.json'));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => server.close(() => process.exit(0)));
