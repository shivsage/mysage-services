// Mailbox scans: POST /v1/documents/scan, GET /v1/documents/scans/{id}, POST /v1/documents/scans/{id}/cancel
import { ScanDocumentsRequest } from '@mysage/contracts';
import { route, type Route } from '../http.ts';
import { publicScan, scanSummary } from '../scans.ts';
import type { Services } from '../services.ts';

export function scanRoutes(s: Services): Route[] {
  return [
    route('POST', '/v1/documents/scan', async ({ json, tenant }) => ({ status: 202, body: scanSummary(await s.scans.create(tenant, await json(ScanDocumentsRequest))) })),
    route('GET', '/v1/documents/scans/{id}', async ({ params, tenant }) => ({ status: 200, body: publicScan(await s.scans.get(tenant, params.id)) })),
    route('POST', '/v1/documents/scans/{id}/cancel', async ({ params, tenant }) => ({ status: 200, body: scanSummary(await s.scans.cancel(tenant, params.id)) }))
  ];
}
