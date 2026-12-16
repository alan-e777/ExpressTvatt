// The admin's "Testa alla tjänster" button: one small, read-only request to
// every external service the site depends on, reported in plain Swedish.
//
// Born of the 2026-12-15 outage. Google's billing trial ran out and every
// address lookup failed for days, while the customer only saw "Välj en adress
// från förslagslistan" — nobody could tell it from a typo, and nothing on the
// admin side said anything was wrong.
//
// Three rules hold for every check here:
//  1. **Read only.** Nothing is sent, charged or written: no email, no SMS, no
//     PaymentIntent, no push. A health check that texts a customer or opens a
//     Stripe payment is worse than none.
//  2. **No secrets in the result.** Only a verdict and a sentence go back to the
//     browser. Provider messages are scrubbed of every configured secret anyway,
//     in case one ever echoes a key back.
//  3. **Bounded.** Every check gives up after a few seconds, so one hung
//     provider cannot stall the whole panel.
//
// Cost: the Google checks are billed per request, roughly 15 öre in all at list
// price, and they fall well inside Google's free monthly allowance per service.
// Every other provider's check is free.

import { stripe } from './stripe';
import { auth, db } from './firebase-admin';
import { SITE_URL } from './site-url';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export type ServiceCheck = {
  id: string;
  /** Provider, as the admin knows it ("Google Maps", "Stripe"). */
  group: string;
  /** What exactly was tested. */
  name: string;
  /** What on the site stops working when this fails. */
  usedFor: string;
  status: CheckStatus;
  /** One sentence for the admin. Never a key. */
  detail: string;
  ms: number;
};

type Verdict = Pick<ServiceCheck, 'status' | 'detail'>;
type CheckDef = Omit<ServiceCheck, 'status' | 'detail' | 'ms'> & { run: () => Promise<Verdict> };

const TIMEOUT_MS = 8000;
const GOOGLE_KEY = () => process.env.GOOGLE_MAPS_API_KEY ?? '';

/** Every configured secret, so no provider message can carry one to the browser. */
function redact(text: string): string {
  const secrets = [
    process.env.GOOGLE_MAPS_API_KEY, process.env.STRIPE_SECRET_KEY, process.env.STRIPE_WEBHOOK_SECRET,
    process.env.RESEND_API_KEY, process.env.ELKS_API_USERNAME, process.env.ELKS_API_PASSWORD,
  ].filter((s): s is string => !!s && s.length >= 8);
  let out = text;
  for (const s of secrets) out = out.split(s).join('[nyckel]');
  return out.replace(/key=[^&\s"]+/g, 'key=[nyckel]').slice(0, 300);
}

function withTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS)),
  ]);
}

const ok   = (detail: string): Verdict => ({ status: 'ok', detail });
const warn = (detail: string): Verdict => ({ status: 'warn', detail });
const fail = (detail: string): Verdict => ({ status: 'fail', detail });

// ── Google ───────────────────────────────────────────────────────────────────

/**
 * Turns Google's error text into what to do about it. The order matters: the
 * billing wording is the specific one, and on the Places API (New) a project
 * without billing answers only a bare "The caller does not have permission",
 * which is exactly what the 2026-12-15 outage looked like.
 */
function explainGoogle(message: string): string {
  const m = message.toLowerCase();
  if (m.includes('billing')) return 'Faktureringen är inte aktiv i Google Cloud-projektet (t.ex. utgången provperiod eller nekat kort).';
  if (m.includes('api key not valid') || m.includes('invalid')) return 'Google känner inte igen nyckeln. Kontrollera GOOGLE_MAPS_API_KEY i Vercel.';
  if (m.includes('referer') || m.includes('referrer') || m.includes('ip address') || m.includes('blocked')) {
    return 'Nyckelns begränsningar stoppar servern. Ta bort webbplats-/IP-begränsningen eller lägg till tjänsten under API-begränsningar.';
  }
  if (m.includes('not been used') || m.includes('is disabled') || m.includes('not activated') || m.includes('not authorized') || m.includes('legacy')) {
    return 'Tjänsten är inte aktiverad i Google Cloud-projektet.';
  }
  if (m.includes('caller does not have permission')) {
    return 'Nekad av Google. Nästan alltid fakturering (samma svar som när provperioden gick ut).';
  }
  return `Google svarade: ${redact(message)}`;
}

