import { RUT_DISCOUNT_PERCENT } from "@/lib/rut";

/**
 * Swedish standard rate, and catalogue prices already include it — consumer
 * prices have to be shown inclusive of moms under prisinformationslagen, and
 * that is what the site has always charged. So moms is *backed out* of the
 * total, never added to it: nothing here changes what anybody pays.
 *
 * There is no per-item VAT field in the catalogue, so one rate covers
 * everything. Adding a reduced-rate service later means adding that field
 * first — do not quietly let this constant stand in for it.
 */
export const MOMS_PERCENT = 25;

/** Who sold it. Read from settings/gdpr — see lib/order-receipt-server.ts. */
export type ReceiptSeller = {
  name: string;
  orgNumber: string;
  address: string;
};

/**
 * Turns a stored order document into the receipt the confirmation email shows.
 *
 * Nothing here re-prices anything. Every figure is read off the order exactly as
 * the payment route wrote it, because that route is what Stripe was told to
 * charge. Recomputing from the catalogue would let a later price change rewrite
 * an old receipt, and a receipt that disagrees with the charge is worse than no
 * receipt at all.
 *
 * The layout it feeds is the checkout summary's, line for line (see the
 * `Summary` component in app/kassa/page.tsx): lines at **list** price, then
 * Delsumma / Rabatt / RUT-avdrag / Leverans / Totalt. The customer should be
 * able to hold the email next to the screen they paid on and see the same
 * numbers in the same order.
 */

export type ReceiptLine = {
  qty: number;
  name: string;
  /** The customer's own instruction for the line ("korta 2 cm"), or "". */
  note: string;
  /** qty × list price, in whole kr — the figure the checkout showed. */
  lineKr: number;
};

export type OrderReceipt = {
  lines: ReceiptLine[];
  subtotalKr: number;
  /** Item + first-time savings. 0 hides the row, exactly as the checkout does. */
  discountKr: number;
  firstTime: boolean;
  rutKr: number;
  rutPercent: number;
  deliveryFeeKr: number;
  /** What was actually charged. */
  totalKr: number;
  /**
   * The moms already contained in the invoice amount, as a decimal figure.
   *
   * The base is the **full price before RUT** — the discounted items plus the
   * delivery fee — and not the reduced sum the customer paid. That is the
   * Swedish fakturamodellen: the RUT half is invoiced to Skatteverket, so the
   * moms is owed on the whole service. Computing it on the charged amount would
   * understate it on every RUT order and would not match the books.
   */
  momsKr: number;
  momsPercent: number;
  /**
   * False when the stored figures do not add up to the charged total — an order
   * written before the discount/delivery fields existed, or one whose amount was
   * changed by hand. The email then prints the lines and the total only, and
   * leaves the breakdown out: a receipt showing arithmetic that does not
   * reconcile is worse than one showing less.
   */
  breakdown: boolean;
  /** Delivery address, postal code appended when it is not already in it. */
  address: string;
  /** Seller identity for the receipt footer; null when it could not be read. */
  seller: ReceiptSeller | null;
};

/** Öre → whole kr. Every price in the system is whole kronor. */
function kr(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n / 100) : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type StoredLine = {
  name?: unknown;
  qty?: unknown;
  note?: unknown;
  /** List price per unit (kr) as create-cart-payment validated it. */
  validatedPrice?: unknown;
  /** The older shape, still written by create-struken-tvatt-payment. */
  price?: unknown;
};

/**
 * `order` is the order document. `chargedOre` is the amount actually charged,
 * passed separately so the total comes from the PaymentIntent rather than from a
 * field that was written before the charge settled.
 *
 * Returns null when there is nothing to show — an orphaned order has no items at
 * all — and the email then renders exactly as it did before receipts existed.
 */
export function buildOrderReceipt(
  order: Record<string, unknown> | null | undefined,
  chargedOre?: number | null,
  seller?: ReceiptSeller | null,
): OrderReceipt | null {
  if (!order) return null;

  const stored = Array.isArray(order.items) ? (order.items as StoredLine[]) : [];
  const lines: ReceiptLine[] = [];
  let subtotalKr = 0;

  for (const item of stored) {
    const qty = Math.round(Number(item?.qty));
    if (!Number.isFinite(qty) || qty < 1) continue;

    // `validatedPrice` is the list price per unit; `price` is the same thing on
    // the older order shape. 0 is kept on purpose — that is how a test item is
    // priced, and a test order is exactly when this email gets looked at.
    const raw = item?.validatedPrice ?? item?.price;
    const unitKr = Math.round(Number(raw));
    if (!Number.isFinite(unitKr) || unitKr < 0) continue;

    const name = text(item?.name);
    const lineKr = unitKr * qty;
    subtotalKr += lineKr;
    lines.push({ qty, name: name || "Tjänst", note: text(item?.note), lineKr });
  }

  if (lines.length === 0) return null;

  const discountKr = kr(order.discountSavingsOre);
  const rutKr      = kr(order.rutRefundOre);
  // Written in kr, with the öre field as the fallback for either shape.
  const storedFeeKr = Number(order.deliveryFeeKr);
  const deliveryFeeKr = Number.isFinite(storedFeeKr) && storedFeeKr > 0
    ? Math.round(storedFeeKr)
    : kr(order.deliveryFeeOre);

  const charged = Number(chargedOre);
  const totalKr = kr(Number.isFinite(charged) && charged > 0 ? charged : order.amount);

  const storedRutPct = Math.round(Number(order.rutDiscountPercent));
  const rutPercent = Number.isFinite(storedRutPct) && storedRutPct > 0
    ? storedRutPct
    : RUT_DISCOUNT_PERCENT;

  const address = (() => {
    const street = text(order.address);
    const postal = text(order.postalCode);
    if (!street) return "";
    if (!postal || street.includes(postal)) return street;
    return `${street}, ${postal}`;
  })();

  // The invoice amount: what was charged, plus the half Skatteverket pays. For
  // an order with no RUT that is simply the total. `rutKr` is a stored figure
  // rather than a derived one, so this stands up even when the discount and fee
  // rows below do not reconcile.
  const momsBaseKr = totalKr + rutKr;

  return {
    lines,
    subtotalKr,
    discountKr,
    firstTime: order.firstTimeDiscountApplied === true,
    rutKr,
    rutPercent,
    deliveryFeeKr,
    totalKr,
    momsKr: (momsBaseKr * MOMS_PERCENT) / (100 + MOMS_PERCENT),
    momsPercent: MOMS_PERCENT,
    breakdown: subtotalKr - discountKr - rutKr + deliveryFeeKr === totalKr,
    address,
    seller: seller ?? null,
  };
}
