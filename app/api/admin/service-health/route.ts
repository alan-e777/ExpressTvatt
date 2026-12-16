import { NextResponse } from 'next/server';
import { isAdmin } from '@/lib/admin-auth';
import { runServiceChecks, type ServiceCheck } from '@/lib/service-health';

// Never cached or prerendered: the whole point is a live answer.
export const dynamic = 'force-dynamic';

/**
 * Runs every external-service check and returns the verdicts. See
 * `lib/service-health.ts` for what each one asks and why none of them sends,
 * charges or writes anything.
 *
 * POST rather than GET so that no prefetcher, link preview or crawler can set
 * off a round of billed Google requests by merely visiting a URL. A short
 * cooldown answers a double click from the last run instead of paying twice.
 */
const COOLDOWN_MS = 10_000;
let last: { at: number; results: ServiceCheck[] } | null = null;

export async function POST() {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: 'Session expired — please sign in again.' }, { status: 403 });
  }
  if (last && Date.now() - last.at < COOLDOWN_MS) {
    return NextResponse.json({ checkedAt: new Date(last.at).toISOString(), results: last.results, cached: true });
  }
  const results = await runServiceChecks();
  last = { at: Date.now(), results };
  return NextResponse.json({ checkedAt: new Date(last.at).toISOString(), results });
}