/** Places API (New) speaks JSON errors with a status code. */
async function googleNew(url: string, init: RequestInit): Promise<{ ok: true; data: any } | { ok: false; reason: string }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, data };
  return { ok: false, reason: explainGoogle(data?.error?.message ?? `HTTP ${res.status}`) };
}

/** The older Maps web services answer 200 with a `status` field instead. */
async function googleLegacy(url: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const data = await res.json().catch(() => ({}));
  if (data.status === 'OK' || data.status === 'ZERO_RESULTS') return { ok: true };
  return { ok: false, reason: explainGoogle(`${data.status ?? res.status} ${data.error_message ?? ''}`) };
}

const noGoogleKey = () => fail('GOOGLE_MAPS_API_KEY saknas i miljön.');

// Shared between the two Places checks: details needs a real place id, and the
// one the autocomplete check just got back is the most honest one to use.
let lastPlaceId: string | null = null;

const CHECKS: CheckDef[] = [
  {
    id: 'google-autocomplete', group: 'Google Maps', name: 'Places API (New) — adressförslag',
    usedFor: 'Adressfältet i kassan och i appen. Nere → kassan visar manuell adress.',
    run: async () => {
      if (!GOOGLE_KEY()) return noGoogleKey();
      const r = await googleNew('https://places.googleapis.com/v1/places:autocomplete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GOOGLE_KEY() },
        body: JSON.stringify({ input: 'Drottninggatan 1', includedRegionCodes: ['se'], languageCode: 'sv' }),
      });
      if (!r.ok) return fail(r.reason);
      const first = (r.data.suggestions ?? []).find((s: any) => s.placePrediction?.placeId);
      lastPlaceId = first?.placePrediction?.placeId ?? null;
      return first ? ok('Svarar med förslag.') : warn('Svarar, men gav inga förslag på en känd gata.');
    },
  },
  {
    id: 'google-details', group: 'Google Maps', name: 'Places API (New) — adressdetaljer',
    usedFor: 'Postnummer och kontroll av tjänsteområdet när kunden väljer en adress.',
    run: async () => {
      if (!GOOGLE_KEY()) return noGoogleKey();
      // Asks for the id field only — Google's free "IDs only" tier — while still
      // proving the key, the project's billing and the API are all live.
      const placeId = lastPlaceId ?? 'ChIJywtkGTF2X0YRZnedZ9MnDag';
      const r = await googleNew(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
        headers: { 'X-Goog-Api-Key': GOOGLE_KEY(), 'X-Goog-FieldMask': 'id' },
      });
      return r.ok ? ok('Svarar.') : fail(r.reason);
    },
  },
  {
    id: 'google-geocoding', group: 'Google Maps', name: 'Geocoding API',
    usedFor: 'Kartan på översikten, ruttplanering för chauffören.',
    run: async () => {
      if (!GOOGLE_KEY()) return noGoogleKey();
      const r = await googleLegacy(`https://maps.googleapis.com/maps/api/geocode/json?address=Stockholm&key=${GOOGLE_KEY()}`);
      return r.ok ? ok('Svarar.') : fail(r.reason);
    },
  },
  {
    id: 'google-directions', group: 'Google Maps', name: 'Directions API',
    usedFor: 'Bästa körordning för chaufförens rutt.',
    run: async () => {
      if (!GOOGLE_KEY()) return noGoogleKey();
      const r = await googleLegacy(
        `https://maps.googleapis.com/maps/api/directions/json?origin=Stockholm&destination=Solna&key=${GOOGLE_KEY()}`,
      );
      // Not a hard failure: the optimiser falls back to its own nearest-neighbour
      // ordering, built on Geocoding, when Directions is unavailable.
      return r.ok ? ok('Svarar.') : warn(`${r.reason} Ruttplaneringen använder då en enklare ordning.`);
    },
  },
  {
    id: 'google-static', group: 'Google Maps', name: 'Maps Static API',
    usedFor: 'Kartbilden över dagens körning på översikten.',
    run: async () => {
      if (!GOOGLE_KEY()) return noGoogleKey();
      const res = await fetch(
        `https://maps.googleapis.com/maps/api/staticmap?center=Stockholm&zoom=10&size=32x32&key=${GOOGLE_KEY()}`,
        { signal: AbortSignal.timeout(TIMEOUT_MS) },
      );
      if (res.ok && (res.headers.get('content-type') ?? '').startsWith('image/')) return ok('Svarar.');
      return fail(explainGoogle(await res.text().catch(() => `HTTP ${res.status}`)));
    },
  },
  {
    id: 'google-js', group: 'Google Maps', name: 'Maps JavaScript API',
    usedFor: 'Kartan under Tjänsteområde på den här sidan.',
    // A browser library: there is nothing a server can ask it. The map further
    // down this page is the test — Google draws an error box over it when the
    // key does not work.
    run: async () => ({
      status: 'skipped',
      detail: 'Kan bara testas i webbläsaren. Visar kartan under Tjänsteområde ett fel från Google är den nere.',
    }),
  },

  // ── Stripe ─────────────────────────────────────────────────────────────────
  {
    id: 'stripe-account', group: 'Stripe', name: 'Konto och betalningar',
    usedFor: 'Alla kortbetalningar i kassan.',
    run: async () => {
      const key = process.env.STRIPE_SECRET_KEY ?? '';
      if (!key) return fail('STRIPE_SECRET_KEY saknas i miljön.');
      const mode = key.startsWith('sk_live') || key.startsWith('rk_live') ? 'Live-läge' : 'Testläge';
      const account = await withTimeout(stripe.accounts.retrieveCurrent());
      if (!account.charges_enabled) {
        const reason = account.requirements?.disabled_reason;
        return fail(`${mode}: kontot kan inte ta betalt${reason ? ` (${reason})` : ''}. Se Stripe-panelen.`);
      }
      const due = account.requirements?.past_due?.length ?? 0;
      return due > 0
        ? warn(`${mode}: tar betalt, men Stripe väntar på uppgifter som är försenade. Se Stripe-panelen.`)
        : ok(`${mode}: kontot tar betalt.`);
    },
  },
  {
    id: 'stripe-webhook', group: 'Stripe', name: 'Webhook till sajten',
    usedFor: 'Att betalda ordrar markeras som betalda direkt.',
    run: async () => {
      if (!process.env.STRIPE_SECRET_KEY) return fail('STRIPE_SECRET_KEY saknas i miljön.');
      if (!process.env.STRIPE_WEBHOOK_SECRET) return warn('STRIPE_WEBHOOK_SECRET saknas, så webhooken kan inte verifieras.');
      const host = new URL(SITE_URL).host;
      const list = await withTimeout(stripe.webhookEndpoints.list({ limit: 50 }));
      const ours = list.data.find(w => {
        try { return new URL(w.url).host.replace(/^www\./, '') === host.replace(/^www\./, ''); } catch { return false; }
      });
      if (!ours) return warn(`Ingen webhook pekar på ${host}. Kassan och nattkörningen bekräftar ändå betalda ordrar.`);
      if (ours.status !== 'enabled') return warn(`Webhooken till ${host} är avstängd i Stripe.`);
      return ok(`Aktiv mot ${host}.`);
    },
  },

  // ── Firebase ───────────────────────────────────────────────────────────────
  {
    id: 'firestore', group: 'Firebase', name: 'Databas (Firestore)',
    usedFor: 'Ordrar, katalog, inställningar — hela sajten.',
    run: async () => {
      await withTimeout(db.collection('settings').doc('timeslots').get());
      return ok('Läser.');
    },
  },
  {
    id: 'firebase-auth', group: 'Firebase', name: 'Inloggning (Auth)',
    usedFor: 'Kund- och admininloggning.',
    run: async () => {
      await withTimeout(auth.listUsers(1));
      return ok('Svarar.');
    },
  },

  // ── Notifications ──────────────────────────────────────────────────────────
  {
    id: 'resend', group: 'Resend', name: 'E-post',
    usedFor: 'Orderbekräftelse med kvitto och statusmejl.',
    run: async () => {
      const key = process.env.RESEND_API_KEY ?? '';
      if (!key) return fail('RESEND_API_KEY saknas. Inga mejl skickas.');
      // Listing domains reads and sends nothing.
      const res = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const data = await res.json().catch(() => ({}));
      // A send-only key may not list domains, but being told so proves the key
      // itself is valid — which is all this can learn without sending a mail.
      if (data?.name === 'restricted_api_key') return ok('Nyckeln fungerar (begränsad till utskick).');
      if (!res.ok) return fail(`Resend nekar nyckeln: ${redact(data?.message ?? `HTTP ${res.status}`)}`);
      const fromDomain = (process.env.RESEND_FROM ?? '').match(/@([^>\s]+)/)?.[1]?.toLowerCase();
      if (!fromDomain) return warn('RESEND_FROM saknas, så testavsändaren används och kunder får inga mejl.');
      const domain = (data.data ?? []).find((d: any) => String(d.name).toLowerCase() === fromDomain);
      if (!domain) return warn(`Domänen ${fromDomain} finns inte i Resend-kontot.`);
      return domain.status === 'verified'
        ? ok(`Skickar från ${fromDomain}.`)
        : warn(`Domänen ${fromDomain} är inte verifierad (${domain.status}).`);
    },
  },
  {
    id: '46elks', group: '46elks', name: 'SMS',
    usedFor: 'Statusutskick per SMS.',
    run: async () => {
      const user = process.env.ELKS_API_USERNAME, pass = process.env.ELKS_API_PASSWORD;
      if (!user || !pass) return fail('46elks-inloggningen saknas. Inga SMS skickas.');
      const res = await fetch('https://api.46elks.com/a1/me', {
        headers: { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) return fail(`46elks nekar inloggningen (HTTP ${res.status}).`);
      const me = await res.json().catch(() => ({}));
      // 46elks reports money in 1/10000 of the account currency.
      const balance = Number(me.balance) / 10000;
      if (!Number.isFinite(balance)) return ok('Inloggningen fungerar.');
      const text = `Saldo ${balance.toFixed(2).replace('.', ',')} ${me.currency ?? 'SEK'}.`;
      return balance < 20 ? warn(`${text} Fyll på snart, annars slutar SMS gå ut.`) : ok(text);
    },
  },
  {
    id: 'expo-push', group: 'Expo', name: 'Push-notiser',
    usedFor: 'Notiser till iOS-appen när en order ändras.',
    run: async () => {
      // Asking for the receipts of no tickets is Expo's one request that sends nothing.
      const res = await fetch('https://exp.host/--/api/v2/push/getReceipts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ids: [] }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return res.ok ? ok('Svarar.') : fail(`Expo svarar inte (HTTP ${res.status}).`);
    },
  },
];

export async function runServiceChecks(): Promise<ServiceCheck[]> {
  lastPlaceId = null;
  // Autocomplete first, so details can reuse a real place id; the rest in parallel.
  const [first, ...rest] = CHECKS;
  const results: ServiceCheck[] = [await runOne(first)];
  results.push(...(await Promise.all(rest.map(runOne))));
  return results;
}

async function runOne({ run, ...meta }: CheckDef): Promise<ServiceCheck> {
  const started = Date.now();
  try {
    const verdict = await run();
    return { ...meta, ...verdict, ms: Date.now() - started };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const detail = /timeout|aborted/i.test(msg)
      ? `Inget svar inom ${TIMEOUT_MS / 1000} sekunder.`
      : `Fel: ${redact(msg)}`;
    return { ...meta, status: 'fail', detail, ms: Date.now() - started };
  }
}
