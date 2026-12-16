"use client";

import { useState, useRef, useMemo, Fragment, useEffect } from "react";
import { collection, query, orderBy, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase-client";
import * as XLSX from "xlsx";
import { IconDeviceMobile, IconDeviceDesktop, IconCircleCheck, IconAlertTriangle } from "@tabler/icons-react";
import { queueStatusEmail } from "@/lib/order-email-bus";
import { telHref } from "@/lib/phone";
import { ACTIVE_ORDER_STATUSES } from "@/lib/order-status";

/** `note` is the customer's instruction for this line ("korta 2 cm"), asked for
 *  by categories with customer input turned on. Two lines can share an id and
 *  differ only by note, so the id alone is not a usable key. */
export type BasketItem = { id: string; name: string; price: number; qty: number; note?: string };

/** Per-channel result of the "order received" notification. */
export type NoticeChannel = { ok: boolean; to: string; error: string; skipped: string };
export type ConfirmationNotice = { at: string | null; from: string; email: NoticeChannel; sms: NoticeChannel };

export type Order = {
  id: string;
  paymentIntentId: string;
  serviceName: string;
  amount: number;
  status: string;
  customerId: string;
  customerName: string;
  customerEmail: string | null;
  /** Stamped on the order at checkout. Blank only on orders that predate the
   *  field — the detail panel shows "—" rather than a dead `tel:` link. */
  customerPhone: string;
  platform: 'mobile' | 'web';
  createdAt: string | null;
  notes: string;
  adminNotes: string;
  address: string;
  postalCode: string;
  dropoffDate: string;
  dropoffTime: string;
  pickupDate: string;
  pickupTime: string;
  deliveryDate: string;
  deliveryTime: string;
  customFields: Record<string, string>;
  items: BasketItem[];
  /** Outcome of the confirmation email/SMS, stamped when the order settled. */
  confirmationNotice: ConfirmationNotice | null;
  tags: string[];
  rutAvdrag: boolean;
  rutVerified: boolean;
  rutPersonnummer: string;
  rutDiscountPercent: number;
  rutRefundOre: number;
};

const STATUS_OPTIONS = [
  { value: "paid",             label: "New" },
  { value: "collected",        label: "Collected" },
  { value: "in_progress",      label: "In progress" },
  { value: "ready_for_pickup", label: "Ready for delivery" },
  { value: "delivered",        label: "Delivered" },
  { value: "completed",        label: "Completed" },
  { value: "cancelled",        label: "Cancelled" },
  { value: "payment_failed",  label: "Payment failed" },
  { value: "refunded",        label: "Refunded" },
];

const STATUS_STYLE: Record<string, { bg: string; color: string }> = {
  paid:             { bg: "#dbeafe", color: "#1d4ed8" },
  in_progress:      { bg: "#fef9c3", color: "#854d0e" },
  ready_for_pickup: { bg: "#ede9fe", color: "#6d28d9" },
  delivered:        { bg: "#bbf7d0", color: "#15803d" },
  completed:        { bg: "#dcfce7", color: "#15803d" },
  collected:        { bg: "#d1fae5", color: "#065f46" },
  cancelled:        { bg: "#fee2e2", color: "#dc2626" },
  payment_failed:   { bg: "#fecaca", color: "#b91c1c" },
  refunded:         { bg: "#e5e7eb", color: "#374151" },
};

// Default: show all non-done statuses. Shared with the Calendar, which filters to
// the same set — see `lib/order-status.ts`.
const DEFAULT_FILTER = new Set<string>(ACTIVE_ORDER_STATUSES);

// Default date range: 1st of current month → today
function toDateInput(d: Date) {
  return d.toISOString().slice(0, 10);
}
const _now           = new Date();
const DEFAULT_DATE_FROM = toDateInput(new Date(_now.getFullYear(), _now.getMonth(), 1));
const DEFAULT_DATE_TO   = toDateInput(_now);

const SWEDISH_MONTHS = ["januari","februari","mars","april","maj","juni","juli","augusti","september","oktober","november","december"];

function statusLabelFor(value: string): string {
  return STATUS_OPTIONS.find(o => o.value === value)?.label ?? value;
}

function orderNoFor(o: Order): string {
  return o.paymentIntentId ? `#${o.paymentIntentId.slice(-7).toUpperCase()}` : "—";
}

/**
 * The two lines of the Customer cell.
 *
 * Every order-creating route writes `customerName` onto the order document
 * (`create-payment`, `create-cart-payment`, `create-struken-tvatt-payment`), so
 * the name is there for guest checkouts too — a guest has a name even though it
 * has no account, which is why "Guest" is a label on the second line and never
 * replaces the first.
 *
 * The identifier stays on the second line rather than being dropped: two
 * customers can share a name, and the email is what the admin actually pastes
 * into a search or an email client. Returning `null` for the second line when
 * there is no name keeps the cell from printing the same string twice.
 */
function customerLines(o: Order): { primary: string; secondary: string | null } {
  const identifier =
    o.customerEmail ??
    (o.customerId === "anonymous" ? "Guest" : `${o.customerId.slice(0, 12)}…`);
  const name = o.customerName.trim();
  return name ? { primary: name, secondary: identifier } : { primary: identifier, secondary: null };
}

function formatItemsSummary(items: BasketItem[], serviceName: string): string {
  if (!items || items.length === 0) return serviceName;
  return items.map(item => `${item.name}${item.note ? ` (${item.note})` : ""} ×${item.qty}`).join(", ");
}

export default function OrdersClient({ initialOrders }: { initialOrders: Order[] }) {
  const [orders, setOrders]           = useState<Order[]>(initialOrders);
  const [searchQuery, setSearchQuery]         = useState("");
  const [activeFilter, setActiveFilter]       = useState<Set<string>>(DEFAULT_FILTER);
  const [statusDropdownOpen, setStatusDropdownOpen] = useState(false);
  const [dateFrom, setDateFrom]               = useState(DEFAULT_DATE_FROM);
  const [dateTo,   setDateTo]                 = useState(DEFAULT_DATE_TO);
  const statusDropdownRef = useRef<HTMLDivElement>(null);

  const [exportMonth, setExportMonth] = useState(_now.getMonth());
  const [exportYear,  setExportYear]  = useState(_now.getFullYear());
  const [exportingCustomers, setExportingCustomers] = useState(false);

  /**
   * The whole customer list as CSV, for the client's own mailing list.
   *
   * Built on the server (it needs every customer *and* every order, which the
   * orders page does not hold) and streamed back as a download. The file
   * contains everyone — the "Vill ha reklam" column is what the client filters
   * on before sending anything.
   */
  async function exportCustomersCSV() {
    setExportingCustomers(true);
    try {
      const res = await fetch("/api/admin/customers/export");
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement("a");
      a.href = url;
      a.download = `expresstvatt-kunder-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      alert("Kunde inte exportera kundlistan. Försök igen.");
    } finally {
      setExportingCustomers(false);
    }
  }

  function exportXLSX() {
    const monthStart = new Date(exportYear, exportMonth, 1, 0, 0, 0, 0).getTime();
    const monthEnd   = new Date(exportYear, exportMonth + 1, 0, 23, 59, 59, 999).getTime();

    const monthOrders = orders.filter(o => {
      if (!o.createdAt) return false;
      const t = new Date(o.createdAt).getTime();
      return t >= monthStart && t <= monthEnd;
    });

    const rows = monthOrders.map(o => ({
      "Datum":         o.createdAt ? o.createdAt.slice(0, 10) : "",
      "Betalnings-ID": o.paymentIntentId ?? "",
      "Tjänst":        o.serviceName ?? "",
      "Artiklar":      formatItemsSummary(o.items, o.serviceName),
      "Adress":        o.address ?? "",
      "Postnummer":    o.postalCode ?? "",
      "Belopp (kr)":   parseFloat(((o.amount ?? 0) / 100).toFixed(2)),
      "Status":        o.status ?? "",
      "RUT":           o.rutAvdrag ? "Ja" : "",
      "Personnummer":  o.rutPersonnummer ?? "",
      "RUT återbet. (kr)": o.rutAvdrag ? parseFloat(((o.rutRefundOre ?? 0) / 100).toFixed(2)) : "",
      "Anteckningar":  o.notes ?? "",
    }));

    const total = rows.reduce((s, r) => s + r["Belopp (kr)"], 0);
    rows.push({
      "Datum":         "",
      "Betalnings-ID": "",
      "Tjänst":        "TOTALT",
      "Artiklar":      "",
      "Adress":        "",
      "Postnummer":    "",
      "Belopp (kr)":   parseFloat(total.toFixed(2)),
      "Status":        "",
      "RUT":           "",
      "Personnummer":  "",
      "RUT återbet. (kr)": "",
      "Anteckningar":  "",
    });

    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Orders");

    const mm = String(exportMonth + 1).padStart(2, "0");
    XLSX.writeFile(wb, `tvattio-orders-${exportYear}-${mm}.xlsx`);
  }

  // Close dropdown on outside click
  useEffect(() => {
    if (!statusDropdownOpen) return;
    function handleClick(e: MouseEvent) {
      if (statusDropdownRef.current && !statusDropdownRef.current.contains(e.target as Node)) {
        setStatusDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [statusDropdownOpen]);
  /**
   * uid → the contact details the *server* resolved from `customers/{uid}`.
   *
   * The snapshot listener below rebuilds every row straight from the order
   * document, which silently discards them: a phone or email that exists only
   * on the customer's profile would render for one frame and then disappear.
   * Seeded from the server-rendered rows and used to fill blanks, never to
   * override something the order itself carries.
   *
   * Orders created after this page loaded are absent from it and do not need to
   * be there — the payment routes stamp the contact details onto the order.
   */
  const serverContacts = useMemo(() => {
    const map: Record<string, { email: string | null; phone: string }> = {};
    for (const o of initialOrders) {
      if (o.customerId && o.customerId !== "anonymous") {
        map[o.customerId] = { email: o.customerEmail, phone: o.customerPhone };
      }
    }
    return map;
  }, [initialOrders]);

  // Real-time listener — keeps orders in sync with Firestore (handles deletes, edits)
  useEffect(() => {
    const q = query(collection(db, "orders"), orderBy("createdAt", "desc"));
    const unsub = onSnapshot(q, snap => {
      setOrders(snap.docs.map(d => {
        const data = d.data();
        const uid  = data.customerId ?? "—";
        return {
          id:              data.id ?? d.id,
          paymentIntentId: data.paymentIntentId ?? "",
          serviceName:     data.serviceName ?? "—",
          amount:          data.amount ?? 0,
          status:          data.status ?? "paid",
          customerId:      uid,
          customerName:    data.customerName ?? "",
          customerEmail:   data.customerEmail ?? serverContacts[uid]?.email ?? null,
          customerPhone:   data.customerPhone || serverContacts[uid]?.phone || "",
          platform:        (data.platform === 'mobile' ? 'mobile' : 'web') as 'mobile' | 'web',
          createdAt:       data.createdAt?.toDate?.()?.toISOString() ?? null,
          notes:           data.notes ?? "",
          adminNotes:      data.adminNotes ?? "",
          address:         data.address ?? "",
          postalCode:      data.postalCode ?? "",
          dropoffDate:     data.dropoffDate ?? "",
          dropoffTime:     data.dropoffTime ?? "",
          pickupDate:      data.pickupDate ?? data.dropoffDate ?? "",
          pickupTime:      data.pickupTime ?? data.dropoffTime ?? "",
          deliveryDate:    data.deliveryDate ?? "",
          deliveryTime:    data.deliveryTime ?? "",
          customFields:    data.customFields ?? {},
          items:           data.items ?? [],
          confirmationNotice: data.confirmationNotice
            ? { ...data.confirmationNotice, at: data.confirmationNotice.at?.toDate?.()?.toISOString() ?? null } as ConfirmationNotice
            : null,
          tags:            data.tags ?? (data.rutAvdrag ? ["RUT"] : []),
          rutAvdrag:       !!data.rutAvdrag,
          rutVerified:     !!data.rutVerified,
          rutPersonnummer: data.rutPersonnummer ?? "",
          rutDiscountPercent: data.rutDiscountPercent ?? 0,
          rutRefundOre:    data.rutRefundOre ?? 0,
        } as Order;
      }));
    });
    return unsub;
  }, [serverContacts]);

  const [deletingCompleted, setDeletingCompleted] = useState(false);
  const [deleteModalOpen,   setDeleteModalOpen]   = useState(false);

  async function deleteCompleted() {
    const completedOrders = orders.filter(o => o.status === "completed");
    if (completedOrders.length === 0) return;
    setDeletingCompleted(true);
    try {
      await Promise.all(
        completedOrders.map(o =>
          fetch(`/api/admin/orders/${o.id}`, { method: "DELETE" })
        )
      );
      // onSnapshot will remove them automatically
      setDeleteModalOpen(false);
    } catch {
      alert("Some deletes failed. Refresh and try again.");
    } finally {
      setDeletingCompleted(false);
    }
  }

  const [updating, setUpdating]       = useState<string | null>(null);
  const [expandedNotes, setExpandedNotes] = useState<string | null>(null);
  const [savingNotes, setSavingNotes] = useState<string | null>(null);
  const [selected, setSelected]       = useState<Set<string>>(new Set());
  const [bulkStatus, setBulkStatus]   = useState("in_progress");
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const noteRefs = useRef<Record<string, string>>({});

  function toggleFilter(value: string) {
    setActiveFilter(prev => {
      const next = new Set(prev);
      next.has(value) ? next.delete(value) : next.add(value);
      return next;
    });
    setSelected(new Set());
  }

  const fromMs = dateFrom ? new Date(dateFrom).setHours(0, 0, 0, 0) : null;
  const toMs   = dateTo   ? new Date(dateTo).setHours(23, 59, 59, 999) : null;

  const visible = orders.filter(o => {
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toUpperCase();
      return o.paymentIntentId.toUpperCase().includes(q);
    }
    if (activeFilter.size > 0 && !activeFilter.has(o.status)) return false;
    if (o.createdAt) {
      const t = new Date(o.createdAt).getTime();
      if (fromMs !== null && t < fromMs) return false;
      if (toMs   !== null && t > toMs)   return false;
    }
    return true;
  });
  const allSelected = visible.length > 0 && visible.every(o => selected.has(o.id));

  function toggleSelect(id: string) {
    setSelected(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  function toggleSelectAll() {
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(visible.map(o => o.id)));
    }
  }

  async function updateStatus(id: string, status: string) {
    const order = orders.find(o => o.id === id);
    const changed = order && order.status !== status;
    setUpdating(id);
    try {
      const res = await fetch(`/api/admin/orders/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error();
      setOrders(prev => prev.map(o => o.id === id ? { ...o, status } : o));
      // Queue the customer email (10s countdown banner sends it).
      if (changed && order) {
        queueStatusEmail({
          orderId: id,
          orderNo: orderNoFor(order),
          customerName: order.customerName,
          status,
          statusLabel: statusLabelFor(status),
          previousStatus: order.status,
        });
      }
    } catch {
      alert("Failed to update status.");
    } finally {
      setUpdating(null);
    }
  }

  async function applyBulkStatus() {
    if (selected.size === 0) return;
    // Capture which orders actually change status (for the email queue).
    const changedOrders = orders.filter(o => selected.has(o.id) && o.status !== bulkStatus);
    setBulkUpdating(true);
    try {
      await Promise.all(
        [...selected].map(id =>
          fetch(`/api/admin/orders/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: bulkStatus }),
          })
        )
      );
      setOrders(prev => prev.map(o => selected.has(o.id) ? { ...o, status: bulkStatus } : o));
      // One id across the whole selection, so undoing the banner rewinds every
      // order this action touched instead of just the last one queued.
      const batchId =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random()}`;
      changedOrders.forEach(o =>
        queueStatusEmail({
          batchId,
          orderId: o.id,
          orderNo: orderNoFor(o),
          customerName: o.customerName,
          status: bulkStatus,
          statusLabel: statusLabelFor(bulkStatus),
          previousStatus: o.status,
        })
      );
      setSelected(new Set());
    } catch {
      alert("Some updates failed. Refresh and try again.");
    } finally {
      setBulkUpdating(false);
    }
  }

  async function updateRutVerified(id: string, rutVerified: boolean) {
    try {
      const res = await fetch(`/api/admin/orders/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rutVerified }),
      });
      if (!res.ok) throw new Error();
      setOrders(prev => prev.map(o => o.id === id ? { ...o, rutVerified } : o));
    } catch {
      alert("Kunde inte uppdatera RUT-verifiering.");
    }
  }

  async function saveAdminNotes(id: string) {
    const adminNotes = noteRefs.current[id] ?? orders.find(o => o.id === id)?.adminNotes ?? "";
    setSavingNotes(id);
    try {
      const res = await fetch(`/api/admin/orders/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adminNotes }),
      });
      if (!res.ok) throw new Error();
      setOrders(prev => prev.map(o => o.id === id ? { ...o, adminNotes } : o));
    } catch {
      alert("Failed to save notes.");
    } finally {
      setSavingNotes(null);
    }
  }

  return (
    <div className="admin-fill">
      {/* Header */}
      <div style={{ marginBottom: "1.25rem" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "0.75rem" }}>
          <div>
            <h1 style={{ fontSize: "1.5rem", fontWeight: 700, marginBottom: "0.15rem" }}>Orders</h1>
            <p style={{ color: "#999", fontSize: "0.875rem" }}>
              {visible.length} of {orders.length} shown
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "0.65rem" }}>
            {/* XLSX export */}
            <div style={{ display: "flex", alignItems: "center", gap: "0.35rem" }}>
              <select
                value={exportMonth}
                onChange={e => setExportMonth(Number(e.target.value))}
                style={{ padding: "0.35rem 0.5rem", border: "1px solid #e5e5e5", borderRadius: "6px", fontSize: "0.78rem", color: "#333", background: "#fff", cursor: "pointer" }}
              >
                {SWEDISH_MONTHS.map((m, i) => (
                  <option key={i} value={i}>{m.charAt(0).toUpperCase() + m.slice(1)}</option>
                ))}
              </select>
              <select
                value={exportYear}
                onChange={e => setExportYear(Number(e.target.value))}
                style={{ padding: "0.35rem 0.5rem", border: "1px solid #e5e5e5", borderRadius: "6px", fontSize: "0.78rem", color: "#333", background: "#fff", cursor: "pointer" }}
              >
                {[_now.getFullYear() - 1, _now.getFullYear()].map(y => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
              <button
                onClick={exportXLSX}
                style={{
                  display: "flex", alignItems: "center", gap: "0.4rem",
                  padding: "0.45rem 0.9rem",
                  background: "#fff", border: "1px solid #d1fae5",
                  borderRadius: "7px", cursor: "pointer",
                  fontSize: "0.8rem", fontWeight: 600, color: "#065f46",
                  whiteSpace: "nowrap",
                }}
              >
                ↓ Exportera {SWEDISH_MONTHS[exportMonth]} {exportYear}
              </button>
            </div>

            {/* Whole customer list, for the client's own ad mailings */}
            <button
              onClick={exportCustomersCSV}
              disabled={exportingCustomers}
              title="Alla kunder som CSV, med en kolumn för om de vill ha reklam"
              style={{
                display: "flex", alignItems: "center", gap: "0.4rem",
                padding: "0.45rem 0.9rem",
                background: "#fff", border: "1px solid #bfdbfe",
                borderRadius: "7px",
                cursor: exportingCustomers ? "default" : "pointer",
                fontSize: "0.8rem", fontWeight: 600, color: "#1d4ed8",
                whiteSpace: "nowrap",
                opacity: exportingCustomers ? 0.6 : 1,
              }}
            >
              {exportingCustomers ? "Exporterar…" : "↓ Alla kunder (CSV)"}
            </button>

            {orders.some(o => o.status === "completed") && (
              <button
                onClick={() => setDeleteModalOpen(true)}
                style={{
                  display: "flex", alignItems: "center", gap: "0.4rem",
                  padding: "0.45rem 0.9rem",
                  background: "#fff", border: "1px solid #fca5a5",
                  borderRadius: "7px", cursor: "pointer",
                  fontSize: "0.8rem", fontWeight: 600, color: "#dc2626",
                }}
              >
                🗑 Delete Completed ({orders.filter(o => o.status === "completed").length})
              </button>
            )}
          </div>
        </div>

        {/* Delete Completed modal */}
        {deleteModalOpen && (
          <div style={{
            position: "fixed", inset: 0, zIndex: 200,
            background: "rgba(0,0,0,0.45)",
            display: "flex", alignItems: "center", justifyContent: "center",
            padding: "1rem",
          }}>
            <div style={{
              background: "#fff", borderRadius: "12px",
              padding: "1.5rem", width: "100%", maxWidth: "480px",
              boxShadow: "0 8px 40px rgba(0,0,0,0.18)",
            }}>
              <h2 style={{ fontSize: "1.1rem", fontWeight: 700, marginBottom: "0.25rem" }}>
                Delete completed orders
              </h2>
              <p style={{ fontSize: "0.85rem", color: "#666", marginBottom: "1rem" }}>
                The following orders will be permanently deleted. This cannot be undone.
              </p>

              {/* List of completed orders */}
              <div style={{
                border: "1px solid #fca5a5", borderRadius: "8px",
                overflow: "hidden", marginBottom: "1.25rem",
                maxHeight: "260px", overflowY: "auto",
              }}>
                {orders.filter(o => o.status === "completed").map((o, i, arr) => (
                  <div key={o.id} style={{
                    display: "flex", alignItems: "center", justifyContent: "space-between",
                    padding: "0.65rem 0.9rem",
                    borderBottom: i < arr.length - 1 ? "1px solid #fef2f2" : "none",
                    background: i % 2 === 0 ? "#fff" : "#fff9f9",
                    fontSize: "0.825rem",
                  }}>
                    <div>
                      <span style={{ fontWeight: 600, color: "#1a1a1a" }}>{o.serviceName}</span>
                      <span style={{ color: "#aaa", marginLeft: "0.5rem", fontSize: "0.75rem" }}>
                        #{o.paymentIntentId.slice(-7).toUpperCase()}
                      </span>
                    </div>
                    <span style={{ color: "#888", fontSize: "0.75rem" }}>
                      {o.createdAt ? new Date(o.createdAt).toLocaleDateString("sv-SE") : "—"}
                    </span>
                  </div>
                ))}
              </div>

              <div style={{ display: "flex", gap: "0.65rem", justifyContent: "flex-end" }}>
                <button
                  onClick={() => setDeleteModalOpen(false)}
                  disabled={deletingCompleted}
                  style={{
                    padding: "0.5rem 1.1rem", background: "#f3f4f6",
                    border: "none", borderRadius: "7px",
                    fontSize: "0.875rem", fontWeight: 500, cursor: "pointer", color: "#333",
                  }}
                >
                  Cancel
                </button>
                <button
                  onClick={deleteCompleted}
                  disabled={deletingCompleted}
                  style={{
                    padding: "0.5rem 1.25rem", background: "#dc2626",
                    border: "none", borderRadius: "7px",
                    fontSize: "0.875rem", fontWeight: 600, cursor: "pointer", color: "#fff",
                    opacity: deletingCompleted ? 0.6 : 1,
                  }}
                >
                  {deletingCompleted ? "Deleting…" : `Delete ${orders.filter(o => o.status === "completed").length} orders`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Order number search */}
        <div style={{ marginBottom: "0.65rem" }}>
          <input
            type="text"
            placeholder="Search order number (e.g. VZE3AEA)…"
            value={searchQuery}
            onChange={e => { setSearchQuery(e.target.value); setSelected(new Set()); }}
            style={{
              padding: "0.35rem 0.75rem",
              border: "1px solid #e5e5e5",
              borderRadius: "6px",
              fontSize: "0.8rem",
              color: "#333",
              background: "#fff",
              width: "280px",
              outline: "none",
            }}
          />
          {searchQuery && (
            <button
              onClick={() => { setSearchQuery(""); setSelected(new Set()); }}
              style={{ marginLeft: "0.4rem", background: "none", border: "none", color: "#aaa", cursor: "pointer", fontSize: "0.75rem" }}
            >
              Clear
            </button>
          )}
        </div>

        {/* Date range */}
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.65rem" }}>
          <span style={{ fontSize: "0.75rem", color: "#aaa", fontWeight: 500 }}>Datum:</span>
          <input
            type="date"
            value={dateFrom}
            onChange={e => { setDateFrom(e.target.value); setSelected(new Set()); }}
            style={dateInputStyle}
          />
          <span style={{ fontSize: "0.75rem", color: "#ccc" }}>–</span>
          <input
            type="date"
            value={dateTo}
            min={dateFrom || undefined}
            onChange={e => { setDateTo(e.target.value); setSelected(new Set()); }}
            style={dateInputStyle}
          />
          {(dateFrom !== DEFAULT_DATE_FROM || dateTo !== DEFAULT_DATE_TO) && (
            <button
              onClick={() => { setDateFrom(DEFAULT_DATE_FROM); setDateTo(DEFAULT_DATE_TO); setSelected(new Set()); }}
              style={{ background: "none", border: "none", color: "#aaa", cursor: "pointer", fontSize: "0.75rem", padding: "0 0.2rem" }}
            >
              Återställ
            </button>
          )}
        </div>

        {/* Status filter dropdown */}
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <span style={{ fontSize: "0.75rem", color: "#aaa", fontWeight: 500 }}>Status:</span>

          <div ref={statusDropdownRef} style={{ position: "relative" }}>
            {/* Trigger button */}
            <button
              onClick={() => setStatusDropdownOpen(v => !v)}
              style={{
                display: "flex", alignItems: "center", gap: "0.4rem",
                padding: "0.3rem 0.75rem",
                border: "1px solid #e5e5e5", borderRadius: "6px",
                background: "#fff", cursor: "pointer",
                fontSize: "0.8rem", color: "#333", fontWeight: 500,
              }}
            >
              {activeFilter.size === 0 || activeFilter.size === STATUS_OPTIONS.length
                ? "All statuses"
                : activeFilter.size === 1
                  ? STATUS_OPTIONS.find(o => activeFilter.has(o.value))?.label
                  : `${activeFilter.size} selected`}
              <span style={{ fontSize: "0.6rem", color: "#aaa", marginLeft: "0.1rem" }}>▼</span>
            </button>

            {/* Dropdown panel */}
            {statusDropdownOpen && (
              <div style={{
                position: "absolute", top: "calc(100% + 4px)", left: 0, zIndex: 50,
                background: "#fff", border: "1px solid #e5e5e5", borderRadius: "8px",
                boxShadow: "0 4px 16px rgba(0,0,0,0.08)",
                minWidth: "190px", padding: "0.4rem 0",
              }}>
                {STATUS_OPTIONS.map(opt => {
                  const on = activeFilter.has(opt.value);
                  const s  = STATUS_STYLE[opt.value] ?? { bg: "#f3f4f6", color: "#374151" };
                  const count = orders.filter(o => o.status === opt.value).length;
                  return (
                    <Fragment key={opt.value}>
                      {/* Divider before secondary statuses */}
                      {opt.value === "completed" && (
                        <div style={{ borderTop: "1px solid #f0f0f0", margin: "0.3rem 0" }} />
                      )}
                    <button
                      onClick={() => toggleFilter(opt.value)}
                      style={{
                        display: "flex", alignItems: "center", gap: "0.6rem",
                        width: "100%", padding: "0.5rem 0.9rem",
                        background: "none", border: "none", cursor: "pointer",
                        textAlign: "left",
                      }}
                    >
                      {/* Checkbox */}
                      <span style={{
                        width: 14, height: 14, borderRadius: 3, flexShrink: 0,
                        border: on ? "none" : "1.5px solid #ddd",
                        background: on ? "#1a1a1a" : "transparent",
                        display: "flex", alignItems: "center", justifyContent: "center",
                      }}>
                        {on && <span style={{ color: "#fff", fontSize: 9, lineHeight: 1 }}>✓</span>}
                      </span>

                      {/* Label */}
                      <span style={{ flex: 1, fontSize: "0.825rem", color: "#333" }}>{opt.label}</span>

                      {/* Status pill + count */}
                      <span style={{
                        background: s.bg, color: s.color,
                        borderRadius: "99px", padding: "0.1rem 0.5rem",
                        fontSize: "0.7rem", fontWeight: 600, whiteSpace: "nowrap",
                      }}>
                        {count}
                      </span>
                    </button>
                    </Fragment>
                  );
                })}

                {/* Divider + quick actions */}
                <div style={{ borderTop: "1px solid #f0f0f0", margin: "0.3rem 0" }} />
                <div style={{ display: "flex", gap: 0 }}>
                  <button
                    onClick={() => { setActiveFilter(new Set(STATUS_OPTIONS.map(o => o.value))); setSelected(new Set()); }}
                    style={{ flex: 1, padding: "0.4rem 0.9rem", background: "none", border: "none", cursor: "pointer", fontSize: "0.75rem", color: "#888", textAlign: "left" }}
                  >
                    Select all
                  </button>
                  <button
                    onClick={() => { setActiveFilter(new Set()); setSelected(new Set()); }}
                    style={{ flex: 1, padding: "0.4rem 0.9rem", background: "none", border: "none", cursor: "pointer", fontSize: "0.75rem", color: "#888", textAlign: "left" }}
                  >
                    Clear all
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bulk action bar */}
      {selected.size > 0 && (
        <div style={{
          display: "flex", alignItems: "center", gap: "0.75rem",
          background: "#1a1a1a", borderRadius: "8px", padding: "0.6rem 1rem",
          marginBottom: "0.75rem",
        }}>
          <span style={{ color: "#fff", fontSize: "0.875rem", fontWeight: 600, marginRight: "0.25rem" }}>
            {selected.size} selected
          </span>
          <select
            value={bulkStatus}
            onChange={e => setBulkStatus(e.target.value)}
            style={{ padding: "0.3rem 0.6rem", borderRadius: "6px", border: "none", fontSize: "0.8rem", cursor: "pointer" }}
          >
            {STATUS_OPTIONS.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <button
            onClick={applyBulkStatus}
            disabled={bulkUpdating}
            style={{ padding: "0.3rem 0.9rem", background: "#fff", color: "#1a1a1a", border: "none", borderRadius: "6px", fontSize: "0.8rem", fontWeight: 600, cursor: "pointer", opacity: bulkUpdating ? 0.6 : 1 }}
          >
            {bulkUpdating ? "Applying…" : "Apply"}
          </button>
          <button
            onClick={() => setSelected(new Set())}
            style={{ marginLeft: "auto", background: "transparent", border: "none", color: "#888", cursor: "pointer", fontSize: "0.8rem" }}
          >
            Deselect all
          </button>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="admin-fill-body" style={{ display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center", padding: "4rem", color: "#aaa", background: "#fff", borderRadius: "10px", border: "1px solid #eee" }}>
          {orders.length === 0 ? "No orders yet." : "No active orders."}
        </div>
      ) : (
        <div className="admin-fill-body" style={{ background: "#fff", border: "1px solid #eee", borderRadius: "10px", overflow: "auto", WebkitOverflowScrolling: "touch" }}>
          <table style={{ width: "100%", minWidth: "900px", borderCollapse: "collapse", fontSize: "0.875rem" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid #eee", background: "#fafafa" }}>
                <th style={{ padding: "0.75rem 0 0.75rem 1.25rem", width: "2.5rem" }}>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleSelectAll}
                    style={{ cursor: "pointer", accentColor: "#1a1a1a" }}
                  />
                </th>
                <Th>Order #</Th>
                {/* Customer sits second on purpose. The table is 900px wide and
                    scrolls sideways on a phone, so a column placed after Amount
                    is simply not on screen — the name has to be among the first
                    things visible to be of any use there. */}
                <Th>Customer</Th>
                <Th>Date</Th>
                <Th>Service</Th>
                <Th>Amount</Th>
                <Th>Status</Th>
                <Th>Notes</Th>
              </tr>
            </thead>
            <tbody>
              {visible.map((order, i) => {
                const isLast         = i === visible.length - 1;
                const isExpanded     = expandedNotes === order.id;
                const hasAdminNotes  = !!order.adminNotes.trim();
                const isSelected     = selected.has(order.id);
                const customer       = customerLines(order);
                const phoneHref      = telHref(order.customerPhone);

                return (
                  <Fragment key={order.id}>
                    <tr
                      onClick={() => setExpandedNotes(isExpanded ? null : order.id)}
                      style={{
                        borderBottom: isExpanded || !isLast ? "1px solid #f0f0f0" : "none",
                        backgroundColor: isSelected ? "#f8f8f8" :
                          order.rutAvdrag ? (order.rutVerified ? "#f0fdf4" : "#fff8ec") : "transparent",
                        boxShadow: order.rutAvdrag
                          ? (order.rutVerified ? "inset 3px 0 0 #16a34a" : "inset 3px 0 0 #d4a017")
                          : undefined,
                        cursor: "pointer",
                      }}
                    >
                      <td style={{ padding: "0.9rem 0 0.9rem 1.25rem" }} onClick={e => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelect(order.id)}
                          style={{ cursor: "pointer", accentColor: "#1a1a1a" }}
                        />
                      </td>
                      <Td style={{ fontFamily: "monospace", fontSize: "0.8rem", color: "#555", whiteSpace: "nowrap" }}>
                        {order.paymentIntentId ? `#${order.paymentIntentId.slice(-7).toUpperCase()}` : "—"}
                      </Td>
                      <Td style={{ fontSize: "0.8rem", maxWidth: "15rem" }}>
                        <span style={{ display: "flex", alignItems: "flex-start", gap: "0.35rem" }}>
                          <span style={{ flexShrink: 0, marginTop: "0.1rem", display: "flex" }}>
                            {order.platform === "mobile"
                              ? <IconDeviceMobile size={14} color="#888" />
                              : <IconDeviceDesktop size={14} color="#888" />
                            }
                          </span>
                          {/* min-width: 0 — without it the ellipsis never kicks in
                              inside a flex child and a long email widens the table. */}
                          <span className="admin-customer-lines" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                            <span style={{ color: "#1a1a1a", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {customer.primary}
                            </span>
                            {customer.secondary && (
                              <span style={{ color: "#aaa", fontSize: "0.72rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {customer.secondary}
                              </span>
                            )}
                            {/* A third line rather than a column: the office
                                rings the customer from this screen, and the
                                table already scrolls sideways on a phone.
                                Nothing is rendered when there is no number —
                                the expanded panel is where a missing one reads
                                as "—". `stopPropagation` because clicking the
                                row itself toggles that panel. */}
                            {phoneHref && (
                              <a
                                href={phoneHref}
                                onClick={e => e.stopPropagation()}
                                style={{ color: "#1d4ed8", fontSize: "0.72rem", textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                              >
                                {order.customerPhone}
                              </a>
                            )}
                          </span>
                        </span>
                      </Td>
                      <Td>{order.createdAt ? formatDate(order.createdAt) : "—"}</Td>
                      <Td>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                          {order.serviceName}
                          {order.tags.map(tag => <TagPill key={tag} tag={tag} />)}
                          {order.rutAvdrag && (order.rutVerified
                            ? <IconCircleCheck size={15} color="#16a34a" title="RUT-berättigad verifierad" />
                            : <IconAlertTriangle size={15} color="#d4a017" title="RUT ej verifierad" />
                          )}
                        </span>
                      </Td>
                      <Td style={{ fontWeight: 600 }}>{formatAmount(order.amount)}</Td>
                      <Td onClick={e => e.stopPropagation()}>
                        <StatusSelect
                          value={order.status}
                          disabled={updating === order.id}
                          onChange={v => updateStatus(order.id, v)}
                        />
                      </Td>
                      <Td onClick={e => e.stopPropagation()}>
                        <button
                          onClick={() => setExpandedNotes(isExpanded ? null : order.id)}
                          style={{
                            padding: "0.25rem 0.6rem",
                            borderRadius: "6px",
                            border: "1px solid #e5e5e5",
                            background: isExpanded ? "#f5f5f5" : "transparent",
                            cursor: "pointer",
                            fontSize: "0.75rem",
                            color: hasAdminNotes ? "#1a1a1a" : "#aaa",
                            fontWeight: hasAdminNotes ? 600 : 400,
                            display: "flex",
                            alignItems: "center",
                            gap: "0.3rem",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {hasAdminNotes && <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#f59e0b", display: "inline-block", flexShrink: 0 }} />}
                          {hasAdminNotes ? "View note" : "Add note"}
                        </button>
                      </Td>
                    </tr>

                    {isExpanded && (
                      <tr style={{ borderBottom: isLast ? "none" : "1px solid #f0f0f0" }}>
                        <td colSpan={8} style={{ padding: "0.25rem 1.25rem 1.25rem 1.25rem", background: "#fafafa" }}>
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "1rem", marginBottom: "1rem" }}>
                            {/* Booking details */}
                            <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                              <p style={detailHeading}>Booking details</p>
                              {order.paymentIntentId && (
                                <DetailRow label="Order #" value={`#${order.paymentIntentId.slice(-7).toUpperCase()}`} />
                              )}
                              {order.address && (
                                <DetailRow label="Address" value={`${order.address}${order.postalCode ? ", " + order.postalCode : ""}`} />
                              )}
                              {/* Next to the address, because the two are read
                                  together when someone rings to confirm a
                                  pickup. Always rendered, so a missing number
                                  is visible as "—" rather than absent. */}
                              <DetailRow
                                label="Telefon"
                                value={order.customerPhone || "—"}
                                href={telHref(order.customerPhone)}
                              />
                              {order.pickupDate && (
                                <DetailRow
                                  label="Upphämtning"
                                  value={`${order.pickupDate}${order.pickupTime ? "  ·  " + formatTimeSpan(order.pickupTime) : ""}`}
                                />
                              )}
                              {order.deliveryDate && (
                                <DetailRow
                                  label="Avlämning"
                                  value={`${order.deliveryDate}${order.deliveryTime ? "  ·  " + formatTimeSpan(order.deliveryTime) : ""}`}
                                />
                              )}
                              {order.rutAvdrag && (
                                <div style={{
                                  marginTop: "0.25rem", padding: "0.6rem 0.75rem",
                                  background: order.rutVerified ? "#f0fdf4" : "#fff8ec",
                                  border: `1px solid ${order.rutVerified ? "#bbf7d0" : "#f0d9a8"}`,
                                  borderRadius: "8px", display: "flex", flexDirection: "column", gap: "0.5rem",
                                }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                                    <TagPill tag="RUT" />
                                    <span style={{ fontSize: "0.75rem", fontWeight: 700, color: order.rutVerified ? "#15803d" : "#8a6d1b", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                                      RUT-Avdrag
                                    </span>
                                  </div>
                                  <DetailRow label="Personnummer" value={order.rutPersonnummer || "—"} />
                                  <DetailRow label="Avdrag" value={`${order.rutDiscountPercent || 0}% · ${formatAmount(order.rutRefundOre)}`} />
                                  <label
                                    onClick={e => e.stopPropagation()}
                                    style={{ display: "flex", alignItems: "center", gap: "0.5rem", cursor: "pointer", marginTop: "0.1rem" }}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={order.rutVerified}
                                      onChange={e => updateRutVerified(order.id, e.target.checked)}
                                      style={{ cursor: "pointer", accentColor: "#16a34a", width: 15, height: 15, flexShrink: 0 }}
                                    />
                                    <span style={{ fontSize: "0.8rem", fontWeight: 600, color: "#1a1a1a" }}>RUT-berättigad</span>
                                    {order.rutVerified
                                      ? <IconCircleCheck size={14} color="#16a34a" />
                                      : <IconAlertTriangle size={14} color="#d4a017" />
                                    }
                                  </label>
                                  {!order.rutVerified && (
                                    <p style={{ fontSize: "0.75rem", color: "#b45309", margin: 0 }}>
                                      Verifiera att kunden är berättigad till RUT-avdrag — annars återbetala och markera ordern.
                                    </p>
                                  )}
                                </div>
                              )}
                              {Object.entries(order.customFields ?? {}).map(([key, value]) => (
                                <DetailRow key={key} label={key} value={String(value)} />
                              ))}
                              {!order.address && !order.dropoffDate && Object.keys(order.customFields ?? {}).length === 0 && (order.items ?? []).length === 0 && (
                                <p style={{ fontSize: "0.8rem", color: "#bbb" }}>No booking details saved</p>
                              )}

                              {/* Did the customer actually hear about this order? */}
                              <ConfirmationNoticeRow notice={order.confirmationNotice} />

                              {/* Struken Tvätt basket items */}
                              {(order.items ?? []).length > 0 && (
                                <div style={{ marginTop: "0.5rem" }}>
                                  <p style={{ ...detailHeading, marginBottom: "0.5rem" }}>Plagg</p>
                                  <div style={{
                                    background: "#fff",
                                    border: "1px solid #e5e5e5",
                                    borderRadius: "8px",
                                    overflow: "hidden",
                                  }}>
                                    {order.items.map((item, idx) => (
                                      <div key={`${item.id}::${item.note ?? ""}::${idx}`} style={{
                                        display: "flex",
                                        justifyContent: "space-between",
                                        alignItems: "center",
                                        padding: "0.45rem 0.75rem",
                                        borderBottom: idx < order.items.length - 1 ? "1px solid #f5f5f5" : "none",
                                        fontSize: "0.825rem",
                                      }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                                          <span style={{
                                            background: "#f3f4f6",
                                            borderRadius: "4px",
                                            padding: "0.1rem 0.4rem",
                                            fontWeight: 600,
                                            fontSize: "0.75rem",
                                            color: "#555",
                                            minWidth: "1.4rem",
                                            textAlign: "center",
                                          }}>
                                            {item.qty}×
                                          </span>
                                          <span style={{ color: "#1a1a1a" }}>
                                            {item.name}
                                            {item.note && (
                                              <span style={{ display: "block", color: "#1d4ed8", fontSize: "0.75rem", marginTop: "0.1rem", overflowWrap: "anywhere" }}>
                                                {item.note}
                                              </span>
                                            )}
                                          </span>
                                        </div>
                                        <span style={{ color: "#666", whiteSpace: "nowrap" }}>
                                          {item.price * item.qty} kr
                                        </span>
                                      </div>
                                    ))}
                                    <div style={{
                                      display: "flex",
                                      justifyContent: "space-between",
                                      padding: "0.45rem 0.75rem",
                                      borderTop: "1px solid #e5e5e5",
                                      background: "#fafafa",
                                      fontSize: "0.825rem",
                                      fontWeight: 600,
                                      color: "#1a1a1a",
                                    }}>
                                      <span>Totalt</span>
                                      <span>{order.items.reduce((s, i) => s + i.price * i.qty, 0)} kr</span>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>

                            {/* Customer description (read-only) */}
                            <div>
                              <p style={detailHeading}>Description</p>
                              {order.notes.trim() ? (
                                <p style={{
                                  fontSize: "0.875rem", color: "#333", lineHeight: 1.6,
                                  background: "#fff", border: "1px solid #e5e5e5",
                                  borderRadius: "8px", padding: "0.6rem 0.75rem",
                                  whiteSpace: "pre-wrap", margin: 0,
                                }}>
                                  {order.notes}
                                </p>
                              ) : (
                                <p style={{ fontSize: "0.8rem", color: "#bbb" }}>No description from customer</p>
                              )}
                            </div>

                            {/* Admin private note */}
                            <div>
                              <p style={detailHeading}>
                                Private note
                                <span style={{ marginLeft: "0.4rem", fontSize: "0.65rem", color: "#bbb", fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>
                                  — only visible to you
                                </span>
                              </p>
                              <textarea
                                defaultValue={order.adminNotes}
                                placeholder="Add a private note…"
                                rows={4}
                                onChange={e => { noteRefs.current[order.id] = e.target.value; }}
                                onBlur={() => saveAdminNotes(order.id)}
                                style={{
                                  width: "100%", padding: "0.6rem 0.75rem",
                                  border: "1px solid #e5e5e5", borderRadius: "8px",
                                  fontSize: "0.875rem", fontFamily: "inherit",
                                  resize: "vertical", boxSizing: "border-box",
                                  outline: "none", color: "#333", lineHeight: 1.5,
                                  background: "#fff",
                                }}
                              />
                              <p style={{ fontSize: "0.75rem", color: "#bbb", marginTop: "0.3rem" }}>
                                {savingNotes === order.id ? "Saving…" : "Auto-saves on click away"}
                              </p>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function StatusSelect({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled: boolean }) {
  const style = STATUS_STYLE[value] ?? { bg: "#f3f4f6", color: "#374151" };
  return (
    <select
      value={value}
      disabled={disabled}
      onChange={e => onChange(e.target.value)}
      style={{
        padding: "0.25rem 0.5rem", paddingRight: "1.25rem",
        borderRadius: "99px", border: "none",
        backgroundColor: style.bg, color: style.color,
        fontSize: "0.75rem", fontWeight: 600,
        cursor: "pointer", appearance: "none",
        backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%23666' stroke-width='1.5' fill='none' stroke-linecap='round'/%3E%3C/svg%3E")`,
        backgroundRepeat: "no-repeat", backgroundPosition: "right 0.4rem center",
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {STATUS_OPTIONS.map(opt => (
        <option key={opt.value} value={opt.value}>{opt.label}</option>
      ))}
    </select>
  );
}

/**
 * Whether the "order received" email and SMS actually reached the customer.
 *
 * Both sends are best-effort so they never fail a payment — which used to mean a
 * refused send vanished without trace and the only symptom was a customer who
 * never heard anything. Silent on success; only speaks up when something did not
 * get through, and says which channel and why.
 */
function ConfirmationNoticeRow({ notice }: { notice: ConfirmationNotice | null }) {
  if (!notice) return null;

  const problems: string[] = [];
  const describe = (label: string, ch: NoticeChannel | undefined) => {
    if (!ch) return;
    if (ch.ok && !ch.skipped) return;                       // delivered to Resend/46elks
    if (ch.skipped === "no_recipient") problems.push(`${label}: ingen adress angiven`);
    else if (ch.skipped === "no_api_key") problems.push(`${label}: tjänsten är inte konfigurerad`);
    else if (!ch.ok) problems.push(`${label}: ${ch.error || "misslyckades"}`);
  };
  describe("E-post", notice.email);
  describe("SMS", notice.sms);
  if (problems.length === 0) return null;

  return (
    <div style={{
      marginTop: "0.5rem", background: "#fef3c7", border: "1px solid #fbbf24",
      borderRadius: "8px", padding: "0.55rem 0.75rem", fontSize: "0.78rem", color: "#7c2d12",
    }}>
      <p style={{ fontWeight: 700, marginBottom: "0.25rem" }}>
        Orderbekräftelsen nådde inte kunden
      </p>
      {problems.map(p => (
        <p key={p} style={{ lineHeight: 1.45, overflowWrap: "anywhere" }}>• {p}</p>
      ))}
      {notice.from && (
        <p style={{ marginTop: "0.3rem", color: "#a16207", fontSize: "0.7rem" }}>
          Avsändare: {notice.from}
        </p>
      )}
    </div>
  );
}

// Free-form order tags (independent of status). The styling falls back to a
// neutral pill for any future tag.
const TAG_STYLE: Record<string, { bg: string; color: string }> = {
  RUT:  { bg: "#fbe6bf", color: "#8a6d1b" },
  // A 0 kr order that never went through Stripe — safe to delete outright,
  // there is nothing to refund. Loud on purpose so it is never mistaken for
  // a real booking in the list.
  TEST: { bg: "#7C2D12", color: "#fff" },
  // The customer typed the address by hand because the Google lookup was down,
  // so nobody has checked it is a real address inside the delivery area.
  // Check it before the driver goes out. Set by create-cart-payment.
  "KOLLA ADRESS": { bg: "#FDE68A", color: "#78350F" },
};
function TagPill({ tag }: { tag: string }) {
  const s = TAG_STYLE[tag] ?? { bg: "#e5e7eb", color: "#374151" };
  return (
    <span style={{
      background: s.bg, color: s.color,
      borderRadius: "99px", padding: "0.1rem 0.5rem",
      fontSize: "0.7rem", fontWeight: 700, letterSpacing: "0.03em",
      whiteSpace: "nowrap",
    }}>
      {tag}
    </span>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return (
    <th style={{ padding: "0.75rem 1.25rem", textAlign: "left", fontWeight: 600, color: "#555", fontSize: "0.8rem", textTransform: "uppercase", letterSpacing: "0.04em" }}>
      {children}
    </th>
  );
}

function Td({ children, style, onClick }: { children: React.ReactNode; style?: React.CSSProperties; onClick?: React.MouseEventHandler<HTMLTableCellElement> }) {
  return <td style={{ padding: "0.9rem 1.25rem", color: "#333", ...style }} onClick={onClick}>{children}</td>;
}

const dateInputStyle: React.CSSProperties = {
  padding: "0.3rem 0.6rem",
  border: "1px solid #e5e5e5",
  borderRadius: "6px",
  fontSize: "0.8rem",
  color: "#333",
  background: "#fff",
  cursor: "pointer",
};

const ghostBtn: React.CSSProperties = {
  padding: "0.45rem 1rem", background: "transparent",
  border: "1px solid #ddd", borderRadius: "6px",
  fontSize: "0.8rem", fontWeight: 500, cursor: "pointer", color: "#555",
};

/** `href` turns the value into a link — used for the customer's `tel:` number.
 *  The click is stopped here: the row this panel hangs off toggles on click,
 *  and a dialler opening *and* the panel collapsing is not what was tapped. */
function DetailRow({ label, value, href }: { label: string; value: string; href?: string | null }) {
  return (
    <div style={{ display: "flex", gap: "0.5rem", fontSize: "0.825rem" }}>
      <span style={{ color: "#999", minWidth: "90px", flexShrink: 0, textTransform: "capitalize" }}>{label}</span>
      {href ? (
        <a
          href={href}
          onClick={e => e.stopPropagation()}
          style={{ color: "#1d4ed8", fontWeight: 600, textDecoration: "none" }}
        >
          {value}
        </a>
      ) : (
        <span style={{ color: "#1a1a1a", fontWeight: 500 }}>{value}</span>
      )}
    </div>
  );
}

const detailHeading: React.CSSProperties = {
  fontSize: "0.7rem", fontWeight: 700, textTransform: "uppercase",
  letterSpacing: "0.06em", color: "#aaa", marginBottom: "0.4rem",
};

function formatTimeSpan(t: string): string {
  if (!t) return "—";
  // Span like "08-12" → "08:00–12:00"; exact time "16:00" passes through.
  if (t.includes("-") && !t.includes(":")) {
    const [s, e] = t.split("-");
    return `${s}:00–${e}:00`;
  }
  return t;
}

function formatAmount(ore: number) {
  return `${(ore / 100).toLocaleString("sv-SE")} kr`;
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("sv-SE", { day: "numeric", month: "short", year: "numeric" });
}
