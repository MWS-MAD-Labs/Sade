"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Center,
  Checkbox,
  Group,
  Loader,
  Modal,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  ThemeIcon,
  Title,
  rem,
} from "@mantine/core";
import {
  IconArrowLeft,
  IconCash,
  IconQrcode,
  IconScan,
  IconShoppingCart,
  IconTrash,
  IconKeyboard,
  IconUser,
  IconWallet,
  IconPackageExport,
  IconClock,
} from "@tabler/icons-react";
import { notifications } from "@mantine/notifications";
import { kioskNotificationsStore } from "../kiosk/kiosk-notifications";

import { createIdempotencyKey } from "@/lib/browser-id";
import { useLanguage } from "@/lib/language";
import { CameraScanner } from "@/components/CameraScanner";
import { parseReservationQrPayload } from "@/lib/reservation-qr";
import { selectAllowanceDebtPeriod } from "@/lib/pos";
import { retryDebtAllowanceRefresh, settleDebtPaymentAndRefresh } from "@/lib/pos-cashier-debt";
import { fetchList } from "@/lib/fetch-list";
import { KioskSchemeToggle } from "@/components/KioskColorScheme";

interface Credential {
  id: string;
  appKey: string;
}

interface CatalogProduct {
  itemCode: string;
  itemName: string;
  stock: number;
  unitPrice: number;
  unitCost: number;
}


interface CartLine extends CatalogProduct {
  quantity: number;
}

interface PreviousDebt {
  hasOutstanding: boolean;
  blocked: boolean;
  overdue: boolean;
  debt: number;
  paid: number;
  outstanding: number;
  payday: string | null;
  period: { startsAt: string; endsAt: string };
}

interface Allowance {
  total: number;
  used: number;
  remaining: number;
  period: { startsAt: string; endsAt: string; isCustom: boolean };
  currentDebt: PreviousDebt;
  previousDebt: PreviousDebt;
}

type DebtPrompt = PreviousDebt & { periodType: "current" | "previous" };

interface StaffSuggestion {
  email: string;
  name: string | null;
}

interface PickupReservation {
  id: string;
  credentialId: string;
  reference: string;
  staffEmail: string;
  staffName: string | null;
  warehouseName: string;
  status: "active" | "picked_up" | "cancelled" | "expired";
  expiresAt: string;
  preferredPaymentMethod: PaymentMethod;
  paymentStrategy: "external_only" | "allowance_then_external" | "allowance_debt";
  externalPaymentMethod: "cash" | "qris" | null;
  approvedResultingDebt: string | null;
  items: Array<{
    id: string;
    itemCode: string;
    itemName: string;
    quantity: number;
    unitPrice: string;
  }>;
}

type ActivePreorder = Pick<PickupReservation, "id" | "reference" | "staffName" | "staffEmail" | "warehouseName">;
type PaymentMethod = "allowance" | "cash" | "qris";
type Step = "shop" | "pay" | "done";

function formatMoney(value: number, maximumFractionDigits = 0) {
  return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", minimumFractionDigits: 0, maximumFractionDigits }).format(value);
}

function parseStaffInfo(email: string) {
  const localPart = email.split("@")[0] || "";
  const parts = localPart.split(".");
  const capitalize = (str: string) =>
    str ? str.charAt(0).toUpperCase() + str.slice(1).toLowerCase() : str;
  if (parts.length >= 2)
    return capitalize(parts[0]) + " " + capitalize(parts.slice(1).join(" "));
  return capitalize(parts[0]);
}

