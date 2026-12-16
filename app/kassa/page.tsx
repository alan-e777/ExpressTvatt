'use client';

import { useEffect, useState, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { loadStripe } from '@stripe/stripe-js';
import { Elements, PaymentElement, useStripe, useElements } from '@stripe/react-stripe-js';
import Link from 'next/link';
import { onAuthStateChanged } from 'firebase/auth';
import { doc, setDoc, getDoc, arrayUnion } from 'firebase/firestore';
import { IconShieldCheck, IconLock, IconMapPin, IconClock, IconUser, IconMail, IconPhone, IconShoppingBag, IconArrowRight, IconCalendar, IconNotes, IconChevronUp, IconX, IconCheck } from '@tabler/icons-react';
import { auth, db } from '@/lib/firebase-client';
import AddressAutocomplete from '@/components/AddressAutocomplete';
import DatePicker from '@/components/DatePicker';
import TimePicker from '@/components/TimePicker';
import Confetti from '@/components/Confetti';
import { formatPersonnummer, isValidPersonnummer, normalizeRutEligible, rutRefundKr, RUT_DISCOUNT_PERCENT } from '@/lib/rut';
import { DISCOUNT_DEFAULTS, computeCartTotals, mattvattLinePct, type DiscountSettings } from '@/lib/discount';
import { fetchTimeSlots, TIMESLOT_DEFAULTS, type TimeSlotSettings } from '@/lib/timeslots';
import { MATTVATT_CATEGORY } from '@/lib/serviceCategories';
import { NEWSLETTER_LABEL } from '@/lib/newsletter';
import {
  SAME_DAY_CLOSED_NOTICE, SAME_DAY_DEFAULTS, SAME_DAY_NOTICE,
  fetchSameDayRule, isSameDayPickupOpen, nowInSweden, sameDayMinEndHour,
  type SameDayRule,
} from '@/lib/sameDay';

const stripePromise = loadStripe(process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY!);

// `note` is the customer's own input on a line ("korta 2 cm"); `amount` is the
// measured size of a per-kg / per-m² line, already folded into `price` and
// carried on to the payment route, which re-derives the price from it. Two lines
// can share an id and differ only by one of these, so neither is a usable React
// key alone.
type CartItem = { id: string; name: string; price: number; qty: number; type: string; note?: string; amount?: number };

/** Stable per-line key: id alone collides across notes and across amounts. */
const lineKey = (item: CartItem) => `${item.id}@${item.amount ?? ''}::${item.note ?? ''}`;
type SavedAddress = { address: string; postalCode: string; deliveryNote?: string };

function formatPrice(kr: number) { return `${kr} kr`; }

// ── Pickup / delivery scheduling helpers ────────────────────────────────────
const pad2 = (n: number) => String(n).padStart(2, '0');

function toYMD(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function addDaysYMD(ymd: string, n: number): string {
  const [y, mo, da] = ymd.split('-').map(Number);
  const d = new Date(y, mo - 1, da);
  d.setDate(d.getDate() + n);
  return toYMD(d);
}

function SuccessCard({ orderId }: { orderId: string | null }) {
  const orderNo = orderId ? `#${orderId.slice(-7).toUpperCase()}` : '—';
  return (
    <div className="success-box" style={{ position: 'relative', overflow: 'hidden' }}>
      <Confetti />
      <div style={{ position: 'relative', zIndex: 2, display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%' }}>
        <div className="success-icon-circle">✓</div>
        <div className="h2" style={{ marginBottom: 10, textAlign: 'center' }}>Din beställning är mottagen</div>
        <p className="body" style={{ color: 'var(--text-muted)', textAlign: 'center', marginBottom: 20, maxWidth: 340 }}>
          Vi har tagit hand om din order och bekräftat din upphämtning.
        </p>

        <div className="order-num-pill">
          <span className="order-num-label">Viktigt! Spara detta</span>
          <span className="order-num-value">{orderNo}</span>
        </div>

        <p className="small" style={{ color: 'var(--text-muted)', textAlign: 'center', margin: '20px 0 28px', maxWidth: 320, lineHeight: 1.6 }}>
          Du får uppdateringar i varje steg: upphämtning → tvätt → leverans.
        </p>

        <Link href="/" className="btn-primary" style={{ textDecoration: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          Tillbaka till startsidan
        </Link>
      </div>
    </div>
  );
}

function PaymentForm({ totalKr, orderId, onBack, onPaid }: { totalKr: number; orderId: string | null; onBack: () => void; onPaid: () => void }) {
  const stripe   = useStripe();
  const elements = useElements();
  const [status,   setStatus]   = useState<'idle' | 'processing' | 'success' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!stripe || !elements) return;
    setStatus('processing');
    setErrorMsg(null);
    // `return_url` is required for redirect-based methods (Klarna, Swish, bank
    // redirects). Card payments still resolve inline thanks to `if_required`.
    const { error, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: `${window.location.origin}/order-bekraftelse` },
      redirect: 'if_required',
    });
    if (error) { setErrorMsg(error.message ?? 'Betalningen misslyckades.'); setStatus('error'); return; }

    // Settle the order server-side without waiting for Stripe's webhook, so a
    // misconfigured or failing webhook can never leave a paid order looking
    // like an abandoned checkout. Idempotent — safe if the webhook won the race.
    if (paymentIntent?.id) {
      await fetch('/api/confirm-order', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ paymentIntentId: paymentIntent.id }),
      }).catch(() => { /* webhook + reconcile cron remain as backstops */ });
    }

    setStatus('success');
    onPaid();
  }

  if (status === 'success') {
    return <SuccessCard orderId={orderId} />;
  }

  return (
    <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-md)' }}>
      <span className="label">Kortuppgifter</span>
      <div className="stripe-wrap"><PaymentElement /></div>
      {errorMsg && <p className="error-msg">{errorMsg}</p>}
      <button
        type="submit"
        className="btn-primary"
        disabled={!stripe || status === 'processing'}
        style={{ background: 'var(--forest-light)', color: 'var(--forest-dark)' }}
      >
        <IconLock size={14} stroke={1.5} />
        {status === 'processing' ? 'Behandlar…' : `Betala ${formatPrice(totalKr)}`}
      </button>
      <div className="trust-row">
        <IconShieldCheck size={13} stroke={1.5} />
        <span className="micro">256-bit SSL</span>
        <span className="micro" style={{ margin: '0 8px' }}>·</span>
        <span className="micro">Säkrad via </span>
        <span className="micro" style={{ color: '#635bff' }}>stripe</span>
      </div>
      <button type="button" onClick={onBack}
        style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 13, cursor: 'pointer', marginTop: 4 }}>
        ← Ändra detaljer
      </button>
    </form>
  );
}

