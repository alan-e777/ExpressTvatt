import { db } from "@/lib/firebase-admin";
import { withGdprDefaults } from "@/lib/gdpr";
import type { ReceiptSeller } from "@/lib/order-receipt";

/**
 * The one Firestore read behind the receipt — who the seller is.
 *
 * Split out the way lib/serviceArea-server.ts is split from lib/serviceArea.ts,
 * so the receipt builder itself stays pure and testable without firebase-admin.
 *
 * It reads `settings/gdpr` rather than using the constants in lib/gdpr.ts,
 * because the admin's GDPR panel overrides every one of those fields and the
 * stored value is what /integritetspolicy already shows. A receipt naming a
 * different legal entity than the privacy policy would be its own problem.
 *
 * Never throws: a failed read falls back to the defaults, because a confirmation
 * email must not be lost over a footer line.
 */
export async function getSellerDetails(): Promise<ReceiptSeller> {
  const stored = await db
    .collection("settings")
    .doc("gdpr")
    .get()
    .then(snap => (snap.exists ? snap.data() : null))
    .catch(err => {
      console.error("[order-receipt] could not read settings/gdpr", err);
      return null;
    });

  const s = withGdprDefaults(stored ?? undefined);
  return { name: s.companyName, orgNumber: s.orgNumber, address: s.postalAddress };
}