export default function PosCashierPage() {
  const { t, language } = useLanguage();
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [credentialId, setCredentialId] = useState<string | null>(null);
  const [step, setStep] = useState<Step>("shop");

  const [debtLookupOpened, setDebtLookupOpened] = useState(false);
  const [staffLookupLoading, setStaffLookupLoading] = useState(false);
  const [staffEmail, setStaffEmail] = useState("");
  const [staffName, setStaffName] = useState("");
  const [staffSuggestions, setStaffSuggestions] = useState<StaffSuggestion[]>([]);
  const [staffSuggestionsLoading, setStaffSuggestionsLoading] = useState(false);
  const [staffSuggestionsOpen, setStaffSuggestionsOpen] = useState(false);
  const [staffSuggestionsRefresh, setStaffSuggestionsRefresh] = useState(0);
  const [highlightedStaffSuggestion, setHighlightedStaffSuggestion] = useState(0);
  const [staffSuggestionNavigated, setStaffSuggestionNavigated] = useState(false);
  const [staffError, setStaffError] = useState("");
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  const [staffDebtPrompt, setStaffDebtPrompt] = useState<DebtPrompt | null>(null);
  const [debtPaymentAmount, setDebtPaymentAmount] = useState<number | string>("");
  const [debtPaymentMethod, setDebtPaymentMethod] = useState<"cash" | "qris" | null>(null);
  const [confirmingDebtPayment, setConfirmingDebtPayment] = useState(false);
  const [debtRefreshRequired, setDebtRefreshRequired] = useState(false);

  const [cart, setCart] = useState<CartLine[]>([]);
  const [itemLookup, setItemLookup] = useState("");
  const [suggestions, setSuggestions] = useState<CatalogProduct[]>([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [highlightedSuggestion, setHighlightedSuggestion] = useState(0);
  const [suggestionNavigated, setSuggestionNavigated] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "qris" | null>(null);
  const [qrisConfirmed, setQrisConfirmed] = useState(false);
  const [adjustmentNumber, setAdjustmentNumber] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);
  const [pickupOpened, setPickupOpened] = useState(false);
  const [activePreorders, setActivePreorders] = useState<ActivePreorder[]>([]);
  const [showPickupScanner, setShowPickupScanner] = useState(false);
  const [pickupReservation, setPickupReservation] = useState<PickupReservation | null>(null);

  const [pickupAllowance, setPickupAllowance] = useState<Allowance | null>(null);
  const [pickupPreviousDebt, setPickupPreviousDebt] = useState<PreviousDebt | null>(null);
  const [pickupLoading, setPickupLoading] = useState(false);
  const [pickupError, setPickupError] = useState("");
  const [scannerKey, setScannerKey] = useState(0);

  const itemInputRef = useRef<HTMLInputElement>(null);
  const checkoutButtonRef = useRef<HTMLButtonElement>(null);
  const cashButtonRef = useRef<HTMLButtonElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const newTransactionButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    void fetchList<Credential>("/api/credentials").then((data) => {
      setCredentials(data);
      if (data.length === 1) setCredentialId(data[0].id);
    });
  }, []);

  useEffect(() => {
    if (step === "shop") itemInputRef.current?.focus();
    if (step === "pay") cashButtonRef.current?.focus();
    if (step === "done") newTransactionButtonRef.current?.focus();
  }, [credentialId, step]);

  const total = useMemo(
    () => cart.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0),
    [cart],
  );


  const glassStyle = {
    background: "var(--cashier-panel)",
    backdropFilter: "blur(24px)",
    border: "1px solid var(--cashier-stroke)",
    borderRadius: "var(--kiosk-card-radius)",
    boxShadow: "var(--kiosk-card-shadow)",
  };
  const softPanelStyle = {
    background: "var(--cashier-panel-soft)",
    border: "1px solid var(--cashier-stroke)",
    borderRadius: rem(12),
  };
  const inputStyles = {
    label: { color: "var(--kiosk-text-2)", fontWeight: 600 },
    input: {
      color: "var(--kiosk-text)",
    },
  };

  const notify = (opts: Parameters<typeof notifications.show>[0]) =>
    notifications.show(opts, kioskNotificationsStore);


  const debtPromptFor = (staffAllowance: Allowance, preferredPeriod?: DebtPrompt["periodType"]): DebtPrompt | null => {
    const periodType = selectAllowanceDebtPeriod(staffAllowance.currentDebt, staffAllowance.previousDebt, preferredPeriod);
    return periodType ? { ...staffAllowance[periodType === "current" ? "currentDebt" : "previousDebt"], periodType } : null;
  };

  const fetchAllowance = async (email: string) => {
    if (!credentialId) throw new Error(t.dashboard.pos.unableCheckStaffBalance);
    const response = await fetch(`/api/pos/allowance?credentialId=${credentialId}&email=${encodeURIComponent(email)}`, { cache: "no-store" });
    if (!response.ok) throw new Error(t.dashboard.pos.unableCheckStaffBalance);
    return response.json() as Promise<Allowance>;
  };

  const refreshDebtAllowance = async (preferredPeriod?: DebtPrompt["periodType"]) => {
    const refreshedAllowance = await fetchAllowance(staffEmail);
    const remainingDebt = debtPromptFor(refreshedAllowance, preferredPeriod);
    setAllowance(refreshedAllowance);
    setStaffDebtPrompt(remainingDebt);
    setDebtPaymentAmount(remainingDebt?.outstanding ?? "");
    setDebtRefreshRequired(false);
    if (!remainingDebt) setDebtLookupOpened(false);
    return remainingDebt;
  };

  const scanStaff = async (value: string) => {
    const scanned = value.trim();
    if (!scanned || !credentialId || staffLookupLoading) return;
    setStaffLookupLoading(true);
    try {
      const response = await fetch("/api/pos/staff/identify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credentialId, value: scanned }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setStaffError(data?.error || "Badge tidak dikenali.");
        return;
      }
      await identifyStaff(data.email, data.name || data.email);
    } catch {
      setStaffError("Tidak dapat memeriksa badge. Coba lagi.");
    } finally {
      setStaffLookupLoading(false);
    }
  };

  const identifyStaff = async (email: string, registeredName?: string | null) => {
    const trimmed = email.trim().toLowerCase();
    if (!trimmed.includes("@") || !credentialId) return;
    const matchedStaff = staffSuggestions.find(
      (staff) => staff.email.toLowerCase() === trimmed,
    );
    if (!registeredName && !matchedStaff) {
      setStaffError("Pilih staf dari daftar yang muncul sebelum melanjutkan.");
      return;
    }
    setStaffError("");
    setStaffEmail(trimmed);
    setStaffName(registeredName || matchedStaff?.name || parseStaffInfo(trimmed));
    setStaffSuggestionsOpen(false);
    setStaffSuggestions([]);
    setAllowance(null);
    setDebtRefreshRequired(false);
    setStaffLookupLoading(true);
    let staffAllowance: Allowance;
    try {
      staffAllowance = await fetchAllowance(trimmed);
    } catch {
      notify({ title: t.common.error, message: t.dashboard.pos.unableCheckStaffBalance, color: "red" });
      return;
    } finally {
      setStaffLookupLoading(false);
    }
    setAllowance(staffAllowance);
    const payableDebt = debtPromptFor(staffAllowance);
    if (payableDebt) {
      setStaffDebtPrompt(payableDebt);
      setDebtPaymentAmount(payableDebt.outstanding);
      return;
    }
    setStaffError(language === "id" ? "Staf ini tidak memiliki utang tunjangan yang belum lunas." : "This staff member has no outstanding allowance debt.");
  };

  useEffect(() => {
    const query = staffEmail.trim();
    if (
      !debtLookupOpened || staffDebtPrompt ||
      !credentialId ||
      !staffSuggestionsOpen ||
      query.length < 1
    ) {
      setStaffSuggestions([]);
      setStaffSuggestionsLoading(false);
      return;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      setStaffSuggestionsLoading(true);
      try {
        const params = new URLSearchParams({
          credentialId,
          search: query,
        });
        const response = await fetch(`/api/pos/staff?${params}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) {
          setStaffSuggestions([]);
          return;
        }
        const data = await response.json();
        setStaffSuggestions(data.staff || []);
        setHighlightedStaffSuggestion(0);
        setStaffSuggestionNavigated(false);
      } catch (error) {
        if ((error as Error).name !== "AbortError") setStaffSuggestions([]);
      } finally {
        if (!controller.signal.aborted) setStaffSuggestionsLoading(false);
      }
    }, 180);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [credentialId, debtLookupOpened, staffDebtPrompt, staffEmail, staffSuggestionsOpen, staffSuggestionsRefresh]);

  const confirmDebtPaymentReceived = async () => {
    if (
      !credentialId ||
      !staffDebtPrompt ||
      !staffEmail ||
      confirmingDebtPayment ||
      typeof debtPaymentAmount !== "number" ||
      !debtPaymentMethod ||
      debtPaymentAmount <= 0 ||
      debtPaymentAmount > staffDebtPrompt.outstanding
    ) return;
    const paymentAmount = debtPaymentAmount;
    setConfirmingDebtPayment(true);
    try {
      const result = await settleDebtPaymentAndRefresh({
        periodType: staffDebtPrompt.periodType,
        settle: async () => {
          const response = await fetch(`/api/pos/allowance/users/${encodeURIComponent(staffEmail)}/debt-settlements`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              credentialId,
              periodStartsAt: staffDebtPrompt.period.startsAt.slice(0, 10),
              periodEndsAt: staffDebtPrompt.period.endsAt.slice(0, 10),
              amount: paymentAmount,
              paymentMethod: debtPaymentMethod,
              note: t.dashboard.pos.debtSettlementNoteAtCashier,
            }),
          });
          return { ok: response.ok, data: await response.json() };
        },
        refresh: () => fetchAllowance(staffEmail),
      });
      const data = result.response.data;
      const periodChanged = data.code === "DEBT_PERIOD_CHANGED";
      const paymentExceedsDebt = data.code === "PAYMENT_EXCEEDS_DEBT";
      if (result.kind === "refresh_required") {
        setDebtRefreshRequired(true);
        setDebtPaymentAmount("");
        notify(result.paymentRecorded
          ? {
              title: t.dashboard.pos.paymentReceived,
              message: t.dashboard.pos.debtPaymentRecordedRefreshRequired
                .replace("{amount}", formatMoney(paymentAmount, 2))
                .replace("{staff}", staffName || staffEmail),
              color: "orange",
            }
          : {
              title: t.common.error,
              message: t.dashboard.pos.debtStatusRefreshRequired,
              color: "orange",
            });
        return;
      }
      const debtCleared = result.debtClearedConcurrently;
      const remainingDebt = debtPromptFor(result.allowance, staffDebtPrompt.periodType);
      setAllowance(result.allowance);
      setStaffDebtPrompt(remainingDebt);
      setDebtPaymentAmount(remainingDebt?.outstanding ?? "");
      setDebtRefreshRequired(false);
      if (!remainingDebt) setDebtLookupOpened(false);
      if ((periodChanged || paymentExceedsDebt) && remainingDebt) {
        notify({
          title: periodChanged ? t.dashboard.pos.debtPeriodChanged : t.dashboard.pos.debtAmountUpdated,
          message: periodChanged
            ? t.dashboard.pos.debtPeriodChangedOutstandingMessage.replace("{amount}", formatMoney(remainingDebt.outstanding, 2))
            : t.dashboard.pos.debtAmountUpdatedMessage.replace("{amount}", formatMoney(remainingDebt.outstanding, 2)),
          color: "orange",
        });
        return;
      }
      notify({
        title: debtCleared
          ? t.dashboard.pos.debtAlreadyPaid
          : periodChanged
            ? t.dashboard.pos.debtPeriodChanged
            : t.dashboard.pos.paymentReceived,
        message: debtCleared
          ? t.dashboard.pos.debtAlreadyPaidMessage.replace("{staff}", staffName || staffEmail)
          : periodChanged
            ? t.dashboard.pos.debtPeriodChangedMessage
            : t.dashboard.pos.debtPaymentRecorded
                .replace("{amount}", formatMoney(paymentAmount, 2))
                .replace("{staff}", staffName || staffEmail),
        color: periodChanged ? "blue" : "green",
      });
    } catch (error) {
      notify({
        title: t.common.error,
        message: error instanceof Error ? error.message : t.dashboard.pos.unableRecordDebtPayment,
        color: "red",
      });
    } finally {
      setConfirmingDebtPayment(false);
    }
  };

  const addProduct = useCallback((product: CatalogProduct) => {
    setItemLookup("");
    setSuggestions([]);
    setHighlightedSuggestion(0);
    setSuggestionNavigated(false);
    setCart((current) => {
      const existing = current.find(
        (line) => line.itemCode === product.itemCode,
      );
      if (existing) {
        return current.map((line) =>
          line.itemCode === product.itemCode
            ? { ...line, quantity: Math.min(line.quantity + 1, product.stock) }
            : line,
        );
      }
      return [...current, { ...product, quantity: 1 }];
    });
    requestAnimationFrame(() => itemInputRef.current?.focus());
  }, []);

  const scanItem = useCallback(
    async (code: string) => {
      if (!credentialId || !code.trim()) return;
      const query = code.trim();
      const response = await fetch(
        `/api/pos/products?credentialId=${credentialId}&q=${encodeURIComponent(query)}`,
      );
      const data = await response.json();
      const products: CatalogProduct[] = data.products || [];
      const exactMatch = products.find(
        (product) => product.itemCode.toLowerCase() === query.toLowerCase(),
      );
      const match =
        exactMatch || (products.length === 1 ? products[0] : undefined);
      if (!match) {
        notify({
          title: t.common.error,
          message: query,
          color: "red",
          autoClose: 2000,
        });
        return;
      }
      addProduct(match);
    },
    [addProduct, credentialId, t.common.error],
  );

  useEffect(() => {
    if (step !== "shop" || !credentialId || itemLookup.trim().length < 2) {
      setSuggestions([]);
      setSuggestionsLoading(false);
      return;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      setSuggestionsLoading(true);
      try {
        const response = await fetch(
          `/api/pos/products?credentialId=${credentialId}&q=${encodeURIComponent(itemLookup.trim())}`,
          { signal: controller.signal },
        );
        if (!response.ok) return;
        const data = await response.json();
        setSuggestions((data.products || []).slice(0, 8));
        setHighlightedSuggestion(0);
        setSuggestionNavigated(false);
      } catch (error) {
        if ((error as Error).name !== "AbortError") setSuggestions([]);
      } finally {
        if (!controller.signal.aborted) setSuggestionsLoading(false);
      }
    }, 180);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [credentialId, itemLookup, step]);

  const updateQuantity = (itemCode: string, delta: number) =>
    setCart((current) =>
      current
        .map((line) =>
          line.itemCode === itemCode
            ? {
                ...line,
                quantity: Math.max(
                  0,
                  Math.min(line.quantity + delta, line.stock),
                ),
              }
            : line,
        )
        .filter((line) => line.quantity > 0),
    );

  const removeItem = (itemCode: string) =>
    setCart((current) => current.filter((line) => line.itemCode !== itemCode));

  const paymentReady = paymentMethod === "cash" || (paymentMethod === "qris" && qrisConfirmed);
  const chooseCash = useCallback(() => {
    setPaymentMethod("cash");
    setQrisConfirmed(false);
  }, []);
  const chooseQris = useCallback(() => {
    setPaymentMethod("qris");
    setQrisConfirmed(false);
  }, []);

  const submitSale = async () => {
    if (!credentialId || !paymentMethod || !paymentReady || cart.length === 0 || submitting)
      return;
    setSubmitting(true);
    try {
      const response = await fetch("/api/pos/sales", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          credentialId,
          payment: { strategy: "external_only", method: paymentMethod },
          idempotencyKey,
          buyerType: "guest",
          items: cart.map(({ itemCode, quantity }) => ({ itemCode, quantity })),
        }),
      });
      const data = await response.json();
      const committedLocally = !!data.sale?.id;
      if (response.ok || committedLocally) {
        const queuedForSync = data.synchronization?.status === "queued" || data.sale?.status !== "synced";
        setAdjustmentNumber(data.adjustmentNumber || null);
        setStep("done");
        notify({
          title: t.dashboard.pos.saleCompleted,
          message: queuedForSync
            ? (data.synchronization?.message || "Sale saved locally and queued for Accurate synchronization.")
            : (data.adjustmentNumber || ""),
          color: queuedForSync ? "orange" : "green",
          autoClose: queuedForSync ? 5000 : 3000,
        });
      } else {
        notify({
          title: t.common.error,
          message: data.error || t.common.error,
          color: "red",
          autoClose: 4000,
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const loadActivePreorders = async () => {
    setShowPickupScanner(false);
    setPickupReservation(null);
    setPickupAllowance(null);
    setPickupPreviousDebt(null);
    setPickupError("");
    setActivePreorders([]);
    setPickupLoading(true);
    try {
      const response = await fetch("/api/pos/reservations?mine=false&status=active", { cache: "no-store" });
      if (!response.ok) throw new Error("Unable to load active preorders");
      setActivePreorders(await response.json());
    } catch {
      setPickupError("Unable to load active preorders");
    } finally {
      setPickupLoading(false);
    }
  };

  const openPickup = () => {
    setPickupOpened(true);
    void loadActivePreorders();
  };

  const lookupReservation = async (reservationId: string) => {
    setPickupLoading(true);
    setPickupError("");
    try {
      const response = await fetch(`/api/pos/reservations/${encodeURIComponent(reservationId)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Reservation not found");
      if (data.status === "active") {
        const allowanceResponse = await fetch(`/api/pos/allowance?credentialId=${encodeURIComponent(data.credentialId)}&email=${encodeURIComponent(data.staffEmail)}`);
        const pickupAllowance = allowanceResponse.ok ? await allowanceResponse.json() as Allowance : null;
        setPickupPreviousDebt(pickupAllowance?.previousDebt ?? null);
        setPickupAllowance(pickupAllowance);
      } else {
        setPickupError(`This preorder is ${String(data.status).replace("_", " ")}.`);
      }
      setShowPickupScanner(false);
      setPickupReservation(data);
    } catch (error) {
      setPickupReservation(null);
      setPickupAllowance(null);
      setPickupPreviousDebt(null);
      setPickupError(error instanceof Error ? error.message : "Unable to load preorder");
    } finally {
      setPickupLoading(false);
    }
  };

  const scanReservation = (payload: string) => {
    const reservationId = parseReservationQrPayload(payload);
    if (reservationId) {
      void lookupReservation(reservationId);
    } else {
      setPickupError("This code is not a staff preorder QR code.");
      setScannerKey((current) => current + 1);
    }
  };

  const cancelPickup = async () => {
    if (!pickupReservation || pickupLoading || pickupReservation.status !== "active") return;
    if (!window.confirm("Cancel this preorder and release its reserved stock?")) return;
    setPickupLoading(true);
    setPickupError("");
    try {
      const response = await fetch("/api/pos/reservations", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: pickupReservation.id, action: "cancel" }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to cancel preorder");
      setPickupReservation((current) => current ? { ...current, status: data.status } : current);
      if (data.status !== "cancelled") setPickupError(`This preorder is ${String(data.status).replaceAll("_", " ")}.`);
    } catch (error) {
      setPickupError(error instanceof Error ? error.message : "Unable to cancel preorder");
    } finally {
      setPickupLoading(false);
    }
  };

  const pickupIsSplit = pickupReservation?.paymentStrategy === "allowance_then_external";
  const pickupPreviewAvailable = pickupAllowance !== null && Number.isFinite(pickupAllowance.remaining);
  const pickupTotal = pickupReservation?.items.reduce((sum, item) => sum + item.quantity * Number(item.unitPrice), 0) ?? 0;
  const pickupAllowanceApplied = pickupPreviewAvailable ? Math.min(pickupTotal, Math.max(0, pickupAllowance.remaining)) : 0;
  const pickupSplitUnavailable = pickupIsSplit && pickupPreviewAvailable && pickupAllowance.remaining <= 0;

  const confirmPickup = async () => {
    if (!pickupReservation || pickupReservation.status !== "active" || pickupLoading) return;
    if (pickupIsSplit && (!pickupPreviewAvailable || pickupSplitUnavailable)) return;
    setPickupLoading(true);
    setPickupError("");
    try {
      const response = await fetch(`/api/pos/reservations/${pickupReservation.id}/pickup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pickupIsSplit ? {
          expectedAllowanceAvailable: Math.max(0, pickupAllowance!.remaining).toFixed(2),
        } : {}),
      });
      const data = await response.json();
      if (!response.ok && !data.sale) {
        if (response.status === 409 && (data.code === "ALLOWANCE_CHANGED" || data.code === "ALLOWANCE_UNAVAILABLE")) {
          const balance = data.code === "ALLOWANCE_CHANGED"
            ? data.allowance?.currentlyAvailable
            : data.currentBalance;
          if (typeof balance === "string" && Number.isFinite(Number(balance))) {
            setPickupAllowance((current) => current ? { ...current, remaining: Number(balance) } : null);
          } else {
            setPickupAllowance(null);
          }
        }
        throw new Error(data.error || "Unable to confirm pickup");
      }
      const queuedForSync = data.synchronization?.status === "queued" || data.sale?.status !== "synced";
      notify({
        title: "Preorder picked up",
        message: queuedForSync
          ? (data.synchronization?.message || "Pickup saved locally and queued for Accurate synchronization.")
          : (data.adjustmentNumber || pickupReservation.reference),
        color: queuedForSync ? "orange" : "green",
        autoClose: queuedForSync ? 5000 : 4000,
      });
      setPickupOpened(false);
      setPickupReservation(null);

      setPickupAllowance(null);
      setPickupPreviousDebt(null);
    } catch (error) {
      setPickupError(error instanceof Error ? error.message : "Unable to confirm pickup");
    } finally {
      setPickupLoading(false);
    }
  };

  const openDebtLookup = () => {
    setStaffEmail("");
    setStaffName("");
    setStaffError("");
    setStaffSuggestions([]);
    setStaffSuggestionsLoading(false);
    setStaffSuggestionsOpen(false);
    setHighlightedStaffSuggestion(0);
    setStaffSuggestionNavigated(false);
    setAllowance(null);
    setStaffDebtPrompt(null);
    setDebtPaymentAmount("");
    setDebtPaymentMethod(null);
    setDebtRefreshRequired(false);
    setDebtLookupOpened(true);
  };

  const startNewTransaction = useCallback(() => {
    setStep("shop");
    setCart([]);
    setItemLookup("");
    setSuggestions([]);
    setPaymentMethod(null);
    setQrisConfirmed(false);
    setAdjustmentNumber(null);
    setIdempotencyKey(createIdempotencyKey());
    requestAnimationFrame(() => itemInputRef.current?.focus());
  }, []);

  useEffect(() => {
    if (paymentReady) submitButtonRef.current?.focus();
  }, [paymentReady]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (pickupOpened || debtLookupOpened) return;
      if (event.key === "F2" && step === "shop") {
        event.preventDefault();
        itemInputRef.current?.focus();
      } else if (event.key === "F4" && step === "shop" && cart.length > 0) {
        event.preventDefault();
        setStep("pay");
      } else if (event.altKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        startNewTransaction();
      } else if (event.key === "F8" && step === "pay") {
        event.preventDefault();
        chooseCash();
      } else if (event.key === "F9" && step === "pay") {
        event.preventDefault();
        chooseQris();
      } else if (
        event.ctrlKey &&
        event.key === "Enter" &&
        step === "pay" &&
        paymentReady
      ) {
        event.preventDefault();
        submitButtonRef.current?.click();
      } else if (event.key === "Escape" && step === "pay") {
        event.preventDefault();
        setStep("shop");
      }
    };

    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [
    chooseCash,
    chooseQris,
    cart.length,
    debtLookupOpened,
    paymentReady,
    pickupOpened,
    startNewTransaction,
    step,
  ]);

  if (!credentialId) {
    return (
      <Center style={{ flex: 1 }} p="xl">
        <Stack align="center" gap="lg" maw={440} w="100%" p="xl" style={glassStyle}>
          <ThemeIcon
            size={72}
            radius="xl"
            style={{ background: "var(--kiosk-gold)", color: "var(--kiosk-on-gold)" }}
          >
            <IconShoppingCart size={34} />
          </ThemeIcon>
          <Title order={2} c="var(--kiosk-text)" ta="center" className="pos-cashier-heading">
            {t.dashboard.pos.cashierTitle}
          </Title>
          <Select
            label={t.dashboard.pos.credential}
            data={credentials.map((credential) => ({
              value: credential.id,
              label: credential.appKey,
            }))}
            value={credentialId}
            onChange={setCredentialId}
            w="100%"
            styles={inputStyles}
          />
        </Stack>
      </Center>
    );
  }

  return (
    <Stack style={{ flex: 1, minHeight: "100vh" }} p={{ base: "md", md: "lg" }} gap="lg">
      <Group justify="space-between" align="center">
        <Group gap="xs">
          <ThemeIcon
            size={44}
            radius="md"
            style={{ background: "var(--kiosk-gold)", color: "var(--kiosk-on-gold)" }}
          >
            <IconShoppingCart size={24} />
          </ThemeIcon>
          <Title order={2} c="var(--kiosk-text)" className="pos-cashier-heading">
            {t.dashboard.pos.cashierTitle}
          </Title>
        </Group>
        <Group gap="xs">
          <Badge
            variant="light"
            leftSection={<IconKeyboard size={13} />}
            className="kiosk-shortcut"
          >
            F2 {language === "id" ? "Cari" : "Search"} · F4 Checkout · Alt+N{" "}
            {language === "id" ? "Baru" : "New"}
          </Badge>
          <KioskSchemeToggle />
          <Button variant="light" leftSection={<IconWallet size={17} />} onClick={openDebtLookup}>
            {language === "id" ? "Lunasi utang staf" : "Settle staff debt"}
          </Button>
          <Button
            variant="light"
            leftSection={<IconPackageExport size={17} />}
            onClick={openPickup}
          >
            Preorder pickup
          </Button>

          {(step !== "shop" || cart.length > 0) && (
            <Button
              variant="subtle"
              leftSection={<IconArrowLeft size={16} />}
              onClick={startNewTransaction}
            >
              {t.dashboard.pos.newTransaction} (Alt+N)
            </Button>
          )}
        </Group>
      </Group>

      <Modal
        opened={!!staffDebtPrompt}
        onClose={() => undefined}
        title={staffDebtPrompt?.blocked
          ? t.dashboard.pos.debtPaymentRequired
          : staffDebtPrompt?.periodType === "current"
            ? t.dashboard.pos.currentPeriodDebt
            : t.dashboard.pos.previousPeriodDebt}
        size="lg"
        centered
        closeOnClickOutside={false}
        closeOnEscape={false}
        withCloseButton={false}
        overlayProps={{ backgroundOpacity: 0.72, blur: 8 }}
        classNames={{
          content: "cashier-debt-modal",
          header: "cashier-debt-modal__header",
          title: "cashier-debt-modal__title",
          body: "cashier-debt-modal__body",
        }}
      >
        {staffDebtPrompt && (
          <Stack gap="lg">
            <Alert className="cashier-debt-modal__alert"
              color={staffDebtPrompt.blocked ? "red" : "orange"}
              title={staffDebtPrompt.blocked
                ? t.dashboard.pos.previousBalanceOverdue
                : staffDebtPrompt.periodType === "current"
                  ? t.dashboard.pos.currentDebtPaymentAvailable
                  : t.dashboard.pos.previousDebtPaymentAvailable}
            >
              {staffDebtPrompt.blocked
                ? t.dashboard.pos.debtOverdueCashierAlert.replace("{amount}", formatMoney(staffDebtPrompt.outstanding, 2))
                : staffDebtPrompt.periodType === "current"
                  ? t.dashboard.pos.currentDebtPaymentAvailableCashierAlert.replace("{amount}", formatMoney(staffDebtPrompt.outstanding, 2))
                  : t.dashboard.pos.debtPaymentAvailableCashierAlert
                      .replace("{amount}", formatMoney(staffDebtPrompt.outstanding, 2))
                      .replace("{payday}", staffDebtPrompt.payday ? new Date(staffDebtPrompt.payday).toLocaleDateString() : t.dashboard.pos.notConfigured)}
            </Alert>
            <SimpleGrid cols={{ base: 1, xs: 3 }} spacing="sm">
              <Box className="cashier-debt-modal__stat">
                <Text size="xs" className="cashier-debt-modal__muted">{t.dashboard.pos.originalDebt}</Text>
                <Text fw={700} c="var(--kiosk-text)">{formatMoney(staffDebtPrompt.debt, 2)}</Text>
              </Box>
              <Box className="cashier-debt-modal__stat">
                <Text size="xs" className="cashier-debt-modal__muted">{t.dashboard.pos.debtPaid}</Text>
                <Text fw={700} c="var(--kiosk-text)">{formatMoney(staffDebtPrompt.paid, 2)}</Text>
              </Box>
              <Box className="cashier-debt-modal__stat">
                <Text size="xs" className="cashier-debt-modal__muted">{t.dashboard.pos.debtOutstanding}</Text>
                <Text fw={700} c={staffDebtPrompt.blocked ? "red.3" : "orange.3"}>{formatMoney(staffDebtPrompt.outstanding, 2)}</Text>
              </Box>
            </SimpleGrid>
            {staffDebtPrompt.periodType === "previous" && <Text size="sm" c="var(--kiosk-text-3)">
              {t.dashboard.pos.staffSalaryPayday}: {staffDebtPrompt.payday ? new Date(staffDebtPrompt.payday).toLocaleDateString() : t.dashboard.pos.notConfigured}
            </Text>}
            <NumberInput
              label={t.dashboard.pos.debtPaymentAmount}
              value={debtPaymentAmount}
              onChange={setDebtPaymentAmount}
              min={0.01}
              max={staffDebtPrompt.outstanding}
              thousandSeparator=","
              decimalScale={2}
              allowNegative={false}
              disabled={debtRefreshRequired}
              styles={inputStyles}
            />
            <Select
              label={t.dashboard.pos.debtPaymentMethod}
              placeholder={t.dashboard.pos.selectDebtPaymentMethod}
              data={[
                { value: "cash", label: t.dashboard.pos.cash },
                { value: "qris", label: t.dashboard.pos.qris },
              ]}
              value={debtPaymentMethod}
              onChange={(value) => setDebtPaymentMethod(value as "cash" | "qris" | null)}
              allowDeselect={false}
              disabled={debtRefreshRequired}
              styles={inputStyles}
              required
            />
            <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
              <Button className="cashier-debt-modal__action" variant="default" disabled={confirmingDebtPayment} onClick={openDebtLookup}>
                {t.dashboard.pos.selectAnotherUser}
              </Button>
              {!debtRefreshRequired && !staffDebtPrompt.blocked && allowance?.[staffDebtPrompt.periodType === "previous" ? "currentDebt" : "previousDebt"].hasOutstanding && (
                <Button className="cashier-debt-modal__action cashier-debt-modal__action--secondary" variant="light" disabled={confirmingDebtPayment} onClick={() => {
                  if (!allowance) return;
                  const nextPeriod = staffDebtPrompt.periodType === "previous" ? "current" : "previous";
                  const nextDebt = debtPromptFor(allowance, nextPeriod);
                  setStaffDebtPrompt(nextDebt);
                  setDebtPaymentAmount(nextDebt?.outstanding ?? "");
                }}>
                  {staffDebtPrompt.periodType === "previous" ? t.dashboard.pos.payCurrentPeriodDebt : t.dashboard.pos.payPreviousPeriodDebt}
                </Button>
              )}
              {debtRefreshRequired ? (
                <Button
                  className="cashier-debt-modal__action"
                  color="orange"
                  loading={confirmingDebtPayment}
                  onClick={() => {
                    setConfirmingDebtPayment(true);
                    void retryDebtAllowanceRefresh(() => refreshDebtAllowance(staffDebtPrompt.periodType))
                      .catch(() => notify({ title: t.common.error, message: t.dashboard.pos.unableCheckStaffBalance, color: "red" }))
                      .finally(() => setConfirmingDebtPayment(false));
                  }}
                >
                  {t.dashboard.pos.retryDebtRefresh}
                </Button>
              ) : (
                <Button
                  className={`cashier-debt-modal__action${
                    staffDebtPrompt.blocked ? " cashier-debt-modal__action--full-row" : ""
                  }`}
                  color="green"
                  loading={confirmingDebtPayment}
                  disabled={!debtPaymentMethod || typeof debtPaymentAmount !== "number" || debtPaymentAmount <= 0 || debtPaymentAmount > staffDebtPrompt.outstanding}
                  onClick={() => void confirmDebtPaymentReceived()}
                >
                  {t.dashboard.pos.confirmPaymentReceived}
                </Button>
              )}
            </SimpleGrid>
          </Stack>
        )}
      </Modal>


      <Modal
        opened={pickupOpened}
        onClose={() => { if (!pickupLoading) setPickupOpened(false); }}
        title="Preorder pickup"
        size="lg"
        centered
      >
        <Stack gap="md">
          <Group justify="space-between">
            {pickupReservation || showPickupScanner ? (
              <Button variant="subtle" leftSection={<IconArrowLeft size={16} />} disabled={pickupLoading} onClick={() => void loadActivePreorders()}>
                Back to active preorders
              </Button>
            ) : <Title order={3} size="h4">Active preorders</Title>}
            {!showPickupScanner && (
              <Button variant="light" leftSection={<IconQrcode size={16} />} disabled={pickupLoading} onClick={() => {
                setPickupError("");
                setPickupReservation(null);
                setPickupAllowance(null);
                setPickupPreviousDebt(null);
                setShowPickupScanner(true);
              }}>
                Scan QR code
              </Button>
            )}
          </Group>
          {pickupError && <Text role="alert" c="red" fw={600}>{pickupError}</Text>}
          {!pickupReservation && !pickupLoading && !showPickupScanner && (
            <>
              {activePreorders.length === 0 && (pickupError ? (
                <Button variant="light" onClick={() => void loadActivePreorders()}>Retry</Button>
              ) : <Text c="dimmed">No active preorders.</Text>)}
              {activePreorders.map((order) => (
                <Card key={order.id} component="button" type="button" withBorder p="md" ta="left" style={{ cursor: "pointer" }} onClick={() => void lookupReservation(order.id)}>
                  <Text component="span" display="block" fw={700}>{order.reference}</Text>
                  <Text component="span" display="block" size="sm">{order.staffName || order.staffEmail}</Text>
                  <Text component="span" display="block" size="xs" c="dimmed">{order.warehouseName}</Text>
                </Card>
              ))}
            </>
          )}
          {showPickupScanner && !pickupLoading && (
            <>
              <Text size="sm" c="dimmed">Scan the QR code shown on the staff member&apos;s preorder page.</Text>
              <CameraScanner
                key={scannerKey}
                onScanSuccess={scanReservation}
                qrbox={250}
              />
            </>
          )}
          {pickupLoading && !pickupReservation && <Center py="xl"><Loader aria-label="Loading preorders" /></Center>}
          {pickupReservation && (
            <Stack>
              <Card withBorder p="md">
                <Group justify="space-between" align="flex-start">
                  <Box>
                    <Text fw={800} size="lg">{pickupReservation.reference}</Text>
                    <Text size="sm" c="dimmed">{pickupReservation.staffName || pickupReservation.staffEmail}</Text>
                    <Text size="xs" c="dimmed">{pickupReservation.warehouseName}</Text>
                  </Box>
                  <Badge color={pickupReservation.status === "active" ? "green" : "gray"}>{pickupReservation.status.replace("_", " ")}</Badge>
                </Group>
                <Group gap="xs" mt="md"><IconClock size={16} /><Text size="sm">Expires {new Date(pickupReservation.expiresAt).toLocaleString()}</Text></Group>
                <Stack gap="xs" mt="md">
                  {pickupReservation.items.map((item) => (
                    <Group key={item.id} justify="space-between">
                      <Box><Text size="sm" fw={600}>{item.itemName}</Text><Text size="xs" c="dimmed">{item.itemCode}</Text></Box>
                      <Text size="sm">{item.quantity} × {Number(item.unitPrice).toLocaleString()}</Text>
                    </Group>
                  ))}
                </Stack>
                <Group justify="space-between" mt="md">
                  <Text fw={700}>Total</Text>
                  <Text fw={800} size="lg">{pickupReservation.items.reduce((sum, item) => sum + item.quantity * Number(item.unitPrice), 0).toLocaleString()}</Text>
                </Group>
              </Card>
              {pickupReservation.status === "active" && (
                <>
                  <Text fw={600}>Staff-selected payment: {pickupReservation.paymentStrategy === "allowance_debt"
                    ? "Allowance"
                    : pickupReservation.externalPaymentMethod
                      ? `${pickupReservation.paymentStrategy === "allowance_then_external" ? "Allowance + " : ""}${pickupReservation.externalPaymentMethod.toUpperCase()}`
                      : "Incomplete payment choice"}</Text>
                  <Text size="sm" c="dimmed">Payment was chosen at store checkout and cannot be changed here. Confirm pickup only after receiving any Cash or QRIS amount due.</Text>
                  {pickupAllowance && <Alert color="blue">Current allowance: {formatMoney(pickupAllowance.remaining)}. Final allocation is verified when pickup is submitted.</Alert>}
                  {pickupIsSplit && (pickupSplitUnavailable
                    ? <Alert color="red">No positive allowance is available for this saved split payment. Restore allowance and reopen this preorder, or cancel it and ask staff to check out again with another payment method.</Alert>
                    : pickupPreviewAvailable
                    ? <Alert color="blue">Payment preview: Allowance {formatMoney(pickupAllowanceApplied)} + {pickupReservation.externalPaymentMethod?.toUpperCase()} {formatMoney(pickupTotal - pickupAllowanceApplied)}. Review this amount before confirming.</Alert>
                    : <Alert color="red">Payment preview unavailable. Close and reopen this preorder to reload allowance before confirming pickup.</Alert>)}
                  {pickupReservation.paymentStrategy === "allowance_debt" && <Alert color={pickupReservation.approvedResultingDebt != null && Number(pickupReservation.approvedResultingDebt) === 0 ? "blue" : "orange"}>{pickupReservation.approvedResultingDebt == null
                    ? "This legacy preorder has no approved debt amount. Cancel it and ask staff to check out again."
                    : Number(pickupReservation.approvedResultingDebt) === 0
                      ? t.dashboard.pos.fullAllowanceNoDebtAlert
                      : `Staff-approved resulting debt limit: ${formatMoney(Number(pickupReservation.approvedResultingDebt))}. Pickup cannot exceed this amount.`}</Alert>}
                  {pickupPreviousDebt?.blocked && <Alert color="red">{t.dashboard.pos.pickupDebtOverdueAlert.replace("{amount}", formatMoney(pickupPreviousDebt.outstanding))}</Alert>}
                  <Group grow>
                    <Button color="red" variant="outline" disabled={pickupLoading} onClick={() => void cancelPickup()}>Cancel preorder</Button>
                    <Button loading={pickupLoading} disabled={!!pickupPreviousDebt?.blocked || (pickupIsSplit && !pickupPreviewAvailable) || pickupSplitUnavailable} onClick={() => void confirmPickup()}>Confirm pickup</Button>
                  </Group>
                </>
              )}
            </Stack>
          )}
        </Stack>
      </Modal>

      <Modal
        opened={debtLookupOpened && !staffDebtPrompt}
        onClose={() => { if (!staffLookupLoading) setDebtLookupOpened(false); }}
        title={language === "id" ? "Lunasi utang staf" : "Settle staff debt"}
        centered
      >
        <Stack gap="lg">
          <Text ta="center" c="var(--kiosk-text-3)" size="lg">
            {language === "id" ? "Cari email staf atau pindai kartu staf." : "Find staff by email or scan their badge."}
          </Text>
          <Box pos="relative">
            <TextInput
              data-autofocus
              readOnly={staffLookupLoading}
              label={t.dashboard.pos.staffEmail}
              placeholder="staff@company.com"
              value={staffEmail}
              onChange={(event) => {
                setStaffEmail(event.currentTarget.value);
                setStaffName("");
                setStaffError("");
                setStaffSuggestionsOpen(true);
                setStaffSuggestionNavigated(false);
              }}
              onFocus={() => {
                setStaffSuggestionsOpen(true);
                setStaffSuggestionsRefresh((current) => current + 1);
              }}
              onBlur={() => setStaffSuggestionsOpen(false)}
              onKeyDown={(event) => {
                if (staffLookupLoading) return;
                if (event.key === "ArrowDown" && staffSuggestions.length > 0) {
                  event.preventDefault();
                  setStaffSuggestionNavigated(true);
                  setHighlightedStaffSuggestion(
                    (current) => (current + 1) % staffSuggestions.length,
                  );
                } else if (
                  event.key === "ArrowUp" &&
                  staffSuggestions.length > 0
                ) {
                  event.preventDefault();
                  setStaffSuggestionNavigated(true);
                  setHighlightedStaffSuggestion(
                    (current) =>
                      (current - 1 + staffSuggestions.length) %
                      staffSuggestions.length,
                  );
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  const selectedStaff = staffSuggestionNavigated
                    ? staffSuggestions[highlightedStaffSuggestion]
                    : staffSuggestions.find(
                        (staff) =>
                          staff.email.toLowerCase() ===
                          staffEmail.trim().toLowerCase(),
                      );
                  if (selectedStaff) {
                    void identifyStaff(selectedStaff.email, selectedStaff.name);
                  } else {
                    // A reader presses Enter at once, before the name list arrives: the server says who it is.
                    void scanStaff(staffEmail);
                  }
                } else if (event.key === "Escape") {
                  setStaffSuggestionsOpen(false);
                  setStaffSuggestions([]);
                }
              }}
              leftSection={<IconUser size={16} />}
              rightSection={staffSuggestionsLoading ? <Loader size="xs" /> : null}
              role="combobox"
              aria-expanded={staffSuggestionsOpen && staffSuggestions.length > 0}
              aria-controls="pos-staff-suggestions"
              aria-activedescendant={
                staffSuggestions[highlightedStaffSuggestion]
                  ? `pos-staff-${highlightedStaffSuggestion}`
                  : undefined
              }
              autoComplete="off"
              size="lg"
              styles={inputStyles}
            />
            {staffError && <Text size="sm" c="red" mt={4}>{staffError}</Text>}
            {staffSuggestionsOpen && staffSuggestions.length > 0 && (
                <Card
                id="pos-staff-suggestions"
                role="listbox"
                withBorder
                p={4}
                shadow="lg"
                mt={4}
                mah={220}
                style={{ ...glassStyle, overflowY: "auto", borderRadius: rem(12) }}
              >
                <Stack gap={2}>
                  {staffSuggestions.map((staff, index) => (
                    <Box
                      id={`pos-staff-${index}`}
                      key={staff.email}
                      role="option"
                      aria-selected={index === highlightedStaffSuggestion}
                      px="sm"
                      py="xs"
                      style={{
                        borderRadius: 6,
                        cursor: "pointer",
                        background:
                          index === highlightedStaffSuggestion
                            ? "var(--kiosk-raised)"
                            : "transparent",
                        border:
                          index === highlightedStaffSuggestion
                            ? "1px solid var(--kiosk-border)"
                            : "1px solid transparent",
                      }}
                      onMouseEnter={() => {
                        setHighlightedStaffSuggestion(index);
                        setStaffSuggestionNavigated(true);
                      }}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        if (!staffLookupLoading) void identifyStaff(staff.email, staff.name);
                      }}
                    >
                      <Text size="sm" fw={600} c="var(--kiosk-text)">
                        {staff.name || staff.email}
                      </Text>
                      {staff.name && (
                        <Text size="xs" c="var(--kiosk-text-4)">
                          {staff.email}
                        </Text>
                      )}
                    </Box>
                  ))}
                </Stack>
              </Card>
            )}
          </Box>
          <Button
            leftSection={<IconUser size={16} />}
            loading={staffLookupLoading}
            disabled={!staffEmail.trim()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void scanStaff(staffEmail)}
          >
            {language === "id" ? "Periksa utang" : "Check debt"}
          </Button>
        </Stack>
      </Modal>

      {step === "shop" && (
        <Group align="flex-start" grow style={{ flex: 1 }}>
          <Stack style={{ ...glassStyle, flex: 1, padding: rem(22) }}>
            <Box pos="relative">
              <TextInput
                ref={itemInputRef}
                label={`${t.dashboard.pos.scanItem} (F2)`}
                placeholder={
                  language === "id"
                    ? "Scan barcode atau ketik nama/kode produk..."
                    : "Scan a barcode or type a product name/code..."
                }
                value={itemLookup}
                onChange={(event) => setItemLookup(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" && suggestions.length > 0) {
                    event.preventDefault();
                    setSuggestionNavigated(true);
                    setHighlightedSuggestion(
                      (current) => (current + 1) % suggestions.length,
                    );
                  } else if (
                    event.key === "ArrowUp" &&
                    suggestions.length > 0
                  ) {
                    event.preventDefault();
                    setSuggestionNavigated(true);
                    setHighlightedSuggestion(
                      (current) =>
                        (current - 1 + suggestions.length) % suggestions.length,
                    );
                  } else if (event.key === "Enter") {
                    event.preventDefault();
                    const normalizedLookup = itemLookup.trim().toLowerCase();
                    const exactBarcodeMatch = suggestions.find(
                      (product) =>
                        product.itemCode.toLowerCase() === normalizedLookup,
                    );
                    const navigatedSuggestion = suggestionNavigated
                      ? suggestions[highlightedSuggestion]
                      : undefined;

                    if (exactBarcodeMatch) addProduct(exactBarcodeMatch);
                    else if (navigatedSuggestion)
                      addProduct(navigatedSuggestion);
                    else void scanItem(itemLookup);
                  } else if (event.key === "Escape") {
                    setSuggestions([]);
                  }
                }}
                leftSection={<IconScan size={16} />}
                rightSection={
                  suggestionsLoading ? <Text size="xs">...</Text> : null
                }
                role="combobox"
                aria-expanded={suggestions.length > 0}
                aria-controls="pos-product-suggestions"
                aria-activedescendant={
                  suggestions[highlightedSuggestion]
                    ? `pos-product-${highlightedSuggestion}`
                    : undefined
                }
                autoComplete="off"
                size="lg"
                styles={inputStyles}
              />
              {suggestions.length > 0 && (
                <Card
                  id="pos-product-suggestions"
                  role="listbox"
                  withBorder
                  p={4}
                  shadow="lg"
                  pos="absolute"
                  top="100%"
                  left={0}
                  right={0}
                  mt={4}
                  style={{ ...glassStyle, zIndex: 20, borderRadius: rem(12) }}
                >
                  <Stack gap={2}>
                    {suggestions.map((product, index) => (
                      <Box
                        id={`pos-product-${index}`}
                        key={product.itemCode}
                        role="option"
                        aria-selected={index === highlightedSuggestion}
                        px="sm"
                        py="xs"
                        style={{
                          borderRadius: 6,
                          cursor: "pointer",
                          background:
                            index === highlightedSuggestion
                              ? "var(--kiosk-raised)"
                              : "transparent",
                          border:
                            index === highlightedSuggestion
                              ? "1px solid var(--kiosk-border)"
                              : "1px solid transparent",
                        }}
                        onMouseEnter={() => {
                          setHighlightedSuggestion(index);
                          setSuggestionNavigated(true);
                        }}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          addProduct(product);
                        }}
                      >
                        <Group justify="space-between" wrap="nowrap">
                          <Box>
                            <Text size="sm" fw={600} c="var(--kiosk-text)">
                              {product.itemName}
                            </Text>
                            <Text size="xs" c="var(--kiosk-text-4)">
                              {product.itemCode}
                            </Text>
                          </Box>
                          <Stack gap={0} align="flex-end">
                            <Text size="sm" c="var(--kiosk-text)">
                              {product.unitPrice.toLocaleString()}
                            </Text>
                            <Text size="xs" c="var(--kiosk-text-4)">
                              Stock: {product.stock}
                            </Text>
                          </Stack>
                        </Group>
                      </Box>
                    ))}
                  </Stack>
                </Card>
              )}
            </Box>
            <Text size="xs" c="var(--kiosk-text-4)">
              {language === "id"
                ? "Gunakan ↑/↓ untuk memilih saran, Enter untuk menambahkan, dan F4 untuk checkout. Barcode scanner dapat langsung mengetik ke kolom ini."
                : "Use ↑/↓ to choose a suggestion, Enter to add it, and F4 to checkout. A barcode scanner can type directly into this field."}
            </Text>
          </Stack>

          <Stack style={{ flex: 1 }}>
            <Card p="lg" style={glassStyle}>
              <Group justify="space-between" mb="md">
                <Text fw={600} c="var(--kiosk-text)" size="lg" className="pos-cashier-heading">
                  {t.dashboard.pos.cart}
                </Text>
                 <Badge color="gray">{t.dashboard.pos.guestCheckout}</Badge>
              </Group>
              <Stack gap="xs">
                {cart.map((line) => (
                  <Group
                    key={line.itemCode}
                    justify="space-between"
                    wrap="nowrap"
                    p="sm"
                    style={softPanelStyle}
                  >
                    <Box style={{ flex: 1 }}>
                      <Text size="sm" c="var(--kiosk-text)" fw={500}>
                        {line.itemName}
                      </Text>
                      <Text size="xs" c="var(--kiosk-text-4)">
                        {line.unitPrice.toLocaleString()} x {line.quantity}
                      </Text>
                    </Box>
                    <Group gap={4}>
                      <ActionIcon
                        variant="subtle"
                        style={softPanelStyle}
                        onClick={() => updateQuantity(line.itemCode, -1)}
                      >
                        -
                      </ActionIcon>
                      <Text w={24} ta="center" c="var(--kiosk-text)" fw={600}>
                        {line.quantity}
                      </Text>
                      <ActionIcon
                        variant="subtle"
                        style={softPanelStyle}
                        onClick={() => updateQuantity(line.itemCode, 1)}
                      >
                        +
                      </ActionIcon>
                      <ActionIcon
                        variant="subtle"
                        color="red"
                        style={{
                          background: "rgba(204, 102, 102, 0.1)",
                          border: "1px solid rgba(204, 102, 102, 0.3)",
                        }}
                        onClick={() => removeItem(line.itemCode)}
                      >
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Group>
                  </Group>
                ))}
                {cart.length === 0 && (
                  <Center mih={150}>
                    <Stack align="center" gap="sm">
                      <ThemeIcon
                        size={56}
                        radius="xl"
                        variant="light"
                        color="gray"
                        style={softPanelStyle}
                      >
                        <IconShoppingCart size={28} />
                      </ThemeIcon>
                      <Text c="var(--kiosk-text-4)" size="sm" ta="center">
                        {t.dashboard.pos.scanItem}
                      </Text>
                    </Stack>
                  </Center>
                )}
              </Stack>
              <Group justify="space-between" mt="md">
                <Text fw={700} c="var(--kiosk-text-3)">
                  {t.dashboard.pos.total}
                </Text>
                <Text fw={700} size="xl" c="var(--kiosk-text)">
                  {total.toLocaleString()}
                </Text>
              </Group>
              <Button
                ref={checkoutButtonRef}
                mt="md"
                fullWidth
                disabled={cart.length === 0}
                onClick={() => setStep("pay")}
              >
                {t.dashboard.pos.checkout} (F4)
              </Button>
            </Card>

          </Stack>
        </Group>
      )}

      {step === "pay" && (
        <Stack
          maw={520}
          mx="auto"
          p="xl"
          style={{ ...glassStyle, width: "100%" }}
          gap="lg"
        >
          <Card
            p="lg"
            style={{
              ...softPanelStyle,
              background: "var(--kiosk-raised)",
              border: "1px solid var(--kiosk-border)",
            }}
          >
            <Text fw={700} ta="center" size="32px" c="var(--kiosk-text)">
              {total.toLocaleString()}
            </Text>
          </Card>
          <SimpleGrid cols={1} spacing="md">
            <Button
              ref={cashButtonRef}
              size="lg"
              leftSection={<IconCash size={18} />}
              variant={paymentMethod === "cash" ? "filled" : "outline"}
              onClick={chooseCash}
            >
              {t.dashboard.pos.payWithCash} (F8)
            </Button>
            <Button
              size="lg"
              leftSection={<IconQrcode size={18} />}
              variant={paymentMethod === "qris" ? "filled" : "outline"}
              onClick={chooseQris}
            >
              {t.dashboard.pos.payWithQris} (F9)
            </Button>
          </SimpleGrid>
          {paymentMethod === "qris" && <Checkbox checked={qrisConfirmed} onChange={(event) => setQrisConfirmed(event.currentTarget.checked)} label="QRIS payment received" styles={{ label: { color: "var(--kiosk-text)" } }} />}
          <Group grow>
            <Button variant="subtle" onClick={() => setStep("shop")}>
              {t.common.back}
            </Button>
            <Button
              ref={submitButtonRef}
              loading={submitting}
              disabled={!paymentReady}
              onClick={() => void submitSale()}
            >
              {t.dashboard.pos.checkout} (Ctrl+Enter)
            </Button>
          </Group>
        </Stack>
      )}

      {step === "done" && (
        <Center style={{ flex: 1 }}>
          <Stack align="center" gap="lg" p="xl" maw={520} w="100%" style={glassStyle}>
            <ThemeIcon
              size={88}
              radius="xl"
              variant="gradient"
              gradient={{ from: "success.4", to: "success.6", deg: 135 }}
              style={{ boxShadow: "none" }}
            >
              <IconShoppingCart size={36} />
            </ThemeIcon>
            <Title order={2} c="var(--kiosk-text)" ta="center" className="pos-cashier-heading">
              {t.dashboard.pos.saleCompleted}
            </Title>
            {adjustmentNumber && (
              <Text c="var(--kiosk-text-3)" size="lg">
                {adjustmentNumber}
              </Text>
            )}
            <Button ref={newTransactionButtonRef} onClick={startNewTransaction}>
              {t.dashboard.pos.newTransaction} (Alt+N)
            </Button>
          </Stack>
        </Center>
      )}
    </Stack>
  );
}
