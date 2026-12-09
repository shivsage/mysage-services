// Tenants are the apps that call this service (SaaS-Recon, MS2, …). Each has its own API key, webhook secret,
// branding, and its own email, Gemini and Microsoft settings, so one deployment serves many platforms.
// Kept in config/tenants.json (gitignored). Secrets can be written as "env:NAME" to read them from the environment.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { z } from 'zod';
import { DEFAULT_BRANDING, type Branding } from '@mysage/notify';

const secret = z.string().transform((v, ctx) => {
  if (!v.startsWith('env:')) return v;
  const val = process.env[v.slice(4)];
  if (!val) { ctx.addIssue({ code: 'custom', message: 'environment variable ' + v.slice(4) + ' is not set' }); return z.NEVER; }
  return val;
});

export const TenantConfig = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/),
  name: z.string().min(1),
  api_key_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  webhook_secret: secret,
  branding: z.object({
    product: z.string(), product_suffix: z.string(), header_color: z.string(), button_color: z.string(), accent_color: z.string(), footer: z.string()
  }).partial().default({}),
  email: z.object({
    transport: z.enum(['smtp', 'log']).default('log'),
    from: z.object({ email: z.email(), name: z.string().optional() }),
    allowed_from: z.array(z.string().regex(/^(@[a-z0-9.-]+\.[a-z]{2,}|[^@\s]+@[a-z0-9.-]+\.[a-z]{2,})$/i, 'an address or "@domain"')).default([]), // other senders this tenant may use
    smtp: z.object({ host: z.string().default('smtp.gmail.com'), port: z.number().int().default(465), secure: z.boolean().optional(), user: z.string(), pass: secret }).optional()
  }).refine((e) => e.transport !== 'smtp' || !!e.smtp, { message: 'transport "smtp" needs smtp settings' }).optional(),
  gemini: z.object({ api_key: secret, model: z.string().optional(), thinking_level: z.string().optional(), api_base: z.string().optional(), timeout_ms: z.number().optional() }).optional(),
  microsoft: z.object({ tenant_id: z.string(), client_id: z.string(), client_secret: secret, login_base: z.string().optional(), graph_base: z.string().optional(), root_folder: z.string().optional() }).optional()
});
export const TenantsFile = z.object({ tenants: z.array(TenantConfig) });
export type TenantConfigInput = z.input<typeof TenantConfig>;

export type Tenant = Omit<z.output<typeof TenantConfig>, 'branding'> & { branding: Branding };

export const hashKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex');
/** A new API key: "msk_" + 32 random bytes. Only its SHA-256 is stored. */
export const newApiKey = () => 'msk_' + crypto.randomBytes(32).toString('base64url');

export class Tenants {
  private byKey = new Map<string, Tenant>();
  private byId = new Map<string, Tenant>();
  constructor(list: z.input<typeof TenantConfig>[]) {
    const parsed = TenantsFile.safeParse({ tenants: list });
    if (!parsed.success) throw new Error('Tenant settings are not valid: ' + parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; '));
    for (const t of parsed.data.tenants) {
      const tenant: Tenant = { ...t, branding: { ...DEFAULT_BRANDING, footer: 'Sent by ' + t.name + '.', ...t.branding } };
      if (this.byId.has(t.id)) throw new Error('Two tenants have the id ' + t.id);
      this.byId.set(t.id, tenant);
      this.byKey.set(t.api_key_sha256, tenant);
    }
  }
  static fromFile(file: string): Tenants {
    if (!fs.existsSync(file)) return new Tenants([]);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Tenants(raw.tenants || []);
  }
  get size() { return this.byId.size; }
  byApiKey(key: string): Tenant | undefined {
    if (!/^msk_[A-Za-z0-9_-]{20,}$/.test(key)) return undefined;
    return this.byKey.get(hashKey(key)); // a hash lookup: no timing difference on the secret itself
  }
  get(id: string): Tenant | undefined { return this.byId.get(id); }
}