function CheckoutForm() {
  const searchParams = useSearchParams();

  const [items,        setItems]        = useState<CartItem[]>([]);
  const [userId,       setUserId]       = useState<string | undefined>();
  // 'done' is the test-order path: a 0 kr basket is settled server-side, so
  // there is no payment step to render at all.
  const [step,         setStep]         = useState<'form' | 'payment' | 'done'>('form');
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [orderId,      setOrderId]      = useState<string | null>(null);
  const [paid,         setPaid]         = useState(false);
  const [loadError,    setLoadError]    = useState<string | null>(null);
  const [submitting,   setSubmitting]   = useState(false);

  const [name,             setName]             = useState('');
  const [email,            setEmail]            = useState('');
  const [phone,            setPhone]            = useState('');

  const [address,          setAddress]          = useState('');
  const [postalCode,       setPostalCode]       = useState('');
  const [addressConfirmed, setAddressConfirmed] = useState(false);
  // The address field fell back to hand-typed street + postcode because the
  // Google lookup failed. See `allowManual` in AddressAutocomplete.
  const [addressManual,    setAddressManual]    = useState(false);
  const [pickupDate,       setPickupDate]       = useState('');
  const [pickupTime,       setPickupTime]       = useState('');
  const [deliveryDate,     setDeliveryDate]     = useState('');
  const [deliveryTime,     setDeliveryTime]     = useState('');
  const [notes,            setNotes]            = useState('');
  const [rutAvdrag,        setRutAvdrag]        = useState(false);
  // Guest marketing consent. Pre-ticked at the owner's decision (2026-10-30) —
  // the customer unticks it to decline. Note this is the *checkout* box only:
  // the signup boxes on both surfaces stay unticked. See lib/newsletter.ts.
  const [newsletter,       setNewsletter]       = useState(true);
  const [personnummer,     setPersonnummer]     = useState('');
  const [formError,        setFormError]        = useState('');
  const [savedAddresses,   setSavedAddresses]   = useState<SavedAddress[]>([]);
  const [savedPick,        setSavedPick]        = useState<SavedAddress | null>(null);
  const [timeSlots,        setTimeSlots]        = useState<TimeSlotSettings | null>(null);
  const [sameDayRule,      setSameDayRule]      = useState<SameDayRule>(SAME_DAY_DEFAULTS);
  const [profileCard,      setProfileCard]      = useState<{ name: string; email: string; phone: string } | null>(null);
  const [editingContact,   setEditingContact]   = useState(false);
  const [sheetOpen,        setSheetOpen]        = useState(false);
  const [discountSettings, setDiscountSettings] = useState<DiscountSettings>(DISCOUNT_DEFAULTS);
  const [strukenDiscounts, setStrukenDiscounts] = useState<Record<string, number>>({});
  // Which lines RUT may be deducted from — read from the catalogue rather than
  // carried in the cart URL, so the preview here is derived from the same source
  // create-cart-payment prices from and cannot be talked out of it by a link.
  const [rutEligibleById, setRutEligibleById] = useState<Record<string, boolean>>({});
  const [mattvattRutEligible, setMattvattRutEligible] = useState(true);
  const [isFirstTime,      setIsFirstTime]      = useState(false);
  const [deliverySettings, setDeliverySettings] = useState<{ freeDeliveryThresholdKr: number; deliveryFeeKr: number }>({ freeDeliveryThresholdKr: 0, deliveryFeeKr: 0 });

  useEffect(() => {
    try {
      const raw = searchParams.get('cart') ?? '[]';
      setItems(JSON.parse(decodeURIComponent(raw)));
    } catch { setItems([]); }
    // Carry the RUT choice over from the service-selection screen.
    if (searchParams.get('rut') === '1') setRutAvdrag(true);
  }, [searchParams]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, u => setUserId(u?.uid));
    return unsub;
  }, []);

  // Discount settings (public) + per-item struken discounts, to mirror what the
  // server will charge. Mattvätt discounts come from the settings doc.
  useEffect(() => {
    fetch('/api/discount-settings')
      .then(r => r.json() as Promise<DiscountSettings>)
      .then(setDiscountSettings)
      .catch(() => {});
    fetch('/api/struken-tvatt')
      .then(r => r.json() as Promise<{ id: string; discountPercent?: number; rutEligible?: boolean }[]>)
      .then(products => {
        const map: Record<string, number> = {};
        const rut: Record<string, boolean> = {};
        for (const p of products) {
          map[p.id] = p.discountPercent ?? 0;
          rut[p.id] = normalizeRutEligible(p.rutEligible);
        }
        setStrukenDiscounts(map);
        setRutEligibleById(rut);
      })
      .catch(() => {});
    // Mattvätt is priced from settings and has no catalogue products, so its RUT
    // eligibility only exists on the category. A failed read leaves it eligible,
    // matching how every line behaved before the flag existed.
    fetch('/api/service-categories')
      .then(r => r.json() as Promise<{ name: string; rutEligible?: boolean }[]>)
      .then(metas => {
        if (!Array.isArray(metas)) return;
        setMattvattRutEligible(metas.find(m => m.name === MATTVATT_CATEGORY)?.rutEligible !== false);
      })
      .catch(() => {});
    fetch('/api/delivery-settings')
      .then(r => r.json() as Promise<{ freeDeliveryThresholdKr: number; deliveryFeeKr: number }>)
      .then(setDeliverySettings)
      .catch(() => {});
    // Bookable pickup/delivery windows — admin-editable, see lib/timeslots.ts.
    fetchTimeSlots().then(setTimeSlots).catch(() => {});
    fetchSameDayRule().then(setSameDayRule).catch(() => {});
  }, []);

  useEffect(() => {
    if (!userId) { setSavedAddresses([]); setProfileCard(null); return; }
    const u = auth.currentUser;
    getDoc(doc(db, 'customers', userId)).then(snap => {
      const data = snap.exists() ? snap.data() : {};
      setSavedAddresses((data.addresses ?? []) as SavedAddress[]);
      const n = u?.displayName || data.name || '';
      const e = u?.email       || data.email || '';
      const p = data.phone     || '';
      if (n || e || p) {
        setProfileCard({ name: n, email: e, phone: p });
        if (n) setName(n);
        if (e) setEmail(e);
        if (p) setPhone(p);
      }
      // Pre-fill RUT from the saved profile preference.
      if (data.rutEnabled) {
        setRutAvdrag(true);
        if (data.personnummer) setPersonnummer(formatPersonnummer(data.personnummer));
      }
    }).catch(() => {});
  }, [userId]);

  // First-time eligibility is decided by the server, from the same function
  // create-cart-payment uses to price the order — so the total on screen always
  // matches the amount charged. Deriving it here from the customer's own
  // Firestore doc could disagree, since that doc is client-writable.
  useEffect(() => {
    if (!userId) { setIsFirstTime(false); return; }
    let cancelled = false;
    auth.currentUser?.getIdToken()
      .then(token => fetch('/api/first-time-eligibility', { headers: { Authorization: `Bearer ${token}` } }))
      .then(r => r?.json())
      .then(d => { if (!cancelled) setIsFirstTime(!!d?.isFirstTime); })
      .catch(() => { if (!cancelled) setIsFirstTime(false); });
    return () => { cancelled = true; };
  }, [userId]);
  const perItemPct = (id: string) =>
    id.startsWith('matta-')
      ? mattvattLinePct(discountSettings.mattvatt, id)
      : (strukenDiscounts[id] ?? 0);
  const rutEligibleFor = (id: string) =>
    id.startsWith('matta-') ? mattvattRutEligible : (rutEligibleById[id] ?? true);
  const { subtotalKr, totalKr, savingsKr, rutEligibleTotalKr } = computeCartTotals(
    items.map(i => ({ ...i, rutEligible: rutEligibleFor(i.id) })),
    perItemPct,
    { firstTimeDiscountPercent: discountSettings.firstTimeDiscountPercent, multipleDiscountsAllowed: discountSettings.multipleDiscountsAllowed },
    isFirstTime,
  );

  // Delivery fee — free once the discounted total reaches the admin threshold.
  // Mirrors create-cart-payment so the displayed total equals the charged amount.
  const deliveryFeeKr = items.length > 0 && totalKr < deliverySettings.freeDeliveryThresholdKr
    ? deliverySettings.deliveryFeeKr
    : 0;
  // RUT-avdrag is deducted directly from what the customer pays — items only,
  // and only the lines the admin marked RUT-eligible. Mirrors create-cart-payment
  // exactly, so the figure shown here is the figure charged.
  const rutDiscountKr = rutAvdrag ? rutRefundKr(rutEligibleTotalKr) : 0;
  const grandTotalKr = totalKr - rutDiscountKr + deliveryFeeKr;

  // Whether pickup can still be booked today is the same-day rule: past the
  // 14:00 cutoff, or no window left that still gives the driver the admin's
  // lead time. `nowInSweden` rather than the browser clock, so a customer
  // abroad is shown exactly what `create-cart-payment` will accept.
  const swedishNow = nowInSweden();
  const pickupSlots = (timeSlots ?? TIMESLOT_DEFAULTS).pickup;
  const sameDayOpen = isSameDayPickupOpen(swedishNow.hour, pickupSlots, sameDayRule);
  const minPickupDate = sameDayOpen ? swedishNow.ymd : addDaysYMD(swedishNow.ymd, 1);

  // On today's date, a window closing sooner than the lead time is greyed out.
  const pickupMinEndHour = pickupDate === swedishNow.ymd
    ? sameDayMinEndHour(swedishNow.hour, sameDayRule)
    : undefined;

  // Delivery must be at least 3 calendar days after pickup.
  const earliestDeliveryDate = pickupDate ? addDaysYMD(pickupDate, 3) : addDaysYMD(minPickupDate, 3);

  // A basket can sit open across the cutoff: a date picked at 13:55 is no
  // longer bookable at 14:05. Guarded on `timeSlots` having loaded, because
  // until then `minPickupDate` is derived from the default windows and could
  // throw away a perfectly valid choice.
  useEffect(() => {
    if (!timeSlots || !pickupDate) return;
    if (pickupDate >= minPickupDate) return;
    setPickupDate(minPickupDate);
    setPickupTime('');
  }, [timeSlots, pickupDate, minPickupDate]);

  // When pickup date changes, bump delivery date forward if it's no longer valid.
  useEffect(() => {
    if (!pickupDate) return;
    const minDelivery = addDaysYMD(pickupDate, 3);
    if (deliveryDate && deliveryDate >= minDelivery) return;
    setDeliveryDate(minDelivery);
    setDeliveryTime('');
  }, [pickupDate]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // A saved address never counts as typed by hand, even if the field had
    // switched modes before the customer picked one.
    const typedAddress = addressManual && !savedPick;
    if (!name.trim()) {
      setFormError('Namn krävs.');
      return;
    }
    if (!email.trim() || !email.includes('@')) {
      setFormError('Ange en giltig e-postadress.');
      return;
    }
    if (!phone.trim()) {
      setFormError('Telefonnummer krävs.');
      return;
    }
    if (!addressConfirmed || !address.trim()) {
      setFormError(typedAddress
        ? 'Skriv gatuadress med nummer och ett postnummer med fem siffror.'
        : 'Välj en adress från förslagslistan.');
      return;
    }
    if (!pickupDate || !pickupTime) {
      setFormError('Välj datum och tid för upphämtning.');
      return;
    }
    if (!deliveryDate || !deliveryTime) {
      setFormError('Välj datum och tid för avlämning.');
      return;
    }
    const dayDiff = Math.round(
      (new Date(deliveryDate).getTime() - new Date(pickupDate).getTime()) / (24 * 60 * 60 * 1000)
    );
    if (dayDiff < 3) {
      setFormError('Avlämning måste vara minst 3 dagar efter upphämtning.');
      return;
    }
    if (rutAvdrag && !isValidPersonnummer(personnummer)) {
      setFormError('Ange ett giltigt 10-siffrigt personnummer för RUT-avdrag.');
      return;
    }
    setFormError('');
    setSubmitting(true);
    try {
      const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : null;
      const res = await fetch('/api/create-cart-payment', {
        method:  'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body:    JSON.stringify({ customerId: userId, name: name.trim(), email: email.trim(), phone: phone.trim(), address, postalCode, date: pickupDate, time: pickupTime, deliveryDate, deliveryTime, notes: notes.trim(), items, rutAvdrag, personnummer: rutAvdrag ? personnummer : '', newsletter, addressManual: typedAddress }),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? 'Fel vid betalning.');
      const data = await res.json();
      setOrderId(data.orderId ?? null);
      if (data.testOrder) {
        // Nothing to charge and nothing to confirm — the order already exists
        // and is marked paid. Straight to the confirmation card.
        setPaid(true);
        setStep('done');
      } else {
        setClientSecret(data.clientSecret);
        setStep('payment');
      }
      // A hand-typed address is not saved to the profile: it has not been
      // checked against the service area, and a saved address skips the
      // lookup — and with it the flag — on every later checkout.
      if (userId && !typedAddress) {
        setDoc(doc(db, 'customers', userId), {
          addresses: arrayUnion({ address, postalCode, deliveryNote: savedPick?.deliveryNote ?? '' }),
        }, { merge: true }).catch(() => {});
      }
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : 'Något gick fel.');
    } finally {
      setSubmitting(false);
    }
  }

  const Summary = () => (
    <div className="order-summary" style={{ marginBottom: 'var(--sp-lg)' }}>
      <div className="body-bold" style={{ marginBottom: 'var(--sp-md)' }}>
        Din bokning
      </div>
      {items.map(item => (
        <div key={lineKey(item)} className="summary-row">
          <span className="small" style={{ minWidth: 0 }}>
            {item.qty}× {item.name}
            {item.note && <span style={{ display: 'block', color: 'var(--forest-dark)', fontSize: 12, overflowWrap: 'anywhere' }}>{item.note}</span>}
          </span>
          <span className="small">{item.price * item.qty} kr</span>
        </div>
      ))}
      <div className="summary-divider" />
      {savingsKr > 0 && (
        <>
          <div className="summary-row">
            <span className="small">Delsumma</span>
            <span className="small">{formatPrice(subtotalKr)}</span>
          </div>
          <div className="summary-row">
            <span className="small" style={{ color: 'var(--forest-dark)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              Rabatt
              {isFirstTime && (
                <span style={{ background: 'var(--forest-dark)', color: 'var(--moss)', borderRadius: 'var(--radius-pill)', padding: '1px 7px', fontSize: 10, fontWeight: 600 }}>
                  Förstagångsrabatt
                </span>
              )}
            </span>
            <span className="small" style={{ color: 'var(--forest-dark)', fontWeight: 600 }}>−{formatPrice(savingsKr)}</span>
          </div>
        </>
      )}
      {rutDiscountKr > 0 && (
        <div className="summary-row">
          <span className="small" style={{ color: 'var(--forest-dark)' }}>RUT-avdrag −{RUT_DISCOUNT_PERCENT}%</span>
          <span className="small" style={{ color: 'var(--forest-dark)', fontWeight: 600 }}>−{formatPrice(rutDiscountKr)}</span>
        </div>
      )}
      <div className="summary-row">
        <span className="small">Leverans</span>
        <span className="small">{deliveryFeeKr > 0 ? formatPrice(deliveryFeeKr) : 'Gratis'}</span>
      </div>
      <div className="summary-row">
        <span className="small">Totalt</span>
        <span className="summary-total">{formatPrice(grandTotalKr)}</span>
      </div>
    </div>
  );

  if (items.length === 0) {
    return (
      <div className="form-page of">
        <div className="success-box">
          <div
            className="success-icon-circle"
            style={{ background: 'var(--linen)', color: 'var(--forest-dark)' }}
          >
            <IconShoppingBag size={30} stroke={1.5} />
          </div>
          <div className="h2" style={{ marginBottom: 10, textAlign: 'center' }}>
            Din varukorg är tom
          </div>
          <p className="body" style={{ color: 'var(--text-muted)', textAlign: 'center', marginBottom: 28, maxWidth: 320 }}>
            Lägg till en tjänst så hämtar vi upp, tvättar och levererar tillbaka — hela vägen hem till din dörr.
          </p>
          <Link
            href="/order"
            className="btn-primary"
            style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}
          >
            Boka en tjänst
            <IconArrowRight size={16} stroke={2} />
          </Link>
        </div>
      </div>
    );
  }

  if (step === 'done') {
    return (
      <div className="form-page of">
        <SuccessCard orderId={orderId} />
      </div>
    );
  }

  if (step === 'payment' && clientSecret) {
    return (
      <div className="form-page of">
        {!paid && <Summary />}
        <Elements stripe={stripePromise} options={{ clientSecret }}>
          <PaymentForm totalKr={grandTotalKr} orderId={orderId} onBack={() => setStep('form')} onPaid={() => setPaid(true)} />
        </Elements>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="form-page of of-flow has-bar">
      <div className="checkout-card" style={{ padding: 'var(--sp-xl)' }}>
      <div className="of-form">

      {/* ── Contact ──────────────────────────────────────────────────── */}
      <div className="of-section">
      {profileCard && !editingContact ? (
        <div style={{
          background: 'var(--linen)',
          borderRadius: 'var(--radius-md)',
          border: '0.5px solid rgba(74,124,89,0.12)',
          padding: 'var(--sp-md) var(--sp-lg)',
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--sp-md)',
          marginBottom: 'var(--sp-md)',
        }}>
          <div style={{
            width: 38,
            height: 38,
            borderRadius: '50%',
            background: 'var(--forest-dark)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}>
            <span style={{ fontFamily: 'Playfair Display, serif', fontSize: 15, color: 'var(--moss)', fontWeight: 500 }}>
              {profileCard.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2) || '?'}
            </span>
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <span className="section-label" style={{ marginBottom: 4 }}>Dina uppgifter</span>
            <p style={{ fontFamily: 'DM Sans, sans-serif', fontSize: 14, fontWeight: 500, color: 'var(--text-dark)', margin: 0 }}>
              {name || profileCard.name}
            </p>
            <p style={{ fontFamily: 'DM Sans, sans-serif', fontSize: 12, color: 'var(--text-muted)', margin: '2px 0 0', lineHeight: 1.4 }}>
              {email || profileCard.email}{phone ? ` · ${phone}` : (profileCard.phone ? ` · ${profileCard.phone}` : '')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setEditingContact(true)}
            style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 12, cursor: 'pointer', padding: 0, fontFamily: 'DM Sans, sans-serif', flexShrink: 0 }}
          >
            Ändra
          </button>
        </div>
      ) : (
        <>
          {profileCard && editingContact && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-xs)' }}>
              <span className="section-label" style={{ margin: 0 }}>Dina uppgifter</span>
              <button
                type="button"
                onClick={() => setEditingContact(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 12, cursor: 'pointer', padding: 0, fontFamily: 'DM Sans, sans-serif' }}
              >
                ← Avbryt
              </button>
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-sm)' }}>
            <div className="input-group">
              <label className="field-label">
                <IconUser size={11} stroke={1.5} style={{ display: 'inline', marginRight: 4 }} />
                Namn
              </label>
              <input
                className="input"
                type="text"
                placeholder="För- och efternamn"
                value={name}
                onChange={e => setName(e.target.value)}
                autoComplete="name"
              />
            </div>
            <div className="input-group">
              <label className="field-label">
                <IconMail size={11} stroke={1.5} style={{ display: 'inline', marginRight: 4 }} />
                E-post
              </label>
              <input
                className="input"
                type="email"
                placeholder="din@mail.se"
                value={email}
                onChange={e => setEmail(e.target.value)}
                autoComplete="email"
              />
            </div>
          </div>
          <div className="input-group">
            <label className="field-label">
              <IconPhone size={11} stroke={1.5} style={{ display: 'inline', marginRight: 4 }} />
              Telefon
            </label>
            <input
              className="input"
              type="tel"
              placeholder="070 000 00 00"
              value={phone}
              onChange={e => setPhone(e.target.value)}
              autoComplete="tel"
            />
          </div>
        </>
      )}
      </div>

      {/* ── Adress ───────────────────────────────────────────────────── */}
      <div className="of-section">
      <div className="input-group">
        <label className="field-label">
          <IconMapPin size={11} stroke={1.5} style={{ display: 'inline', marginRight: 4 }} />
          Adress
        </label>
        {savedAddresses.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8, alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'DM Sans, sans-serif' }}>Sparade:</span>
            {savedAddresses.map((sa, i) => (
              <button
                key={i}
                type="button"
                onClick={() => { setSavedPick(sa); setAddress(sa.address); setPostalCode(sa.postalCode); setAddressConfirmed(true); setNotes(sa.deliveryNote || ''); }}
                style={{
                  background: savedPick?.address === sa.address ? 'var(--forest-dark)' : 'var(--linen)',
                  color: savedPick?.address === sa.address ? 'var(--moss)' : 'var(--text-dark)',
                  border: '0.5px solid transparent',
                  borderRadius: 'var(--radius-pill)',
                  padding: '3px 10px',
                  fontSize: 12,
                  fontFamily: 'DM Sans, sans-serif',
                  cursor: 'pointer',
                }}
              >
                {sa.address}
              </button>
            ))}
          </div>
        )}
        {savedPick ? (
          <div className="input" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 15, fontFamily: 'DM Sans, sans-serif', color: 'var(--text-dark)' }}>
              {savedPick.address}{savedPick.postalCode ? `, ${savedPick.postalCode}` : ''}
            </span>
            <button
              type="button"
              onClick={() => { setSavedPick(null); setAddress(''); setPostalCode(''); setAddressConfirmed(false); setNotes(''); }}
              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 12, cursor: 'pointer', padding: 0, fontFamily: 'DM Sans, sans-serif', flexShrink: 0, marginLeft: 8 }}
            >
              Ändra
            </button>
          </div>
        ) : (
          <AddressAutocomplete
            value={address}
            onChange={setAddress}
            onSelect={(addr, zip) => { setAddress(addr); setPostalCode(zip); }}
            onConfirmChange={setAddressConfirmed}
            allowManual
            onManualChange={setAddressManual}
          />
        )}
      </div>
      </div>

      {/* ── Upphämtning & Avlämning — two vertical cards ─────────────── */}
      <div className="of-section">
      <div className="of-dt-cards">
        {/* Upphämtning (pickup) */}
        <div className="of-dt-card">
          <div className="of-dt-title"><IconCalendar size={14} stroke={1.5} /> Upphämtning</div>
          {/* The cutoff sits above the date picker, the moment it actually
              matters — and it is now enforced, so once it has passed the line
              says so rather than advertising a promise the picker has already
              withdrawn. See `lib/sameDay.ts`. */}
          <p className="of-cutoff" style={{ marginBottom: 'var(--sp-md)' }}>
            <IconClock size={14} stroke={1.6} aria-hidden />
            <span>{sameDayOpen ? SAME_DAY_NOTICE : SAME_DAY_CLOSED_NOTICE}</span>
          </p>
          <div className="input-group" style={{ marginBottom: 'var(--sp-sm)' }}>
            <label className="field-label">Datum</label>
            <DatePicker value={pickupDate} onChange={setPickupDate} placeholder="Välj datum" minDate={minPickupDate} />
          </div>
          <div className="input-group" style={{ marginBottom: 0 }}>
            <label className="field-label">
              <IconClock size={11} stroke={1.5} style={{ display: 'inline', marginRight: 4 }} />
              Tid
            </label>
            <TimePicker value={pickupTime} onChange={setPickupTime} placeholder="Välj tid" kind="pickup" minEndHour={pickupMinEndHour} />
          </div>
        </div>

        {/* Avlämning (delivery) */}
        <div className="of-dt-card">
          <div className="of-dt-title"><IconCalendar size={14} stroke={1.5} /> Avlämning</div>
          <div className="input-group" style={{ marginBottom: 'var(--sp-sm)' }}>
            <label className="field-label">Datum</label>
            <DatePicker value={deliveryDate} onChange={setDeliveryDate} placeholder="Välj datum" minDate={earliestDeliveryDate} />
          </div>
          <div className="input-group" style={{ marginBottom: 0 }}>
            <label className="field-label">
              <IconClock size={11} stroke={1.5} style={{ display: 'inline', marginRight: 4 }} />
              Tid
            </label>
            <TimePicker value={deliveryTime} onChange={setDeliveryTime} placeholder="Välj tid" kind="delivery" />
          </div>
          <p className="micro" style={{ color: 'var(--text-muted)', margin: 'var(--sp-sm) 0 0' }}>
            Minst 3 dagar efter upphämtning.
          </p>
        </div>
      </div>
      </div>

      {/* ── Anteckning ───────────────────────────────────────────────── */}
      <div className="of-section">
      <div className="input-group" style={{ marginBottom: 0 }}>
        <label className="field-label">
          <IconNotes size={11} stroke={1.5} style={{ display: 'inline', marginRight: 4 }} />
          Anteckning (valfritt)
        </label>
        <textarea className="input textarea" placeholder="t.ex. C/O, Specialinstruktioner mm..."
          value={notes} onChange={e => setNotes(e.target.value)} rows={3} />
      </div>
      </div>

      {/* ── RUT-Avdrag ───────────────────────────────────────────────── */}
      <div className="of-section">
      <div style={{
        border: `0.5px solid ${rutAvdrag ? 'var(--moss)' : 'rgba(74,124,89,0.18)'}`,
        borderRadius: 'var(--radius-md)',
        background: rutAvdrag ? 'var(--linen)' : 'transparent',
        padding: 'var(--sp-md) var(--sp-lg)',
        transition: 'background 0.15s ease, border-color 0.15s ease',
      }}>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sp-md)', cursor: 'pointer' }}>
          <span
            aria-hidden="true"
            style={{
              width: 22, height: 22, borderRadius: 6, flexShrink: 0, marginTop: 1,
              border: rutAvdrag ? 'none' : '1.5px solid rgba(74,124,89,0.4)',
              background: rutAvdrag ? 'var(--forest-dark)' : 'transparent',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            {rutAvdrag && <IconCheck size={14} stroke={2.5} color="var(--moss)" />}
          </span>
          <input
            type="checkbox"
            checked={rutAvdrag}
            onChange={e => setRutAvdrag(e.target.checked)}
            style={{ position: 'absolute', opacity: 0, width: 0, height: 0 }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="body-bold" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              RUT-Avdrag
              <span style={{
                background: 'var(--forest-dark)', color: 'var(--moss)',
                borderRadius: 'var(--radius-pill)', padding: '1px 8px',
                fontSize: 11, fontWeight: 600, fontFamily: 'DM Sans, sans-serif',
              }}>
                −{RUT_DISCOUNT_PERCENT}%
              </span>
            </div>
            <p className="micro" style={{ color: 'var(--text-muted)', margin: '4px 0 0', lineHeight: 1.5 }}>
              {RUT_DISCOUNT_PERCENT}% RUT-avdrag dras direkt från priset — du betalar bara det rabatterade beloppet.
            </p>
          </div>
        </label>

        {/* RUT is ticked but nothing in the basket qualifies. The box deliberately
            stays on — the customer may go back and add something that does — so
            without this line the checkbox would simply appear to do nothing. */}
        {rutAvdrag && items.length > 0 && rutEligibleTotalKr === 0 && (
          <p className="micro" style={{ color: 'var(--text-muted)', margin: 'var(--sp-sm) 0 0', lineHeight: 1.5 }}>
            Ingen av tjänsterna i din varukorg ger RUT-avdrag, så priset är oförändrat.
            Avdraget dras automatiskt om du lägger till en tjänst som omfattas.
          </p>
        )}

        {rutAvdrag && (
          <div className="input-group" style={{ marginBottom: 0, marginTop: 'var(--sp-md)' }}>
            <label className="field-label">10-siffrigt Personnummer</label>
            <input
              className="input"
              type="text"
              inputMode="numeric"
              placeholder="ÅÅMMDD-XXXX"
              value={personnummer}
              onChange={e => setPersonnummer(formatPersonnummer(e.target.value))}
              maxLength={11}
              autoComplete="off"
            />
          </div>
        )}
      </div>
      </div>

      {/* ── Marketing consent (guests only) ──────────────────────────────
          A signed-in customer answered this at signup and can change it under
          Profil → Utskick; asking again here would let a checkout silently
          overwrite that. A guest has no account, so this tick is the only
          chance to ask — and the consent is stored on the order itself.
          Pre-ticked, so it must stay plainly visible and never be collapsed,
          moved below the fold or shrunk further: an opt-out the customer did
          not see is not an opportunity to decline. The export marks these rows
          `Typ: Gäst`, which is how an untouched pre-tick stays distinguishable
          from someone who actively ticked at signup. See lib/newsletter.ts. */}
      {!userId && (
        <div className="of-section">
          <label className="signup-consent">
            <input
              type="checkbox"
              checked={newsletter}
              onChange={e => setNewsletter(e.target.checked)}
            />
            <span>{NEWSLETTER_LABEL}</span>
          </label>
        </div>
      )}

      {(formError || loadError) && (
        <div style={{ paddingTop: 'var(--sp-md)' }}>
          {formError && <p className="error-msg">{formError}</p>}
          {loadError && <p className="error-msg">{loadError}</p>}
        </div>
      )}
      </div>
      </div>

      {/* ── Fixed bottom bar — tappable total + pay CTA ──────────────── */}
      <div className="of-bar of-bar--narrow">
        <div className="of-bar-inner">
          <button type="button" className="of-bar-summary" onClick={() => setSheetOpen(true)} aria-label="Visa bokning">
            <span className="of-bar-count">{items.length} {items.length === 1 ? 'produkt' : 'produkter'}{deliveryFeeKr > 0 ? ` · +${deliveryFeeKr} kr leverans` : ''}</span>
            <span className="of-bar-total">{grandTotalKr} kr <IconChevronUp size={15} stroke={2} /></span>
          </button>
          <button type="submit" className="of-bar-cta" disabled={submitting}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <IconLock size={14} stroke={1.5} />
              {submitting ? 'Förbereder…' : `Betala ${formatPrice(grandTotalKr)}`}
            </span>
          </button>
        </div>
      </div>

      {/* ── Bottom sheet — booking line items ────────────────────────── */}
      {sheetOpen && (
        <>
          <div className="of-sheet-scrim" onClick={() => setSheetOpen(false)} />
          <div className="of-sheet" role="dialog" aria-modal="true" aria-label="Din bokning">
            <div className="of-grabber" />
            <div className="of-sheet-head">
              <span className="of-sheet-title">Din bokning</span>
              <button type="button" className="of-sheet-close" onClick={() => setSheetOpen(false)} aria-label="Stäng">
                <IconX size={18} stroke={1.75} />
              </button>
            </div>
            <div className="of-sheet-body">
              {items.map(item => (
                <div key={lineKey(item)} className="of-sheet-row">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="of-sheet-row-name">{item.qty}× {item.name}</div>
                    {item.note && <div className="of-sheet-row-note">{item.note}</div>}
                    {/* A measured line already covers its own amount (it is in
                        the name), so "/ st" would misdescribe it. */}
                    <div className="of-sheet-row-per">{item.price} kr{item.amount === undefined ? ' / st' : ''}</div>
                  </div>
                  <span className="of-sheet-line">{item.price * item.qty} kr</span>
                </div>
              ))}
              {savingsKr > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 'var(--sp-md)' }}>
                  <span className="small" style={{ color: 'var(--forest-dark)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    Rabatt
                    {isFirstTime && (
                      <span style={{ background: 'var(--forest-dark)', color: 'var(--moss)', borderRadius: 'var(--radius-pill)', padding: '1px 7px', fontSize: 10, fontWeight: 600 }}>
                        Förstagångsrabatt
                      </span>
                    )}
                  </span>
                  <span className="small" style={{ color: 'var(--forest-dark)', fontWeight: 600 }}>−{formatPrice(savingsKr)}</span>
                </div>
              )}
              {rutDiscountKr > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 'var(--sp-md)' }}>
                  <span className="small" style={{ color: 'var(--forest-dark)' }}>RUT-avdrag −{RUT_DISCOUNT_PERCENT}%</span>
                  <span className="small" style={{ color: 'var(--forest-dark)', fontWeight: 600 }}>−{formatPrice(rutDiscountKr)}</span>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 'var(--sp-md)' }}>
                <span className="small">Leverans</span>
                <span className="small">{deliveryFeeKr > 0 ? formatPrice(deliveryFeeKr) : 'Gratis'}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', paddingTop: 'var(--sp-md)' }}>
                <span className="small" style={{ fontWeight: 600, color: 'var(--text-dark)' }}>Totalt</span>
                <span style={{ fontSize: 20, fontWeight: 700, color: 'var(--text-dark)' }}>{formatPrice(grandTotalKr)}</span>
              </div>
            </div>
          </div>
        </>
      )}
    </form>
  );
}

export default function KassaPage() {
  return (
    <Suspense fallback={
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 640, margin: '0 auto' }}>
        {[1, 2, 3].map(i => (
          <div key={i} className="skeleton" style={{ height: 50, borderRadius: 'var(--radius-md)' }} />
        ))}
      </div>
    }>
      <CheckoutForm />
    </Suspense>
  );
}
