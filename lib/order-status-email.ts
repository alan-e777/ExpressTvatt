import { Resend } from "resend";

import type { OrderReceipt } from "@/lib/order-receipt";

/**
 * Customer-facing email sent when an order's status changes.
 *
 * Everything is driven by env vars so the only thing the operator has to do is
 * paste their Resend API key (and optionally a verified `RESEND_FROM` sender)
 * into `.env.local`:
 *
 *   RESEND_API_KEY=re_xxx
 *   RESEND_FROM=Express Tvätt <noreply@dindoman.se>
 */

// ── Brand palette (matches the website / Express Tvätt) ──────────────────────
const COLORS = {
  deepTeal: "#063F41",
  textTeal: "#0E5C5B",
  tealAccent: "#6BB3AC",
  mint: "#B7DCD7",
  gold: "#D4AF37",
  cream: "#F5F0E8",
  card: "#FFFFFF",
  ink: "#0F172A",
  muted: "#64748B",
};

// Customer-facing Swedish label + a short reassuring sentence per status.
const STATUS_COPY: Record<string, { label: string; line: string }> = {
  order_received:   { label: "Beställning mottagen",   line: "Vi har tagit emot din beställning och återkommer med mer information." },
  paid:             { label: "Mottagen",                line: "Vi har tagit emot din beställning och förbereder upphämtning." },
  collected:        { label: "Upphämtad",               line: "Vi har hämtat dina plagg – nu tar vi hand om resten." },
  in_progress:      { label: "Behandlas",               line: "Dina plagg behandlas just nu av vårt team." },
  ready_for_pickup: { label: "Redo för leverans",       line: "Allt är klart och din order är på väg tillbaka till dig." },
  delivered:        { label: "Levererad",               line: "Din order har levererats. Vi hoppas att du är nöjd!" },
  completed:        { label: "Slutförd",                line: "Din order är slutförd. Tack för att du valde oss!" },
  cancelled:        { label: "Avbruten",                line: "Din order har avbrutits. Kontakta oss gärna om du har frågor." },
  payment_failed:   { label: "Betalning misslyckades",  line: "Betalningen för din order gick tyvärr inte igenom." },
  refunded:         { label: "Återbetald",              line: "Din order har återbetalats. Beloppet är på väg tillbaka." },
  // Not a status an order can be in, and deliberately not in the admin's
  // dropdown or in notify-status's VALID_STATUSES — see RECEIPT_ONLY_STATUS.
  receipt:          { label: "Kvitto",                  line: "Hör av dig om något inte stämmer, så reder vi ut det." },
};

/**
 * Framing for a receipt sent on its own, after the fact — a customer who asks
 * for their kvitto weeks after the order.
 *
 * It exists because the ordinary template announces a *status*, and the badge
 * is the first thing read: "Beställning mottagen" landing in the inbox of
 * someone whose laundry came back a fortnight ago is simply wrong, and reads
 * like a second order. This makes no claim about where the order is at all.
 *
 * Nothing reaches it by accident: the admin's status dropdown keeps its own
 * list, and /api/admin/orders/notify-status validates against its own
 * VALID_STATUSES. It is only ever passed deliberately.
 */
export const RECEIPT_ONLY_STATUS = "receipt";

export function statusLabel(status: string): string {
  return STATUS_COPY[status]?.label ?? status;
}

/**
 * Customer-facing label + reassuring line for a status. Shared by the email and
 * the SMS sender so both channels say exactly the same thing.
 */
export function statusCopy(status: string): { label: string; line: string } {
  return STATUS_COPY[status] ?? { label: status, line: "Din order har uppdaterats." };
}

/** Order number shown to the customer, e.g. "#VZE3AEA". */
export function orderNumber(paymentIntentId: string): string {
  if (!paymentIntentId) return "—";
  return `#${paymentIntentId.slice(-7).toUpperCase()}`;
}

function esc(s: string): string {
  return String(s).replace(/[&<>"]/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string)
  );
}

/** Whole kronor, written the way the rest of the site writes them. */
function money(kr: number): string {
  return `${kr} kr`;
}

/**
 * The moms figure, to the öre and with a Swedish decimal comma. It is the one
 * amount here that is not a whole krona: rounding 76,80 to 77 gives a receipt
 * that fails the first person who checks it against the total.
 */
function momsMoney(kr: number): string {
  return `${kr.toFixed(2).replace(".", ",")} kr`;
}

/** One label/amount row of the totals block. */
function totalsRow(
  label: string,
  value: string,
  opts: { color?: string; strong?: boolean; big?: boolean } = {},
): string {
  const color = opts.color ?? COLORS.ink;
  const size = opts.big ? "17px" : "14px";
  const weight = opts.strong ? "700" : "400";
  return `
                  <tr>
                    <td style="padding:5px 10px 5px 0;font-size:${size};line-height:1.5;color:${color};font-weight:${weight};">${label}</td>
                    <td align="right" style="padding:5px 0;font-size:${size};line-height:1.5;color:${color};font-weight:${weight};white-space:nowrap;">${value}</td>
                  </tr>`;
}

/** A hairline across both columns. */
const RECEIPT_DIVIDER = `
                  <tr>
                    <td colspan="2" style="padding:0;"><div style="border-top:1px solid #ECE6DA;height:1px;line-height:1px;font-size:0;margin:10px 0;">&nbsp;</div></td>
                  </tr>`;

/**
 * The itemised receipt, shown on the order-confirmation email only.
 *
 * Returns "" when there is nothing to show, so the markup below is unchanged for
 * every later status email — those carry no receipt and must keep looking
 * exactly as they did.
 *
 * The rows mirror the checkout summary (app/kassa/page.tsx → `Summary`): lines at
 * list price, then Delsumma / Rabatt / RUT-avdrag / Leverans / Totalt, with the
 * same rows hidden in the same cases. `breakdown: false` means the stored figures
 * do not reconcile with what was charged, and only the lines and the total are
 * printed — see lib/order-receipt.ts.
 */
/**
 * Seller identity, under the existing footer text. Printed only with a receipt,
 * so every status email's footer is untouched. Moms plus who sold it is what
 * makes this a kvitto rather than an order summary.
 */
function renderSeller(receipt: OrderReceipt | null | undefined): string {
  const seller = receipt?.seller;
  if (!seller?.name) return "";
  const orgLine = seller.orgNumber ? ` · Org.nr ${esc(seller.orgNumber)}` : "";
  const address = seller.address ? `<br/>${esc(seller.address)}` : "";
  return `
                  <p style="margin:12px 0 0 0;font-size:12px;line-height:1.6;color:${COLORS.muted};">
                    ${esc(seller.name)}${orgLine}${address}
                  </p>`;
}

function renderReceipt(receipt: OrderReceipt | null | undefined): string {
  if (!receipt) return "";

  const lineRows = receipt.lines
    .map(
      line => `
                  <tr>
                    <td style="padding:7px 10px 7px 0;font-size:14px;line-height:1.5;color:${COLORS.ink};">
                      ${line.qty}× ${esc(line.name)}${
                        line.note
                          ? `<br/><span style="font-size:12px;line-height:1.5;color:${COLORS.textTeal};">${esc(line.note)}</span>`
                          : ""
                      }
                    </td>
                    <td align="right" valign="top" style="padding:7px 0;font-size:14px;line-height:1.5;color:${COLORS.ink};white-space:nowrap;">${money(line.lineKr)}</td>
                  </tr>`,
    )
    .join("");

  const totals: string[] = [];
  if (receipt.breakdown) {
    // Delsumma only earns its place next to a discount, which is how the
    // checkout shows it too — without one it just repeats the total.
    if (receipt.discountKr > 0) {
      totals.push(totalsRow("Delsumma", money(receipt.subtotalKr)));
      totals.push(
        totalsRow(
          receipt.firstTime
            ? `Rabatt <span style="font-size:11px;font-weight:600;">(förstagångsrabatt)</span>`
            : "Rabatt",
          `−${money(receipt.discountKr)}`,
          { color: COLORS.textTeal, strong: true },
        ),
      );
    }
    if (receipt.rutKr > 0) {
      totals.push(
        totalsRow(`RUT-avdrag −${receipt.rutPercent}%`, `−${money(receipt.rutKr)}`, {
          color: COLORS.textTeal,
          strong: true,
        }),
      );
    }
    totals.push(
      totalsRow("Leverans", receipt.deliveryFeeKr > 0 ? money(receipt.deliveryFeeKr) : "Gratis"),
    );
  }
  totals.push(totalsRow("Totalt", money(receipt.totalKr), { color: COLORS.deepTeal, strong: true, big: true }));
  // Backed out of the total, never added to it — catalogue prices already
  // include moms. On a RUT order the base is the full price before the
  // deduction, so this is larger than 20% of what the customer paid.
  totals.push(
    totalsRow(`varav moms (${receipt.momsPercent}%)`, momsMoney(receipt.momsKr), { color: COLORS.muted }),
  );

  const address = receipt.address
    ? `
            <tr>
              <td style="padding:4px 36px 0 36px;">
                <p style="margin:0;font-size:11px;font-weight:700;letter-spacing:0.14em;color:${COLORS.muted};text-transform:uppercase;">Leveransadress</p>
                <p style="margin:5px 0 0 0;font-size:14px;line-height:1.6;color:${COLORS.ink};">${esc(receipt.address)}</p>
              </td>
            </tr>`
    : "";

  return `
            <!-- Receipt -->
            <tr>
              <td style="padding:20px 36px 0 36px;">
                <p style="margin:0 0 10px 0;font-size:11px;font-weight:700;letter-spacing:0.14em;color:${COLORS.muted};text-transform:uppercase;">Kvitto</p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${lineRows}${RECEIPT_DIVIDER}${totals.join("")}
                </table>
              </td>
            </tr>${address}`;
}

export function buildStatusEmailHtml(opts: {
  name: string;
  orderNo: string;
  status: string;
  /**
   * Itemised receipt. Passed for the order confirmation only; every later status
   * email leaves it out and renders exactly as it always has.
   */
  receipt?: OrderReceipt | null;
}): string {
  const { name, orderNo, status, receipt } = opts;
  const copy = STATUS_COPY[status] ?? { label: status, line: "Din order har uppdaterats." };
  const receiptOnly = status === RECEIPT_ONLY_STATUS;
  const greetingName = name?.trim() ? esc(name.trim().split(" ")[0]) : "där";

  return `<!DOCTYPE html>
<html lang="sv">
  <body style="margin:0;padding:0;background:${COLORS.cream};">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${receiptOnly ? `Kvitto för din order ${esc(orderNo)}.` : `Din order ${esc(orderNo)} har en ny status: ${esc(copy.label)}.`}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.cream};padding:32px 16px;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;background:${COLORS.card};border-radius:20px;overflow:hidden;box-shadow:0 12px 40px rgba(6,63,65,0.10);">
            <!-- Brand bar -->
            <tr>
              <td align="center" style="padding:26px 32px 8px 32px;">
                <span style="font-size:13px;font-weight:700;letter-spacing:0.22em;color:${COLORS.deepTeal};text-transform:uppercase;">Express&nbsp;Tvätt</span>
                <div style="width:34px;height:3px;background:${COLORS.gold};border-radius:99px;margin:12px auto 0 auto;"></div>
              </td>
            </tr>

            <!-- Greeting -->
            <tr>
              <td style="padding:18px 36px 0 36px;">
                <p style="margin:0;font-size:22px;font-weight:700;color:${COLORS.ink};">Hej ${greetingName}!</p>
                <p style="margin:8px 0 0 0;font-size:15px;line-height:1.6;color:${COLORS.muted};">${receiptOnly ? "Här är kvittot för din beställning." : "Din order har fått en uppdaterad status."}</p>
              </td>
            </tr>

            <!-- Order number + status card -->
            <tr>
              <td style="padding:24px 36px 8px 36px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.cream};border:1px solid ${COLORS.mint};border-radius:16px;">
                  <tr>
                    <td align="center" style="padding:26px 24px;">
                      <p style="margin:0;font-size:11px;font-weight:700;letter-spacing:0.16em;color:${COLORS.muted};text-transform:uppercase;">Ordernummer</p>
                      <p style="margin:8px 0 0 0;font-size:30px;font-weight:800;letter-spacing:0.04em;color:${COLORS.deepTeal};font-family:'SFMono-Regular',Menlo,Consolas,monospace;">${esc(orderNo)}</p>
                      <div style="margin:18px auto 0 auto;display:inline-block;background:${COLORS.deepTeal};color:#ffffff;font-size:14px;font-weight:700;letter-spacing:0.02em;padding:10px 22px;border-radius:99px;">${esc(copy.label)}</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>

            <!-- Body line -->
            <tr>
              <td style="padding:14px 36px 4px 36px;">
                <p style="margin:0;font-size:15px;line-height:1.7;color:${COLORS.textTeal};">${esc(copy.line)}</p>
              </td>
            </tr>${renderReceipt(receipt)}

            <!-- Footer -->
            <tr>
              <td style="padding:26px 36px 30px 36px;">
                <div style="border-top:1px solid #ECE6DA;padding-top:18px;">
                  <p style="margin:0;font-size:13px;line-height:1.6;color:${COLORS.muted};">
                    Tack för att du valde <strong style="color:${COLORS.deepTeal};">Express Tvätt</strong>.<br/>
                    Kemtvätt. Upphämtning. Hemleverans.
                  </p>${renderSeller(receipt)}
                </div>
              </td>
            </tr>
          </table>

          <p style="margin:18px 0 0 0;font-size:11px;color:${COLORS.muted};">Det här är ett automatiskt meddelande – du behöver inte svara.</p>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

export type SendStatusEmailResult =
  | { ok: true; skipped?: never }
  | { ok: true; skipped: string }
  | { ok: false; error: string };

/**
 * Sends the status-change email. Resolves to `{ ok: true, skipped }` when there
 * is nothing to send (no recipient, or Resend not configured) so a missing key
 * never breaks the admin flow — it just no-ops with a logged reason.
 */
export async function sendStatusEmail(opts: {
  to: string | null | undefined;
  name: string;
  orderNo: string;
  status: string;
  /** Itemised receipt — the order confirmation passes one, status changes do not. */
  receipt?: OrderReceipt | null;
}): Promise<SendStatusEmailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  // Trimmed: hosting UIs take the value as typed, and a stray trailing space
  // pasted into the field would otherwise end up inside the From header.
  const from = process.env.RESEND_FROM?.trim() || "Express Tvätt <onboarding@resend.dev>";
  // Customers reply to transactional mail no matter what the footer says. With a
  // no-reply@ sender those replies bounce or vanish, so point them at a real
  // inbox. Optional — unset simply means no Reply-To header.
  const replyTo = process.env.RESEND_REPLY_TO?.trim();

  if (!apiKey) {
    console.warn("[order-status-email] RESEND_API_KEY not set — skipping email.");
    return { ok: true, skipped: "no_api_key" };
  }
  if (!opts.to || !opts.to.includes("@")) {
    return { ok: true, skipped: "no_recipient" };
  }

  const resend = new Resend(apiKey);
  try {
    const { error } = await resend.emails.send({
      from,
      to: opts.to,
      ...(replyTo ? { replyTo } : {}),
      subject: opts.status === RECEIPT_ONLY_STATUS
        ? `Kvitto – order ${opts.orderNo}`
        : `Din order ${opts.orderNo} – ${statusLabel(opts.status)}`,
      html: buildStatusEmailHtml({
        name: opts.name, orderNo: opts.orderNo, status: opts.status, receipt: opts.receipt,
      }),
    });
    if (error) {
      console.error("[order-status-email] Resend error:", error);
      return { ok: false, error: error.message ?? "Resend send failed" };
    }
    return { ok: true };
  } catch (err) {
    console.error("[order-status-email] Unexpected error:", err);
    return { ok: false, error: "Unexpected error sending email" };
  }
}
