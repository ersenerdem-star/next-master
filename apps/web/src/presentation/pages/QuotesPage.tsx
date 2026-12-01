import { isWahlerBrand } from "../../../../../shared/wahler-price-tiers.mjs";
import {InterfaceText} from "../../i18n/InterfaceText";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { markupMoney } from "../../../../../shared/order-money.mjs";
import { fetchCompanyProfiles, findCompanyProfileByName } from "../../infrastructure/api/companyProfilesApi";
import { findCodeReferenceMatch } from "../../infrastructure/api/codeReferencesApi";
import { fetchCustomers, findCustomerByNameInList } from "../../infrastructure/api/customersApi";
import { callAppRpc } from "../../infrastructure/api/appRpcApi";
import {
  deleteSalesOrders,
  fetchInvoiceSalesLinkSummaries,
  fetchPurchaseOrderSalesLinkSummaries,
  fetchSalesOrderBrandSummaries,
  fetchSalesOrderById,
  fetchSalesOrderSummaries,
  markSalesOrderPortalSeen,
  confirmSalesOrderWithPurchases,
  createFullSalesInvoices,
  upsertSalesOrder,
} from "../../infrastructure/api/ordersApi";
import { batchResolveQuoteImportRows, fetchCurrentSupplierOptionsForOrder } from "../../infrastructure/api/quoteImportApi";
import { fetchCPriceMapForRows, getCPriceForRow } from "../../infrastructure/api/cPriceApi";
import { fetchPriceListSettings } from "../../infrastructure/api/priceListsApi";
import { resolveQuoteLine } from "../../infrastructure/api/quoteResolverApi";
import { fetchCloudQuoteDetail, fetchCloudQuotes } from "../../infrastructure/api/quotesApi";
import { fetchCloudBrands } from "../../infrastructure/api/brandsApi";
import { buildInventoryAvailabilityLookup, fetchInventoryAvailabilitySummary, inventoryAvailabilityLookupKey, type InventoryAvailabilitySummary } from "../../infrastructure/api/inventoryApi";
import { canonicalizeBrandName, canonicalizePriceBrandName, canonicalizePriceProductCode, matchesOriginalNumberSearch, normalizeBrandKey, normalizeBrandName, normalizePartCode, normalizeSearchText } from "../../domain/shared/normalize";
import { normalizeOrderQuantity, orderQuantityAdjustmentMessage } from "../../domain/shared/orderQuantityRules";
import { buildBrandResolutionLookup, resolveCanonicalBrandName } from "../../shared/brandResolver";
import { parseCsv } from "../../shared/csv";
import { downloadQuoteTemplate } from "../../shared/importTemplates";
import { consumeCatalogTransfer, PENDING_CATALOG_SALES_ITEM_KEY } from "../../shared/catalogTransfer";
import { buildInvoiceFromSalesOrder, buildLocalSalesOrder } from "../../shared/localOrders";
import { hydrateSalesOrderLines } from "../../shared/hydrateSalesOrderLines";
import { documentNumberError } from "../../shared/documentNumberError";
import { salesConfirmationError } from "../../shared/salesConfirmationError";
import { isMissingDocumentPrice } from "../../shared/salesOrderPriceCompleteness";
import { orderConcurrencyError } from "../../shared/orderConcurrencyError";
import { applySalesOrderCustomerPricing, isSalesOrderWorkCurrent, type SalesOrderPricingContext } from "../../shared/salesOrderCustomerPricing";
import { fetchPreservedSupplierConfirmationLines } from "../../shared/preservedSupplierConfirmation";
import { salesOrderTotals, multiplyMoney } from "../../../../../shared/order-money.mjs";
import { resyncSalesOrderWithCodeReferenceFallback, salesOrderResyncPriceSummary } from "../../shared/salesOrderCatalogSync";
import { buildXlsxBlobAsync, downloadBlob } from "../../shared/xlsx";
import { buildDocumentWorksheet } from "../../shared/documentExport";
import { buildSalesPurchaseAnalysis, loadSalesPurchaseAnalysisOffers } from "../../shared/salesOrderPurchaseAnalysis";
import { isSuperadminRole } from "../../shared/roles";
import { buildBusinessDocumentHtml, openBusinessDocumentPreview } from "../../shared/documentPrint";
import { buildEntityAlias } from "../../shared/entityAlias";
import { hasAmbiguousSku, selectExactOeCandidates, type SalesOrderOeCandidate } from "../../shared/salesOrderOeSelection";
import { Select } from "../components/common/Select";
import type { CompanyProfile } from "../../types/company";
import type { LocalCustomer } from "../../types/customers";
import type { CodeReferenceMatch } from "../../types/codeReferences";
import type { LocalSalesOrder } from "../../types/orders";
import type { QuoteBuilderLine } from "../../types/quoteBuilder";
import type { QuoteDetail, QuoteSummary } from "../../types/quotes";
import { Button } from "../components/common/Button";
import { useActionFeedback } from "../components/common/ActionFeedback";
import { DataTable } from "../components/common/DataTable";
import { DraggableSurface } from "../components/common/DraggableSurface";
import { Input } from "../components/common/Input";
import { BrandPill } from "../components/common/BrandPill";
import { useI18n } from "../../i18n/I18nProvider";
import { CompactFilterBar, PageHeader, PageShell } from "../components/common/VisualPrimitives";

type TranslateFn = (path: string, params?: Record<string, string | number>) => string;

type QuotesPageProps = {
  appRole?: string;
  selectedSalesOrderId?: string;
  onSelectedSalesOrderChange?: (salesOrderId: string) => void;
  selectedQuoteId?: string;
  onSelectedQuoteChange?: (quoteId: string) => void;
  salesOrdersNavTick?: number;
};

type QuoteImportRow = {
  code: string;
  brand: string;
  qty: number;
};

type PurchaseOrderSalesLinkSummary = {
  id: string;
  sales_order_id: string;
};

type InvoiceSalesLinkSummary = {
  id: string;
  sales_order_id: string;
  sales_order_ids: string[];
};

const SALES_ORDER_WORKSPACE_CACHE_KEY = "next-master-sales-order-workspace";
const SALES_ORDER_WORKSPACE_CACHE_WRITE_DELAY_MS = 250;
const SALES_ORDER_IMPORT_CHUNK_SIZE = 75;

type PersistedSalesOrderWorkspace = {
  salesOrdersView?: "list" | "detail";
  salesOrderFilter?: "all" | "draft" | "confirmed" | "purchased" | "invoiced";
  workbenchMode?: "existing" | "new";
  selectedLocalSalesOrderId?: string;
  selectedQuoteId?: string;
  salesOrderSourceSnapshot?: string;
  salesOrderSourceVersion?: string;
  builderStatus?: string;
  quoteNo?: string;
  customerName?: string;
  customerSelection?: string;
  manualCustomerName?: string;
  sellerCompany?: string;
  quoteDate?: string;
  currency?: string;
  quoteBrand?: string;
  quoteBrandSelection?: string;
  quoteQty?: string;
  customerType?: "A" | "B" | "C" | "Other";
  shippingCost?: string;
  discountAmount?: string;
  supplierMode?: string;
  sellerInfo?: string;
  buyerInfo?: string;
  deliveryTermSelection?: string;
  paymentTermsSelection?: string;
  deliveryTerm?: string;
  paymentTerms?: string;
  packingDetails?: string;
  quoteNotes?: string;
  quoteBuilderLines?: QuoteBuilderLine[];
  updatedAt?: string;
};

function readSalesOrderWorkspaceCache() {
  if (typeof window === "undefined") return null as PersistedSalesOrderWorkspace | null;
  try {
    const raw = window.localStorage.getItem(SALES_ORDER_WORKSPACE_CACHE_KEY);
    return raw ? (JSON.parse(raw) as PersistedSalesOrderWorkspace) : null;
  } catch {
    return null;
  }
}

function writeSalesOrderWorkspaceCache(cache: PersistedSalesOrderWorkspace | null) {
  if (typeof window === "undefined") return;
  try {
    if (!cache) {
      window.localStorage.removeItem(SALES_ORDER_WORKSPACE_CACHE_KEY);
      return;
    }
    window.localStorage.setItem(SALES_ORDER_WORKSPACE_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Best-effort cache only.
  }
}

function matchesSalesOrderSearch(order: LocalSalesOrder, search: string, brands: string[] = []) {
  const term = String(search || "").trim();
  if (!term) return true;

  const normalizedTerm = normalizeSearchText(term);
  const compactTerm = normalizePartCode(term);

  const scalarHaystacks = [
    order.sales_order_no,
    order.customer_name,
    order.seller_company,
    order.purchase_company,
    order.status,
    order.source_channel || "",
    ...brands,
    buildEntityAlias(order.customer_name),
    buildEntityAlias(order.seller_company),
    buildEntityAlias(order.purchase_company),
  ];

  if (
    scalarHaystacks.some(
      (value) =>
        normalizeSearchText(value).includes(normalizedTerm) ||
        String(value || "")
          .toLowerCase()
          .includes(term.toLowerCase()),
    )
  ) {
    return true;
  }

  if (compactTerm && normalizePartCode(order.sales_order_no).includes(compactTerm)) {
    return true;
  }

  return order.lines.some((line) => {
    const lineHaystacks = [
      line.requestedCode,
      line.resolvedCode,
      line.brand,
      line.description,
      line.oem_no,
      line.hs_code,
      line.origin,
      line.notes,
      line.supplier_name,
    ];
    return lineHaystacks.some(
      (value) =>
        normalizeSearchText(value).includes(normalizedTerm) ||
        matchesOriginalNumberSearch(String(value || ""), term) ||
        (compactTerm && normalizePartCode(String(value || "")).includes(compactTerm)),
    );
  });
}

function chunkRows<T>(rows: T[], size: number) {
  const batches: T[][] = [];
  for (let index = 0; index < rows.length; index += size) {
    batches.push(rows.slice(index, index + size));
  }
  return batches;
}

const DELIVERY_TERM_OPTIONS = [
  "EXW",
  "FCA",
  "FOB",
  "CFR",
  "CIF",
  "DAP",
  "DDP",
] as const;

const PAYMENT_TERM_OPTIONS = [
  "Cash in advance",
  "Due on receipt",
  "Net 7",
  "Net 15",
  "Net 30",
  "Net 45",
  "Net 60",
] as const;

const DEFAULT_QUOTE_WORKBENCH_COLUMNS = {
  origin: false,
  stock: true,
  supplierOption: true,
  supplier: false,
  buy: false,
  buyTotal: false,
  profit: false,
  margin: false,
  date: false,
};

function toTermSelection(value: string, options: readonly string[]) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return options.includes(trimmed) ? trimmed : "__manual__";
}

function nextLineId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function toNumber(value: number | null | undefined) {
  return Number(value ?? 0);
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

type ConfirmationPriceOption = {
  supplier_id?: string | null;
  supplier_name?: string | null;
  product_code?: string | null;
  buy_price?: number | string | null;
};

type ConfirmationPriceBatchRow = {
  request_index: number;
  has_published_scope: boolean;
  options: ConfirmationPriceOption[];
};

function confirmationSku(value: unknown) {
  return String(value || "").trim().replace(/\s+/g, "").toUpperCase();
}

async function assertCurrentPricesBeforeConfirmation(
  lines: QuoteBuilderLine[],
  customerType: "A" | "B" | "C" | "Other",
  marginA: number,
  marginB: number,
  currency: string,
  existingOrderId?: string,
  customerId: string | null = null,
  customerName = "",
) {
  if (customerType === "C") {
    throw new Error("The retired C price list cannot be used to confirm a sales order.");
  }
  const staleLine = (line: QuoteBuilderLine) =>
    new Error(`Current supplier or customer price changed for ${line.brand} ${line.resolvedCode || line.requestedCode}. Refresh this line before confirming the sales order.`);
  const preservedSupplierLines = await fetchPreservedSupplierConfirmationLines(
    { orderId: existingOrderId, lines, currency, customerType, customerId, customerName },
    (request) => callAppRpc<unknown>("cloud_sales_order_preserved_supplier_lines", request),
  );

  for (let offset = 0; offset < lines.length; offset += 25) {
    const batch = lines.slice(offset, offset + 25);
    const response = await callAppRpc<ConfirmationPriceBatchRow[]>("cloud_current_supplier_price_options_batch", {
      input_requests: batch.map((line) => ({
        code: String(line.resolvedCode || line.requestedCode || "").trim(),
        brand: String(line.brand || "").trim(),
        quantity: line.qty,
      })),
    });
    if (!Array.isArray(response) || response.length !== batch.length) {
      throw new Error("Current supplier prices could not be verified. Retry before confirming the sales order.");
    }

    const results = new Map<number, ConfirmationPriceBatchRow>();
    for (const row of response) {
      if (!Number.isInteger(row?.request_index) || row.request_index < 0 || row.request_index >= batch.length
        || results.has(row.request_index) || !Array.isArray(row.options)
        || typeof row.has_published_scope !== "boolean") {
        throw new Error("Current supplier prices could not be verified. Retry before confirming the sales order.");
      }
      results.set(row.request_index, row);
    }

    batch.forEach((line, index) => {
      if (preservedSupplierLines.has(offset + index)) return;
      const result = results.get(index);
      if (!result) throw staleLine(line);
      // Older brands still use the established quote workflow until a
      // supplier release is published for their brand.
      if (!result.has_published_scope) return;
      if (currency.trim().toUpperCase() !== "EUR") {
        throw new Error("Published supplier prices are in EUR. Convert the order currency before confirming it.");
      }
      const sku = confirmationSku(line.resolvedCode || line.requestedCode);
      const currentOptions = result.options.filter((option) => confirmationSku(option.product_code) === sku);
      const selectedStoredOption = line.supplierOptions.find((option, optionIndex) =>
        `${option.supplier_name}-${optionIndex}` === line.selectedSupplierKey) || line.supplierOptions[0] || null;
      const selectedSupplierId = String(selectedStoredOption?.supplier_id || "").trim();
      const selectedSupplierName = String(line.supplier_name || selectedStoredOption?.supplier_name || "").trim().toLowerCase();
      const matchingOptions = selectedSupplierId
        ? currentOptions.filter((option) => String(option.supplier_id || "") === selectedSupplierId)
        : currentOptions.filter((option) => String(option.supplier_name || "").trim().toLowerCase() === selectedSupplierName);
      if (!sku || !selectedSupplierName || matchingOptions.length !== 1) throw staleLine(line);

      const current = matchingOptions[0];
      const currentBuy = Number(current.buy_price);
      const storedBuy = Number(line.buy_price);
      const storedSell = Number(line.sell_price);
      if (!Number.isFinite(currentBuy) || currentBuy <= 0 || !Number.isFinite(storedBuy) || storedBuy <= 0
        || !Number.isFinite(storedSell) || storedSell <= 0
        || Math.abs(currentBuy - storedBuy) > 0.000001
        || String(current.supplier_name || "").trim().toLowerCase() !== selectedSupplierName) {
        throw staleLine(line);
      }
      if (!line.manual_sell_price && !line.supplier_override_keep_sell_price) {
        const expectedSell = markupMoney(currentBuy, customerType === "B" ? marginB : marginA);
        if (roundMoney(storedSell) !== expectedSell) throw staleLine(line);
      }
    });
  }
}

function shouldUseCPriceForCustomer(customerType: "A" | "B" | "C" | "Other") {
  return customerType === "C";
}

function compactWarningText(value: string | null | undefined) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function isDraftPortalAlert(order: Pick<LocalSalesOrder, "source_channel" | "portal_submitted_at" | "portal_seen_at" | "status">, purchaseOrderCount = 0, invoiceCount = 0) {
  return (
    order.source_channel === "portal" &&
    Boolean(order.portal_submitted_at) &&
    !order.portal_seen_at &&
    String(order.status || "").toLowerCase() === "draft" &&
    purchaseOrderCount === 0 &&
    invoiceCount === 0
  );
}

function hasPortalCustomerMessage(order: Pick<LocalSalesOrder, "source_channel" | "notes">) {
  return order.source_channel === "portal" && Boolean(String(order.notes || "").trim());
}

function buildSalesOrderPrintAlerts(line: QuoteBuilderLine) {
  const alerts: Array<{ text: string; tone?: "warning" | "danger" | "muted" }> = [];
  const codeWarning = compactWarningText(line.codeChangeWarning);
  const lifecycleWarning = compactWarningText(line.lifecycle_warning);
  if (codeWarning) {
    alerts.push({ text: codeWarning, tone: "warning" });
  }
  if (line.lifecycle_status === "discontinued") {
    alerts.push({
      text: lifecycleWarning || `Discontinued item: ${line.resolvedCode || line.requestedCode}.`,
      tone: "danger",
    });
  } else if (lifecycleWarning && lifecycleWarning !== codeWarning) {
    alerts.push({ text: lifecycleWarning, tone: "muted" });
  }
  return alerts;
}

function formatMoney(value: number | null | undefined, currency = "EUR") {
  const numeric = Number(value ?? 0);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numeric);
}

function formatDate(value: string | null | undefined) {
  if (!value) return "-";
  return value.slice(0, 10);
}

function parseQuoteImportRows(text: string) {
  const rows = parseCsv(text);
  if (!rows.length) return [] as QuoteImportRow[];

  const normalizeHeader = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const firstRow = rows[0].map(normalizeHeader);
  const hasStandardQuoteHeader =
    (firstRow.includes("part_no") || firstRow.includes("part_code")) &&
    firstRow.includes("brand") &&
    (firstRow.includes("qty") || firstRow.includes("quantity"));
  const hasHeader = firstRow.some((value) => ["part_no", "part_code", "product_code", "code", "item_code", "qty", "quantity", "brand"].includes(value));
  const body = hasHeader ? rows.slice(1) : rows;

  return body
    .map((row) => {
      const byHeader = (names: string[]) => {
        if (!hasHeader) return "";
        const index = firstRow.findIndex((header) => names.includes(header));
        return index >= 0 ? String(row[index] ?? "").trim() : "";
      };

      const code = hasHeader
        ? byHeader(hasStandardQuoteHeader ? ["part_no", "part_code"] : ["part_no", "part_code", "product_code", "item_code", "code", "partno"])
        : String(row[0] ?? "").trim();
      const brand = hasHeader ? byHeader(["brand"]) : String(row[1] ?? "").trim();
      const qtyText = hasHeader ? byHeader(hasStandardQuoteHeader ? ["qty", "quantity"] : ["qty", "quantity"]) : String(row[2] ?? "1").trim();
      const qty = Math.max(1, Number(String(qtyText).replace(",", ".")) || 1);
      return {
        code,
        brand,
        qty,
      };
    })
    .filter((row) => row.code);
}

function buildCustomerAddressBlock(customer: LocalCustomer | null, fallbackName: string, includeEmail = true) {
  if (!customer) return fallbackName || "-";
  const displayName = customer.company_name || customer.display_name || `${customer.first_name} ${customer.last_name}`.trim() || fallbackName || "-";
  return [displayName, customer.billing_address || "", customer.company_id ? `Company ID ${customer.company_id}` : "", customer.work_phone ? `Phone: ${customer.work_phone}` : "", includeEmail ? customer.email || "" : ""]
    .filter(Boolean)
    .join("\n");
}

function buildCustomerShippingBlock(customer: LocalCustomer | null, fallbackName: string, includeEmail = true) {
  if (!customer) return fallbackName || "-";
  const displayName = customer.company_name || customer.display_name || `${customer.first_name} ${customer.last_name}`.trim() || fallbackName || "-";
  return [displayName, customer.shipping_address || customer.billing_address || "", customer.company_id ? `Company ID ${customer.company_id}` : "", customer.mobile_phone ? `Phone: ${customer.mobile_phone}` : customer.work_phone ? `Phone: ${customer.work_phone}` : "", includeEmail ? customer.email || "" : ""]
    .filter(Boolean)
    .join("\n");
}

function getSelectedBrandValue(brandSelection: string, manualBrand: string) {
  if (brandSelection === "__manual__") return manualBrand.trim();
  return brandSelection.trim();
}

function inferBrandFromFilename(fileName: string, brands: Array<{ value: string; label: string }>) {
  const lower = fileName.trim().toLowerCase();
  if (!lower) return "";
  const matches = brands.filter((brand) => brand.value && lower.includes(brand.value.trim().toLowerCase()));
  return matches.length === 1 ? matches[0].value : "";
}

function buildBrandLookup(brands: Array<{ value: string; label: string }>) {
  return buildBrandResolutionLookup(brands);
}

async function getActiveBrandOptions(currentBrandOptions: Array<{ value: string; label: string }>) {
  if (currentBrandOptions.length) return currentBrandOptions;
  const rows = await fetchCloudBrands();
  return rows.map((item) => ({ value: item.name, label: item.name }));
}

function buildPendingImportLine(row: QuoteImportRow): QuoteBuilderLine {
  return {
    lineId: nextLineId(),
    requestedCode: row.code,
    resolvedCode: row.code,
    brand: row.brand,
    description: "",
    qty: row.qty,
    oem_no: "",
    hs_code: "",
    origin: "",
    weight_kg: null,
    supplier_name: "",
    buy_price: null,
    sell_price: null,
    c_sell_price: null,
    manual_sell_price: false,
    price_date: "",
    notes: "Resolving prices...",
    found: false,
    codeChanged: false,
    codeChangeWarning: "",
    supplierOptions: [],
    selectedSupplierKey: "",
  };
}

function lineMetadataKey(brand: string, productCode: string) {
  return `${normalizeBrandKey(brand)}::${normalizePartCode(productCode)}`;
}

function applyCatalogMetadata(line: QuoteBuilderLine, metadataMap: Map<string, {
  product_code: string;
  description: string;
  oem_no: string;
  hs_code: string;
  origin: string;
  weight_kg: number | null;
  lifecycle_status?: "active" | "discontinued" | null;
  lifecycle_note?: string | null;
}>) {
  const metadata = metadataMap.get(lineMetadataKey(line.brand || "", line.resolvedCode || line.requestedCode));
  if (!metadata) return line;
  return {
    ...line,
    brand: canonicalizeBrandName(line.brand || "") || line.brand,
    resolvedCode: metadata.product_code || line.resolvedCode,
    description: metadata.description || line.description,
    oem_no: metadata.oem_no || line.oem_no,
    hs_code: metadata.hs_code || line.hs_code,
    origin: metadata.origin || line.origin,
    weight_kg: metadata.weight_kg ?? line.weight_kg,
    lifecycle_status: metadata.lifecycle_status ?? line.lifecycle_status ?? "active",
    lifecycle_note: metadata.lifecycle_note ?? line.lifecycle_note ?? null,
    lifecycle_warning:
      metadata.lifecycle_status === "discontinued"
        ? `Production ended for ${metadata.product_code || line.resolvedCode || line.requestedCode}.${metadata.lifecycle_note ? ` ${metadata.lifecycle_note}` : ""}`
        : line.lifecycle_warning ?? null,
  };
}

function formatAvailabilityQty(value: number) {
  return Number.isInteger(value) ? String(value) : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function renderLifecycleBadge(t: TranslateFn, row: Pick<QuoteBuilderLine, "lifecycle_status" | "lifecycle_warning">) {
  if (row.lifecycle_status !== "discontinued") return null;
  return (
    <div>
      <span className="mark-badge mark-badge--danger">{t("sales.warnings.discontinued")}</span>
      {row.lifecycle_warning ? <div className="warning-text">{row.lifecycle_warning}</div> : null}
    </div>
  );
}

function findInventoryAvailability(
  lookup: Map<string, InventoryAvailabilitySummary>,
  brand: string,
  ...codes: Array<string | null | undefined>
) {
  for (const code of codes) {
    const normalized = normalizePartCode(code || "");
    if (!normalized) continue;
    const match = lookup.get(inventoryAvailabilityLookupKey(brand, normalized));
    if (match) return match;
  }
  return null;
}

function renderInventoryAvailabilityBadge(
  t: TranslateFn,
  lookup: Map<string, InventoryAvailabilitySummary>,
  input: {
    brand: string;
    qty: number;
    resolvedCode?: string | null;
    requestedCode?: string | null;
  },
) {
  const availability = findInventoryAvailability(lookup, input.brand, input.resolvedCode, input.requestedCode);
  if (!availability || availability.available_qty <= 0) {
    return <span className="mark-badge mark-badge--danger">{t("sales.warnings.noStock")}</span>;
  }
  if (availability.available_qty >= input.qty) {
    return (
      <span
        className="mark-badge mark-badge--success"
        title={t("sales.warnings.availableAcrossWarehouses", {
          qty: formatAvailabilityQty(availability.available_qty),
          count: availability.warehouse_count,
        })}
      >
        {t("sales.warnings.available", { qty: formatAvailabilityQty(availability.available_qty) })}
      </span>
    );
  }
  return (
    <span
      className="mark-badge mark-badge--accent"
      title={t("sales.warnings.availableAcrossWarehouses", {
        qty: formatAvailabilityQty(availability.available_qty),
        count: availability.warehouse_count,
      })}
    >
      {t("sales.warnings.short", { qty: formatAvailabilityQty(Math.max(0, input.qty - availability.available_qty)) })}
    </span>
  );
}

function mergeCatalogLineIntoSalesDraft(currentLines: QuoteBuilderLine[], nextLine: QuoteBuilderLine) {
  const nextKey = lineMetadataKey(nextLine.brand || "", nextLine.resolvedCode || nextLine.requestedCode);
  const existingIndex = currentLines.findIndex((line) => lineMetadataKey(line.brand || "", line.resolvedCode || line.requestedCode) === nextKey);
  if (existingIndex < 0) return [nextLine, ...currentLines];
  return currentLines.map((line, index) =>
    index !== existingIndex
      ? line
      : {
          ...line,
          qty: line.qty + nextLine.qty,
          description: line.description || nextLine.description,
          oem_no: line.oem_no || nextLine.oem_no,
          hs_code: line.hs_code || nextLine.hs_code,
          origin: line.origin || nextLine.origin,
          weight_kg: line.weight_kg ?? nextLine.weight_kg,
          lifecycle_status: nextLine.lifecycle_status ?? line.lifecycle_status,
          lifecycle_note: line.lifecycle_note ?? nextLine.lifecycle_note,
          has_product_conflict: nextLine.has_product_conflict ?? line.has_product_conflict,
          product_conflict_fields: nextLine.product_conflict_fields?.length
            ? nextLine.product_conflict_fields
            : line.product_conflict_fields,
        },
  );
}

function getQuoteBuilderLineIssues(t: TranslateFn, line: QuoteBuilderLine) {
  const issues: string[] = [];
  if (line.has_product_conflict) {
    issues.push(t("sales.warnings.productDataConflict"));
  }
  if (line.codeChanged) issues.push(t("sales.warnings.replacement"));
  if (line.lifecycle_status === "discontinued") issues.push(t("sales.warnings.discontinued"));
  if (!line.found) issues.push(t("sales.warnings.notMatched"));
  if (!line.description?.trim()) issues.push(t("sales.warnings.missingDescription"));
  if (isMissingDocumentPrice(line.buy_price)) issues.push(t("sales.warnings.missingBuyPrice"));
  if (isMissingDocumentPrice(line.sell_price) || toNumber(line.sell_price) <= 0) {
    issues.push(t("sales.warnings.missingSellPrice"));
  }
  if(line.price_sync_issue)issues.push(t(line.price_sync_issue==='PRICE_NOT_AVAILABLE'?'sales.warnings.currentPriceUnavailable':'sales.warnings.priceLookupFailed'));
  if (line.quantity_adjustment_note) issues.push(line.quantity_adjustment_note);
  return issues;
}

function isVerifiedNewSupplierPrice(
  resolved: { found?: boolean; product_code?: string | null; brand?: string | null; supplier_id?: string | null; supplier_name?: string | null; buy_price?: number | null } | undefined,
  option: QuoteBuilderLine["supplierOptions"][number] | undefined,
  input: { code: string; brand: string; quantity: number; buyPrice: number | null; supplierName: string },
) {
  if (!resolved?.found || !option?.supplier_id || !option.supplier_name || !input.supplierName
      || !Number.isInteger(input.quantity) || input.quantity < 1 || input.buyPrice == null || option.buy_price == null || resolved.buy_price == null
      || !Number.isFinite(Number(input.buyPrice)) || Number(input.buyPrice) <= 0
      || Number(option.buy_price) !== Number(input.buyPrice) || Number(resolved.buy_price) !== Number(input.buyPrice)
      || (resolved.supplier_id && resolved.supplier_id !== option.supplier_id)
      || String(resolved.supplier_name || "").trim().toLowerCase() !== input.supplierName.trim().toLowerCase()
      || option.supplier_name.trim().toLowerCase() !== input.supplierName.trim().toLowerCase()
      || !resolved.product_code || !resolved.brand) return false;
  const inputBrand = canonicalizePriceBrandName(input.brand, input.code);
  if (!inputBrand || normalizeBrandKey(inputBrand) !== normalizeBrandKey(canonicalizePriceBrandName(resolved.brand, resolved.product_code))) return false;
  if (canonicalizePriceProductCode(input.code, inputBrand) !== canonicalizePriceProductCode(resolved.product_code, inputBrand)) return false;
  if (normalizeOrderQuantity(input.quantity, option).adjusted) return false;
  return option.applied_min_quantity == null || (Number.isInteger(option.applied_min_quantity)
    && option.applied_min_quantity > 0 && option.applied_min_quantity <= input.quantity);
}

function mapDetailLineToBuilderLine(
  t: TranslateFn,
  line: QuoteDetail["lines"][number],
  currencyType: "A" | "B" | "C" | "Other",
  fallbackResolved?: {
    found?: boolean;
    product_code?: string | null;
    brand?: string | null;
    supplier_id?: string | null;
    supplier_name?: string | null;
    buy_price?: number | null;
    sell_price?: number | null;
    price_date?: string | null;
    notes?: string | null;
  },
  supplierOptionsInput?: QuoteBuilderLine["supplierOptions"],
): QuoteBuilderLine {
  const buyPrice = line.buy_price ?? fallbackResolved?.buy_price ?? null;
  const baseSell = line.sell_price ?? fallbackResolved?.sell_price ?? null;
  const cSell = line.c_sell_price ?? null;
  const sellPrice = shouldUseCPriceForCustomer(currencyType) ? cSell ?? baseSell : baseSell;
  const supplierName = line.supplier_name || fallbackResolved?.supplier_name || "";
  const option =
    supplierOptionsInput?.[0] ||
    {
      supplier_name: supplierName || "Unassigned Supplier",
      buy_price: buyPrice,
      sell_price: sellPrice,
      price_date: line.price_date || fallbackResolved?.price_date || null,
      notes: line.notes || fallbackResolved?.notes || null,
    };
  const supplierOptions =
    supplierOptionsInput && supplierOptionsInput.length
      ? supplierOptionsInput
      : [
          {
            supplier_name: option.supplier_name || "Unassigned Supplier",
            buy_price: option.buy_price ?? buyPrice,
            sell_price: option.sell_price ?? sellPrice,
            price_date: option.price_date || line.price_date || fallbackResolved?.price_date || null,
            notes: option.notes || line.notes || fallbackResolved?.notes || null,
          },
        ];
  const quantityRule = supplierOptions[0] || option;
  const quantityAdjustment = normalizeOrderQuantity(Number(line.qty || 1), quantityRule);
  const priceVerified = !quantityAdjustment.adjusted && isVerifiedNewSupplierPrice(fallbackResolved, supplierOptionsInput?.[0], {
    code: line.product_code || "", brand: line.brand_text || "", quantity: Number(line.qty || 1),
    buyPrice, supplierName,
  });

  return {
    lineId: String(line.id || nextLineId()),
    requestedCode: line.old_code || line.product_code || "",
    resolvedCode: line.product_code || "",
    brand: line.brand_text || "",
    description: line.description || "",
    qty: quantityAdjustment.corrected,
    requested_qty: quantityAdjustment.adjusted ? quantityAdjustment.requested : null,
    moq: quantityRule.moq ?? null,
    order_multiple: quantityRule.order_multiple ?? null,
    quantity_adjusted: quantityAdjustment.adjusted,
    quantity_adjustment_note: orderQuantityAdjustmentMessage(quantityAdjustment, (key, params) => t(key, params)),
    oem_no: line.oem_no || "",
    hs_code: line.hs_code || "",
    origin: line.origin || "",
    weight_kg: line.weight_kg ?? null,
    supplier_name: supplierName,
    buy_price: buyPrice,
    sell_price: sellPrice,
    c_sell_price: cSell,
    manual_sell_price: Boolean((line as QuoteBuilderLine & { manual_sell_price?: boolean }).manual_sell_price),
    price_date: line.price_date || fallbackResolved?.price_date || "",
    notes: line.notes || fallbackResolved?.notes || "",
    found: true,
    codeChanged: Boolean(
      String(line.old_code || "").trim() &&
        normalizePartCode(String(line.old_code || "")) !== normalizePartCode(String(line.product_code || ""))
    ),
    codeChangeWarning:
      String(line.old_code || "").trim() &&
      normalizePartCode(String(line.old_code || "")) !== normalizePartCode(String(line.product_code || ""))
        ? t("sales.warnings.changedCode", {
            oldCode: String(line.old_code || "").trim(),
            newCode: String(line.product_code || "").trim(),
          })
        : "",
    has_product_conflict: Boolean(line.has_product_conflict),
    product_conflict_fields: Array.isArray(line.product_conflict_fields) ? line.product_conflict_fields : [],
    supplierOptions,
    selectedSupplierKey: `${option.supplier_name}-0`,
    ...(priceVerified ? { purchase_qty_recheck_required: false, supplier_options_qty: quantityAdjustment.corrected } : {}),
  };
}

function buildDraftQuoteHtml(input: {
  company: CompanyProfile;
  customer?: LocalCustomer | null;
  quoteNo: string;
  quoteDate: string;
  customerName: string;
  contractNr: string;
  currency: string;
  deliveryTerm: string;
  paymentTerms: string;
  notes: string;
  subtotal: number;
  discount: number;
  shipping: number;
  totalAmount: number;
  lines: QuoteBuilderLine[];
}) {
  const currency = input.currency || "EUR";
  const billingBlock = buildCustomerAddressBlock(input.customer || null, input.customerName, false);
  const shippingBlock = buildCustomerShippingBlock(input.customer || null, input.customerName, false);
  const showShipping = Boolean(input.customer?.shipping_address?.trim()) && shippingBlock !== billingBlock;
  const totalQty = input.lines.reduce((sum, line) => sum + line.qty, 0);
  const totalWeight = roundMoney(input.lines.reduce((sum, line) => sum + (Number(line.weight_kg ?? 0) || 0) * line.qty, 0));
  return buildBusinessDocumentHtml({
    docType: "Sales Order",
    docNo: input.quoteNo || "-",
    company: {
      companyName: input.company.companyName || "",
      address: input.company.address || "",
      bankDetails: input.company.bankDetails || "",
      taxNumber: input.company.taxNumber || "",
      logoDataUrl: input.company.logoDataUrl || "",
    },
    party: {
      title: "Bill To",
      details: billingBlock,
      shippingTitle: showShipping ? "Shipping Address" : undefined,
      shippingDetails: showShipping ? shippingBlock : undefined,
    },
    meta: [
      { label: "Sales Order Date", value: input.quoteDate || "-" },
      { label: "Terms", value: input.paymentTerms || "-" },
      { label: "Delivery Term", value: input.deliveryTerm || "-" },
      { label: "Contract Nr", value: input.contractNr || "-" },
    ],
    lines: input.lines.map((line) => {
      const sellUnit = toNumber(line.sell_price);
      const total = multiplyMoney(sellUnit, line.qty);
      return {
        code: line.resolvedCode,
        oldCode: line.codeChanged ? line.requestedCode : "",
        description: line.description || "",
        origin: line.origin || "",
        brand: line.brand || "",
        orderNo: input.quoteNo || "-",
        weight: line.weight_kg == null ? "" : String(line.weight_kg),
        gtip: line.hs_code || "",
        alerts: buildSalesOrderPrintAlerts(line),
        qty: line.qty,
        unitPrice: sellUnit,
        amount: total,
      };
    }),
    totals: {
      currency,
      subtotal: input.subtotal,
      discount: input.discount,
      shipping: input.shipping,
      total: input.totalAmount,
    },
    notes: input.notes,
    totalQty,
    totalWeight,
  });
}

export function QuotesPage({
  appRole = "",
  selectedSalesOrderId: externalSelectedSalesOrderId = "",
  onSelectedSalesOrderChange,
  selectedQuoteId: externalSelectedQuoteId = "",
  onSelectedQuoteChange,
  salesOrdersNavTick = 0,
}: QuotesPageProps) {
  const actionFeedback = useActionFeedback();
  const { t, locale } = useI18n();
  const initialWorkspaceCache = typeof window === "undefined" ? null : readSalesOrderWorkspaceCache();
  const initialCachedQuoteId =
    initialWorkspaceCache?.workbenchMode === "new" && !initialWorkspaceCache?.selectedLocalSalesOrderId
      ? initialWorkspaceCache?.selectedQuoteId || ""
      : "";
  const importRef = useRef<HTMLInputElement | null>(null);
  const workspaceCacheWriteTimeoutRef = useRef<number | null>(null);
  const workspaceCacheSnapshotRef = useRef<PersistedSalesOrderWorkspace | null>(initialWorkspaceCache);
  const [search, setSearch] = useState("");
  const [salesOrdersView, setSalesOrdersView] = useState<"list" | "detail">(
    externalSelectedQuoteId || externalSelectedSalesOrderId ? "detail" : initialWorkspaceCache?.salesOrdersView || "list",
  );
  const [salesOrderFilter, setSalesOrderFilter] = useState<"all" | "draft" | "confirmed" | "purchased" | "invoiced">(initialWorkspaceCache?.salesOrderFilter || "all");
  const [quotes, setQuotes] = useState<QuoteSummary[]>([]);
  const [localSalesOrders, setLocalSalesOrders] = useState<LocalSalesOrder[]>([]);
  const [localSalesOrdersLoaded, setLocalSalesOrdersLoaded] = useState(false);
  // Requests started before a confirmed delete can return an old list later.
  // Keep those responses from resurrecting a deleted row in this workspace.
  const deletedSalesOrderIdsRef = useRef(new Set<string>());
  const deletingSalesOrdersRef = useRef(false);
  const cachedSalesOrderRestoreId = initialWorkspaceCache?.salesOrdersView === "detail" &&
    !initialWorkspaceCache.quoteBuilderLines?.length ? initialWorkspaceCache.selectedLocalSalesOrderId || "" : "";
  const cachedSalesOrderRestoreRef = useRef(cachedSalesOrderRestoreId);
  const salesOrderLoadGenerationRef = useRef(0);
  const importOperationRef = useRef(0);
  const resolveOperationRef = useRef(0);
  const resyncOperationRef = useRef(0);
  const catalogTransferOperationRef = useRef(0);
  const importingLinesRef = useRef(false);
  const resolvingLineRef = useRef(false);
  const catalogTransferInFlightRef = useRef(false);
  const handledSalesOrdersNavTickRef = useRef(0);
  const pendingSalesOrderLoadIdRef = useRef("");
  const failedSalesOrderLoadIdRef = useRef("");
  const loadedSalesOrderIdRef = useRef("");
  const [openingSalesOrderId, setOpeningSalesOrderId] = useState(externalSelectedSalesOrderId || cachedSalesOrderRestoreId);
  const [savedPurchaseOrders, setSavedPurchaseOrders] = useState<PurchaseOrderSalesLinkSummary[]>([]);
  const [savedInvoices, setSavedInvoices] = useState<InvoiceSalesLinkSummary[]>([]);
  const [salesOrderBrandsById, setSalesOrderBrandsById] = useState<Record<string, string[]>>({});
  const [selectedLocalSalesOrderId, setSelectedLocalSalesOrderId] = useState(initialWorkspaceCache?.selectedLocalSalesOrderId || "");
  const [selectedLocalSalesOrderIds, setSelectedLocalSalesOrderIds] = useState<string[]>([]);
  const [salesOrderActionsOpen, setSalesOrderActionsOpen] = useState(false);
  const [workbenchMode, setWorkbenchMode] = useState<"existing" | "new">(initialWorkspaceCache?.workbenchMode || "existing");
  const workbenchModeRef = useRef(workbenchMode);
  workbenchModeRef.current = workbenchMode;
  const [salesOrderSourceSnapshot, setSalesOrderSourceSnapshot] = useState(initialWorkspaceCache?.salesOrderSourceSnapshot || "");
  const [salesOrderSourceVersion, setSalesOrderSourceVersion] = useState(initialWorkspaceCache?.salesOrderSourceVersion || "");
  const [selectedQuoteId, setSelectedQuoteId] = useState(externalSelectedQuoteId || initialCachedQuoteId);
  const [detail, setDetail] = useState<QuoteDetail>({ quote: null, lines: [] });
  const [loadingQuotes, setLoadingQuotes] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState("");
  const [pdfView, setPdfView] = useState(false);
  const [quoteLinePreview, setQuoteLinePreview] = useState<QuoteBuilderLine | null>(null);

  const [quoteCode, setQuoteCode] = useState("");
  const [oeCandidates, setOeCandidates] = useState<SalesOrderOeCandidate[]>([]);
  const [oeSearchMessage, setOeSearchMessage] = useState("");
  const [searchingOe, setSearchingOe] = useState(false);
  const oeSearchGenerationRef = useRef(0);
  const [quoteBrand, setQuoteBrand] = useState(initialWorkspaceCache?.quoteBrand || "");
  const [quoteBrandSelection, setQuoteBrandSelection] = useState(initialWorkspaceCache?.quoteBrandSelection || "");
  const [quoteQty, setQuoteQty] = useState(initialWorkspaceCache?.quoteQty || "1");
  const [brandOptions, setBrandOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [customerType, setCustomerType] = useState<"A" | "B" | "C" | "Other">(initialWorkspaceCache?.customerType || "A");
  const [marginA, setMarginA] = useState(10);
  const [marginB, setMarginB] = useState(15);
  const [quoteBuilderLines, setQuoteBuilderLines] = useState<QuoteBuilderLine[]>(initialWorkspaceCache?.quoteBuilderLines || []);
  const quoteBuilderLinesRef = useRef(quoteBuilderLines);
  quoteBuilderLinesRef.current = quoteBuilderLines;
  const [wahlerQuantityEdits, setWahlerQuantityEdits] = useState<Record<string, number>>({});
  const [refreshingSupplierLines, setRefreshingSupplierLines] = useState<Record<string, boolean>>({});
  const refreshingSupplierLinesRef = useRef(new Map<string, symbol>());
  const [bulkSupplierId, setBulkSupplierId] = useState("");
  const wahlerQuantityRequests = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [customers, setCustomers] = useState<LocalCustomer[]>([]);
  const [companyProfiles, setCompanyProfiles] = useState<CompanyProfile[]>([]);
  const [builderStatus, setBuilderStatus] = useState(initialWorkspaceCache?.builderStatus || "");
  const [resolvingLine, setResolvingLine] = useState(false);
  const [importingLines, setImportingLines] = useState(false);
  const [catalogTransferRunning, setCatalogTransferRunning] = useState(false);
  function invalidateSalesOrderAsyncWork() {
    if (importingLinesRef.current || resolvingLineRef.current || resyncingCatalogRef.current || catalogTransferInFlightRef.current) actionFeedback.clear();
    salesOrderLoadGenerationRef.current++;
    importOperationRef.current++;
    resolveOperationRef.current++;
    resyncOperationRef.current++;
    catalogTransferOperationRef.current++;
    importingLinesRef.current = false;
    resolvingLineRef.current = false;
    catalogTransferInFlightRef.current = false;
    resyncingCatalogRef.current = false;
    setImportingLines(false);
    refreshingSupplierLinesRef.current.clear();
    setRefreshingSupplierLines({});
    setResolvingLine(false);
    setCatalogTransferRunning(false);
    setResyncingCatalog(false);
    setLoadingDetail(false);
    if (importRef.current) importRef.current.value = "";
    return salesOrderLoadGenerationRef.current;
  }
  const [exportingXlsx, setExportingXlsx] = useState(false);
  const [exportingPurchaseAnalysis, setExportingPurchaseAnalysis] = useState(false);
  const [printingDraft, setPrintingDraft] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [confirmingOrder, setConfirmingOrder] = useState(false);
  const confirmationAttemptRef = useRef<{ fingerprint: string; order: LocalSalesOrder; decisionId: string } | null>(null);
  const [showProductConflictReview, setShowProductConflictReview] = useState(false);
  const [resyncingCatalog, setResyncingCatalog] = useState(false);
  const resyncingCatalogRef = useRef(false);
  const [resyncOnlyFillBlanks, setResyncOnlyFillBlanks] = useState(true);
  const [resyncKeepPrices, setResyncKeepPrices] = useState(true);
  const [invoicePromptOpen, setInvoicePromptOpen] = useState(false);
  const [pendingConfirmedOrder, setPendingConfirmedOrder] = useState<LocalSalesOrder | null>(null);
  const [creatingInvoice, setCreatingInvoice] = useState(false);
  const [inventoryAvailabilityRows, setInventoryAvailabilityRows] = useState<InventoryAvailabilitySummary[]>([]);
  const pendingCatalogSalesHandledRef = useRef(false);

  const [quoteNo, setQuoteNo] = useState(initialWorkspaceCache?.quoteNo || "");
  const [customerName, setCustomerName] = useState(initialWorkspaceCache?.customerName || "");
  const [customerSelection, setCustomerSelection] = useState(initialWorkspaceCache?.customerSelection || "");
  const [manualCustomerName, setManualCustomerName] = useState(initialWorkspaceCache?.manualCustomerName || "");
  const [sellerCompany, setSellerCompany] = useState(initialWorkspaceCache?.sellerCompany || "");
  const [quoteDate, setQuoteDate] = useState(initialWorkspaceCache?.quoteDate || new Date().toISOString().slice(0, 10));
  const [currency, setCurrency] = useState(initialWorkspaceCache?.currency || "EUR");
  const [shippingCost, setShippingCost] = useState(initialWorkspaceCache?.shippingCost || "0");
  const [discountAmount, setDiscountAmount] = useState(initialWorkspaceCache?.discountAmount || "0");
  const [supplierMode, setSupplierMode] = useState(initialWorkspaceCache?.supplierMode || "Best price");
  const [sellerInfo, setSellerInfo] = useState(initialWorkspaceCache?.sellerInfo || "");
  const [buyerInfo, setBuyerInfo] = useState(initialWorkspaceCache?.buyerInfo || "");
  const [deliveryTermSelection, setDeliveryTermSelection] = useState(initialWorkspaceCache?.deliveryTermSelection || "");
  const [paymentTermsSelection, setPaymentTermsSelection] = useState(initialWorkspaceCache?.paymentTermsSelection || "");
  const [deliveryTerm, setDeliveryTerm] = useState(initialWorkspaceCache?.deliveryTerm || "");
  const [paymentTerms, setPaymentTerms] = useState(initialWorkspaceCache?.paymentTerms || "");
  const [packingDetails, setPackingDetails] = useState(initialWorkspaceCache?.packingDetails || "");
  const [quoteNotes, setQuoteNotes] = useState(initialWorkspaceCache?.quoteNotes || "");

  const selectedCustomerProfile = useMemo(() => {
    const customerLabel = customerSelection === "__manual__" ? manualCustomerName : customerSelection;
    return customers.find((customer) => customer.id === customerLabel) ||
      (customerLabel ? findCustomerByNameInList(customers, customerLabel) : null);
  }, [customers, customerSelection, manualCustomerName]);
  // A typed name is not an authoritative account/price profile.
  const hasCustomerPricingProfile = Boolean(selectedCustomerProfile?.id && customerSelection === selectedCustomerProfile.id);
  const resolvedCustomerName = useMemo(() => {
    if (customerSelection === "__manual__") return manualCustomerName.trim();
    return (
      String(selectedCustomerProfile?.display_name || "").trim() ||
      String(selectedCustomerProfile?.company_name || "").trim() ||
      customerSelection.trim() ||
      customerName.trim()
    );
  }, [customerName, customerSelection, manualCustomerName, selectedCustomerProfile]);
  const customerMarginOverride = selectedCustomerProfile?.price_list_margin_percent ?? null;
  const effectiveCustomerType = hasCustomerPricingProfile ? selectedCustomerProfile?.price_list_type || customerType : customerType;
  const shouldUseCPricePricing = shouldUseCPriceForCustomer(effectiveCustomerType);
  const effectiveMarginA =
    (effectiveCustomerType === "A" || effectiveCustomerType === "Other") && customerMarginOverride != null ? customerMarginOverride : marginA;
  const effectiveMarginB = effectiveCustomerType === "B" && customerMarginOverride != null ? customerMarginOverride : marginB;
  const wahlerPricingScope = JSON.stringify([effectiveCustomerType, effectiveMarginA, effectiveMarginB, hasCustomerPricingProfile, selectedCustomerProfile?.id, currency]);
  const wahlerPricingScopeRef = useRef(wahlerPricingScope);
  wahlerPricingScopeRef.current = wahlerPricingScope;
  const accountMarginActive = customerType !== "C" && customerMarginOverride != null && Number.isFinite(customerMarginOverride);
  const customerPricingIssue =
    hasCustomerPricingProfile && effectiveCustomerType === "C"
      ? t("sales.orders.legacyPricingRequiresAccountUpdate")
      : hasCustomerPricingProfile && effectiveCustomerType === "Other" &&
          (customerMarginOverride == null || !Number.isFinite(customerMarginOverride))
        ? t("sales.orders.otherMarginRequiresAccount")
        : hasCustomerPricingProfile && customerMarginOverride != null && !Number.isFinite(customerMarginOverride)
          ? t("sales.orders.invalidAccountMargin")
          : "";
  const customerPricingContext: SalesOrderPricingContext = {
    workbenchMode, hasCustomerProfile: hasCustomerPricingProfile,
    customerType: effectiveCustomerType,
    marginA: effectiveMarginA, marginB: effectiveMarginB, pricingBlocked: Boolean(customerPricingIssue),
    customerId: selectedCustomerProfile?.id ?? null,
  };
  const customerPricingContextRef = useRef(customerPricingContext);
  customerPricingContextRef.current = customerPricingContext;
  const inventoryAvailabilityLookup = useMemo(() => buildInventoryAvailabilityLookup(inventoryAvailabilityRows), [inventoryAvailabilityRows]);

  useEffect(() => {
    let cancelled = false;
    async function run() {
      try {
        const salesOrderRows = await fetchSalesOrderSummaries();
        if (!cancelled) {
          setLocalSalesOrders(salesOrderRows.filter((row) => !deletedSalesOrderIdsRef.current.has(row.id)));
          setLocalSalesOrdersLoaded(true);
        }
      } catch {
        if (!cancelled) {
          setLocalSalesOrders([]);
          if (cachedSalesOrderRestoreRef.current || externalSelectedSalesOrderId) {
            cachedSalesOrderRestoreRef.current = "";
            setOpeningSalesOrderId("");
            setSalesOrdersView("list");
            actionFeedback.fail(t("sales.orders.openFailed"));
          }
        }
      }

      try {
        const [purchaseOrderRows, invoiceRows] = await Promise.all([
          fetchPurchaseOrderSalesLinkSummaries(),
          fetchInvoiceSalesLinkSummaries(),
        ]);
        if (!cancelled) {
          setSavedPurchaseOrders(purchaseOrderRows);
          setSavedInvoices(invoiceRows);
        }
      } catch {
        if (!cancelled) {
          setSavedPurchaseOrders([]);
          setSavedInvoices([]);
        }
      }

      try {
        const brandSummaryRows = await fetchSalesOrderBrandSummaries();
        if (!cancelled) {
          setSalesOrderBrandsById(Object.fromEntries(brandSummaryRows.filter((row) => !deletedSalesOrderIdsRef.current.has(row.id)).map((row) => [row.id, row.brands])));
        }
      } catch {
        if (!cancelled) setSalesOrderBrandsById({});
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!localSalesOrdersLoaded || !selectedLocalSalesOrderId) return;
    if (resyncingCatalog) return;
    if (localSalesOrders.some((order) => order.id === selectedLocalSalesOrderId)) return;

    // A cached order can have been deleted or belong to another tenant. Do
    // not let that stale identity block every navigation with a save prompt.
    resetSalesOrderEditor();
    setSalesOrdersView("list");
    writeSalesOrderWorkspaceCache(null);
  }, [localSalesOrders, localSalesOrdersLoaded, selectedLocalSalesOrderId, resyncingCatalog]);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      try {
        const rows = await fetchInventoryAvailabilitySummary();
        if (!cancelled) setInventoryAvailabilityRows(rows);
      } catch {
        if (!cancelled) setInventoryAvailabilityRows([]);
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      try {
        const [customerRows, companyRows] = await Promise.all([fetchCustomers(), fetchCompanyProfiles()]);
        if (cancelled) return;
        setCustomers(customerRows);
        setCompanyProfiles(companyRows);
        if (companyRows[0]?.companyName) {
          setSellerCompany((current) => current || companyRows[0].companyName);
        }
      } catch {
        if (!cancelled) {
          setCustomers([]);
          setCompanyProfiles([]);
        }
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!sellerCompany && companyProfiles[0]?.companyName) {
      setSellerCompany(companyProfiles[0].companyName);
    }
  }, [companyProfiles, sellerCompany]);

  useEffect(() => {
    if (pendingCatalogSalesHandledRef.current) return;
    if (resyncingCatalog || importingLines || resolvingLine) return;
    // Wait for the saved-order list so navigation can check unsaved changes.
    if (!localSalesOrdersLoaded) return;
    const pending = consumeCatalogTransfer(PENDING_CATALOG_SALES_ITEM_KEY);
    if (!pending) return;
    pendingCatalogSalesHandledRef.current = true;
    const pendingItem = pending;

    async function run() {
      // A catalog handoff adds one item to a new, unsaved workbench only.
      // Saved sales orders must be edited manually inside the order itself.
      if (workbenchMode !== "new" || selectedLocalSalesOrderId || selectedQuoteId) {
        let opened = false;
        await confirmSalesOrderNavigation(() => {
          resetSalesOrderEditor();
          // The previous customer's React state may not have committed yet.
          // The new order has no customer and must never use the old price profile.
          customerPricingContextRef.current = { ...customerPricingContextRef.current, workbenchMode: "new", hasCustomerProfile: false, pricingBlocked: false };
          opened = true;
        });
        if (!opened) {
          const message = locale === "tr" ? "Katalog aktarımı tamamlanmadı; mevcut sipariş korundu." : "The catalog transfer was not completed; the current order was preserved.";
          setBuilderStatus(message);
          actionFeedback.fail(message);
          return;
        }
      } else if (!quoteBuilderLines.length && !salesOrderHasUnsavedChanges) {
        resetSalesOrderEditor();
        setSelectedLocalSalesOrderId("");
        onSelectedSalesOrderChange?.("");
      }
      setSalesOrdersView("detail");
      setPdfView(false);
      setBuilderStatus(t("sales.orders.addingFromCatalog", { productCode: pendingItem.product_code }));
      const workspaceGeneration = salesOrderLoadGenerationRef.current;
      const operation = ++catalogTransferOperationRef.current;
      catalogTransferInFlightRef.current = true;
      setCatalogTransferRunning(true);
      actionFeedback.begin(t("sales.orders.addingFromCatalog", { productCode: pendingItem.product_code }));
      try {
        const line = await buildBuilderLine(
          {
            code: pendingItem.requested_code || pendingItem.product_code,
            brand: pendingItem.brand,
            qty: 1,
          },
          { includeSupplierOptions: true },
        );
        if (!isSalesOrderWorkCurrent(workspaceGeneration, salesOrderLoadGenerationRef.current)) return;
        const enrichedLine: QuoteBuilderLine = {
          ...line,
          description: pendingItem.description || line.description,
          oem_no: pendingItem.oem_no || line.oem_no,
          hs_code: pendingItem.hs_code || line.hs_code,
          origin: pendingItem.origin || line.origin,
          weight_kg: pendingItem.weight_kg ?? line.weight_kg,
          lifecycle_status: (pendingItem.lifecycle_status as QuoteBuilderLine["lifecycle_status"]) ?? line.lifecycle_status,
          lifecycle_note: pendingItem.lifecycle_note ?? line.lifecycle_note,
          codeChangeWarning: line.codeChangeWarning || pendingItem.replacement_warning || "",
        };
        setQuoteBuilderLines((current) => !isSalesOrderWorkCurrent(workspaceGeneration, salesOrderLoadGenerationRef.current) ? current : mergeCatalogLineIntoSalesDraft(current,
          applySalesOrderCustomerPricing([enrichedLine], { ...customerPricingContextRef.current, workbenchMode: "new" })[0]));
        setBuilderStatus(t("sales.orders.addedFromCatalog", { productCode: pendingItem.product_code }));
        actionFeedback.succeed(t("sales.orders.addedToWorkbench", { productCode: pendingItem.product_code }));
      } catch (caught) {
        if (!isSalesOrderWorkCurrent(workspaceGeneration, salesOrderLoadGenerationRef.current)) return;
        setBuilderStatus(t("sales.orders.failedToAddFromCatalog", { productCode: pendingItem.product_code }));
        actionFeedback.fail(caught instanceof Error ? caught.message : t("sales.orders.catalogItemAddFailed"));
      } finally {
        if (operation === catalogTransferOperationRef.current) {
          catalogTransferInFlightRef.current = false;
          setCatalogTransferRunning(false);
        }
      }
    }

    void run();
  }, [actionFeedback, companyProfiles, localSalesOrders, localSalesOrdersLoaded, onSelectedSalesOrderChange, quoteBuilderLines.length, resyncingCatalog, importingLines, resolvingLine]);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      try {
        const rows = await fetchCloudBrands();
        if (cancelled) return;
        setBrandOptions(rows.map((item) => ({ value: item.name, label: item.name })));
      } catch {
        if (!cancelled) setBrandOptions([]);
      }
    }

    run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      try {
        const settings = await fetchPriceListSettings();
        if (cancelled) return;
        const a = settings.find((item) => item.listType === "A");
        const b = settings.find((item) => item.listType === "B");
        if (typeof a?.marginPercent === "number") setMarginA(a.marginPercent);
        if (typeof b?.marginPercent === "number") setMarginB(b.marginPercent);
      } catch {
        if (!cancelled) {
          setMarginA(10);
          setMarginB(15);
        }
      }
    }

    run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const startingResyncOperation = resyncOperationRef.current;

    async function run() {
      setLoadingQuotes(true);
      setError("");
      try {
        const result = await fetchCloudQuotes("");
        if (cancelled) return;
        setQuotes(result);
        setSelectedQuoteId((current) => {
          if (resyncingCatalogRef.current || startingResyncOperation !== resyncOperationRef.current ||
              (workbenchModeRef.current === "new" && !externalSelectedQuoteId)) return current;
          if (externalSelectedQuoteId && result.some((quote) => quote.quote_id === externalSelectedQuoteId)) {
            return externalSelectedQuoteId;
          }
          if (current && result.some((quote) => quote.quote_id === current)) {
            return current;
          }
          return result[0]?.quote_id || "";
        });
      } catch (caught) {
        if (!cancelled) {
          setQuotes([]);
          setError(caught instanceof Error ? caught.message : t("sales.orders.quotesRequestFailed"));
        }
      } finally {
        if (!cancelled) setLoadingQuotes(false);
      }
    }

    run();
    return () => {
      cancelled = true;
    };
  }, [externalSelectedQuoteId]);

  useEffect(() => {
    if (resyncingCatalog) return;
    if (externalSelectedQuoteId) {
      if (selectedQuoteId !== externalSelectedQuoteId) invalidateSalesOrderAsyncWork();
      setSelectedQuoteId(externalSelectedQuoteId);
      setSalesOrdersView("detail");
    }
  }, [externalSelectedQuoteId, resyncingCatalog]);

  useEffect(() => {
    if (resyncingCatalog) return;
    if (!externalSelectedSalesOrderId) {
      failedSalesOrderLoadIdRef.current = "";
      return;
    }
    if (!localSalesOrdersLoaded) return;
    if (failedSalesOrderLoadIdRef.current === externalSelectedSalesOrderId || pendingSalesOrderLoadIdRef.current === externalSelectedSalesOrderId) return;
    if (selectedLocalSalesOrderId === externalSelectedSalesOrderId && salesOrdersView === "detail" &&
      (quoteBuilderLines.length || loadedSalesOrderIdRef.current === externalSelectedSalesOrderId)) {
      setOpeningSalesOrderId("");
      return;
    }
    const target = localSalesOrders.find((item) => item.id === externalSelectedSalesOrderId);
    if (!target) {
      failedSalesOrderLoadIdRef.current = externalSelectedSalesOrderId;
      setOpeningSalesOrderId("");
      setSalesOrdersView("list");
      onSelectedSalesOrderChange?.("");
      actionFeedback.fail(t("sales.orders.openFailed"));
      return;
    }
    setSalesOrdersView("detail");
    void loadLocalSalesOrderIntoEditor(target);
  }, [externalSelectedSalesOrderId, localSalesOrders, localSalesOrdersLoaded, selectedLocalSalesOrderId, salesOrdersView, resyncingCatalog]);

  useEffect(() => {
    if (resyncingCatalog) return;
    const id = cachedSalesOrderRestoreRef.current;
    if (!id || !localSalesOrdersLoaded) return;
    cachedSalesOrderRestoreRef.current = "";
    // Preserve nonempty cached edits. An empty saved-order cache, however,
    // cannot replace its persisted lines and must be read from the server.
    if (salesOrdersView !== "detail" || selectedLocalSalesOrderId !== id ||
      (externalSelectedSalesOrderId && externalSelectedSalesOrderId !== id) || pendingSalesOrderLoadIdRef.current === id) return;
    const target = localSalesOrders.find((item) => item.id === id);
    if (target) void loadLocalSalesOrderIntoEditor(target);
  }, [localSalesOrders, localSalesOrdersLoaded, selectedLocalSalesOrderId, salesOrdersView, externalSelectedSalesOrderId, resyncingCatalog]);

  useEffect(() => () => {
    const hasOwnedProgress = Boolean(pendingSalesOrderLoadIdRef.current || catalogTransferInFlightRef.current ||
      importingLinesRef.current || resolvingLineRef.current || resyncingCatalogRef.current);
    salesOrderLoadGenerationRef.current++;
    catalogTransferOperationRef.current++;
    if (pendingSalesOrderLoadIdRef.current) {
      pendingSalesOrderLoadIdRef.current = "";
    }
    if (hasOwnedProgress) actionFeedback.clear();
  }, []);

  useEffect(() => {
    setSelectedLocalSalesOrderIds((current) => current.filter((orderId) => localSalesOrders.some((order) => order.id === orderId)));
  }, [localSalesOrders]);

  useEffect(() => {
    let cancelled = false;
    const workspaceGeneration = salesOrderLoadGenerationRef.current;
    const startingResyncOperation = resyncOperationRef.current;
    const isCurrent = () => !cancelled && !resyncingCatalogRef.current &&
      isSalesOrderWorkCurrent(workspaceGeneration, salesOrderLoadGenerationRef.current) && startingResyncOperation === resyncOperationRef.current;

    async function run() {
      if (resyncingCatalogRef.current || (workbenchModeRef.current === "new" && !externalSelectedQuoteId)) return;
      if (salesOrdersView !== "detail" || selectedLocalSalesOrderId) {
        setLoadingDetail(false);
        return;
      }
      if (!selectedQuoteId) {
        setDetail({ quote: null, lines: [] });
        return;
      }
      setLoadingDetail(true);
      setError("");
      try {
        const result = await fetchCloudQuoteDetail(selectedQuoteId);
        const baseLines = result.lines || [];
        const cPriceMap = await fetchCPriceMapForRows(
          baseLines.map((line) => ({
            brand: line.brand_text || "",
            product_code: line.product_code || "",
          })),
        );
        const resolvedPatches = await Promise.all(
          baseLines.map(async (line) => {
            if (!line.product_code) return null;
            try {
              const { resolved, supplierOptions } = await resolveQuoteLine({
                code: line.product_code,
                brand: line.brand_text || "",
                quantity: Number(line.qty || 1),
                customerType,
                marginA: effectiveMarginA,
                marginB: effectiveMarginB,
              });
              return {
                found: resolved.found,
                product_code: resolved.product_code,
                brand: resolved.brand,
                supplier_id: resolved.supplier_id,
                description: resolved.description,
                oem_no: resolved.oem_no,
                hs_code: resolved.hs_code,
                origin: resolved.origin,
                weight_kg: resolved.weight_kg,
                supplier_name: resolved.supplier_name,
                buy_price: resolved.buy_price,
                sell_price: resolved.sell_price,
                price_date: resolved.price_date,
                notes: resolved.notes,
                has_product_conflict: resolved.has_product_conflict,
                product_conflict_fields: resolved.product_conflict_fields,
                supplierOptions,
              };
            } catch {
              return null;
            }
          }),
        );
        const enrichedLines = baseLines.map((line, index) => ({
          ...line,
          description: resolvedPatches[index]?.description || line.description,
          oem_no: resolvedPatches[index]?.oem_no || line.oem_no,
          hs_code: resolvedPatches[index]?.hs_code || line.hs_code,
          origin: resolvedPatches[index]?.origin || line.origin,
          weight_kg: resolvedPatches[index]?.weight_kg ?? line.weight_kg,
          supplier_name: line.supplier_name || resolvedPatches[index]?.supplier_name || line.supplier_name,
          buy_price: line.buy_price ?? resolvedPatches[index]?.buy_price ?? null,
          sell_price: line.sell_price ?? resolvedPatches[index]?.sell_price ?? null,
          has_product_conflict: resolvedPatches[index]?.has_product_conflict ?? line.has_product_conflict,
          product_conflict_fields: resolvedPatches[index]?.product_conflict_fields?.length
            ? resolvedPatches[index]?.product_conflict_fields
            : line.product_conflict_fields,
          c_sell_price: getCPriceForRow(cPriceMap, {
            brand: line.brand_text || "",
            product_code: line.product_code || "",
          }),
        }));
        if (isCurrent()) {
          setDetail({
            quote: result.quote,
            lines: enrichedLines,
          });
          const quoteMeta = (result.quote || {}) as Record<string, unknown>;
          setWorkbenchMode("existing");
          setQuoteNo(String(quoteMeta.quote_no || ""));
          const nextCustomer = String(quoteMeta.customer_name || "");
          setCustomerName(nextCustomer);
          setCustomerSelection(nextCustomer || "");
          setManualCustomerName("");
          setQuoteDate(String(quoteMeta.quote_date || "").slice(0, 10) || new Date().toISOString().slice(0, 10));
          setCurrency(String(quoteMeta.currency || "EUR"));
          setQuoteBuilderLines(
            enrichedLines.map((line, index) =>
              mapDetailLineToBuilderLine(
                t,
                line,
                customerType,
                resolvedPatches[index] || undefined,
                resolvedPatches[index]?.supplierOptions,
              ),
            ),
          );
          setBuilderStatus(t("sales.orders.linesLoadedInWorkbench", { count: enrichedLines.length.toLocaleString("en-US") }));
        }
      } catch (caught) {
        if (isCurrent()) {
          setDetail({ quote: null, lines: [] });
          setError(caught instanceof Error ? caught.message : t("sales.orders.quoteDetailRequestFailed"));
        }
      } finally {
        if (isCurrent()) setLoadingDetail(false);
      }
    }

    run();
    return () => {
      cancelled = true;
    };
  }, [selectedQuoteId, selectedLocalSalesOrderId, salesOrdersView, customerType, effectiveMarginA, effectiveMarginB]);

  const draftTotals = useMemo(() => {
    const purchasePricedLines = quoteBuilderLines.filter((line) => !isMissingDocumentPrice(line.buy_price));
    const salesPricedLines = quoteBuilderLines.filter((line) => !isMissingDocumentPrice(line.sell_price));
    const purchase = roundMoney(purchasePricedLines.reduce((sum, line) => sum + toNumber(line.buy_price) * line.qty, 0));
    const subtotal = roundMoney(salesPricedLines.reduce((sum, line) => sum + toNumber(line.sell_price) * line.qty, 0));
    const shipping = roundMoney(Number(String(shippingCost || "0").replace(",", ".")) || 0);
    const discount = roundMoney(Number(String(discountAmount || "0").replace(",", ".")) || 0);
    const totalAmount = roundMoney(subtotal - discount + shipping);
    const profit = roundMoney(totalAmount - purchase);
    const margin = totalAmount > 0 ? roundMoney((profit / totalAmount) * 100) : 0;
    return { purchase, subtotal, shipping, discount, totalAmount, profit, margin,
      purchasePricedCount: purchasePricedLines.length, salesPricedCount: salesPricedLines.length };
  }, [quoteBuilderLines, shippingCost, discountAmount]);
  const discontinuedLineCount = useMemo(
    () => quoteBuilderLines.filter((line) => line.lifecycle_status === "discontinued").length,
    [quoteBuilderLines],
  );
  const hasPendingSalesPrices = quoteBuilderLines.some((line) => line.customer_pricing_pending && !line.manual_sell_price);
  const hasIncompleteSalesPrices = draftTotals.salesPricedCount < quoteBuilderLines.length;
  const hasIncompletePurchasePrices = draftTotals.purchasePricedCount < quoteBuilderLines.length;
  const showSalesTotals = !hasIncompleteSalesPrices || draftTotals.salesPricedCount > 0;
  const showPurchaseTotal = !hasIncompletePurchasePrices || draftTotals.purchasePricedCount > 0;
  const productConflictLines = useMemo(
    () => quoteBuilderLines.filter((line) => line.has_product_conflict),
    [quoteBuilderLines],
  );
  const effectiveWorkbenchColumnVisibility = DEFAULT_QUOTE_WORKBENCH_COLUMNS;

  useEffect(() => {
    setQuoteBuilderLines((current) => applySalesOrderCustomerPricing(current, customerPricingContextRef.current));
  }, [workbenchMode, hasCustomerPricingProfile, customerType, selectedCustomerProfile?.id,
    selectedCustomerProfile?.price_list_type, customerPricingIssue, effectiveMarginA, effectiveMarginB, quoteBuilderLines]);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      // Do not silently reprice stored sales orders. Existing order prices only
      // change through an explicit line edit or a deliberate synchronization.
      if (workbenchMode === "existing") return;
      if (!hasCustomerPricingProfile) return;
      if (!shouldUseCPricePricing || !quoteBuilderLines.length) return;

      const cPriceMap = await fetchCPriceMapForRows(
        quoteBuilderLines.map((line) => ({
          brand: line.brand,
          product_code: line.resolvedCode || line.requestedCode,
        })),
      );

      if (cancelled) return;

      setQuoteBuilderLines((current) =>
        current.map((line) => {
          const cSellPrice = getCPriceForRow(cPriceMap, {
            brand: line.brand,
            product_code: line.resolvedCode || line.requestedCode,
          });
          const marginPercent = effectiveMarginA;
          const fallbackSellPrice =
            customerType === "C"
              ? line.sell_price
              : line.buy_price != null
                ? markupMoney(line.buy_price, marginPercent)
                : line.sell_price;
          return {
            ...line,
            c_sell_price: cSellPrice,
            sell_price: line.manual_sell_price || (line.supplier_override_keep_sell_price && line.sell_price != null) ? line.sell_price : cSellPrice ?? fallbackSellPrice,
          };
        }),
      );
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, [
    workbenchMode,
    hasCustomerPricingProfile,
    customerType,
    effectiveMarginA,
    effectiveMarginB,
    shouldUseCPricePricing,
    quoteBuilderLines.length,
    quoteBuilderLines.map((line) => `${line.brand}|${line.resolvedCode || line.requestedCode}`).join("||"),
  ]);

  const currentLocalSalesOrder = useMemo(
    () => localSalesOrders.find((item) => item.id === selectedLocalSalesOrderId) || null,
    [localSalesOrders, selectedLocalSalesOrderId],
  );
  const currentDraftDisplayLabel = quoteNo || currentLocalSalesOrder?.sales_order_no || "sales order";

  useEffect(() => {
    if (typeof window === "undefined") return;
    const snapshot: PersistedSalesOrderWorkspace = {
      salesOrdersView,
      salesOrderFilter,
      workbenchMode,
      selectedLocalSalesOrderId,
      selectedQuoteId: workbenchMode === "new" && !selectedLocalSalesOrderId ? selectedQuoteId : "",
      salesOrderSourceSnapshot,
      salesOrderSourceVersion,
      builderStatus,
      quoteNo,
      customerName,
      customerSelection,
      manualCustomerName,
      sellerCompany,
      quoteDate,
      currency,
      quoteBrand,
      quoteBrandSelection,
      quoteQty,
      customerType,
      shippingCost,
      discountAmount,
      supplierMode,
      sellerInfo,
      buyerInfo,
      deliveryTermSelection,
      paymentTermsSelection,
      deliveryTerm,
      paymentTerms,
      packingDetails,
      quoteNotes,
      quoteBuilderLines,
      updatedAt: new Date().toISOString(),
    };
    workspaceCacheSnapshotRef.current = snapshot;

    if (workspaceCacheWriteTimeoutRef.current) {
      window.clearTimeout(workspaceCacheWriteTimeoutRef.current);
    }
    workspaceCacheWriteTimeoutRef.current = window.setTimeout(() => {
      writeSalesOrderWorkspaceCache(snapshot);
      workspaceCacheWriteTimeoutRef.current = null;
    }, SALES_ORDER_WORKSPACE_CACHE_WRITE_DELAY_MS);

    return () => {
      if (workspaceCacheWriteTimeoutRef.current) {
        window.clearTimeout(workspaceCacheWriteTimeoutRef.current);
      }
    };
  }, [
    salesOrdersView,
    salesOrderFilter,
    workbenchMode,
    selectedLocalSalesOrderId,
    selectedQuoteId,
    salesOrderSourceSnapshot,
    salesOrderSourceVersion,
    builderStatus,
    quoteNo,
    customerName,
    customerSelection,
    manualCustomerName,
    sellerCompany,
    quoteDate,
    currency,
    quoteBrand,
    quoteBrandSelection,
    quoteQty,
    customerType,
    shippingCost,
    discountAmount,
    supplierMode,
    sellerInfo,
    buyerInfo,
    deliveryTermSelection,
    paymentTermsSelection,
    deliveryTerm,
    paymentTerms,
    packingDetails,
    quoteNotes,
    quoteBuilderLines,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const flushWorkspaceCache = () => {
      writeSalesOrderWorkspaceCache(workspaceCacheSnapshotRef.current);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushWorkspaceCache();
    };

    window.addEventListener("beforeunload", flushWorkspaceCache);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      flushWorkspaceCache();
      window.removeEventListener("beforeunload", flushWorkspaceCache);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  function getAdminCustomerLabel(value: string) {
    const customer = findCustomerByNameInList(customers, value);
    return customer?.display_name?.trim() || customer?.company_name?.trim() || buildEntityAlias(value);
  }

  const customerOptions = useMemo(() => {
    const names = new Set<string>();
    quotes.forEach((quote) => {
      if (quote.customer_name) names.add(String(quote.customer_name));
    });
    localSalesOrders.forEach((order) => {
      if (order.customer_name) names.add(order.customer_name);
    });
    if (customerName.trim()) names.add(customerName.trim());
    return [
      { value: "", label: t("common.select") },
      ...customers.map((customer) => {
        const name = customer.display_name || customer.company_name;
        const duplicate = customers.filter((item) =>
          (item.display_name || item.company_name).trim().toLowerCase() === name.trim().toLowerCase()).length > 1;
        return { value: customer.id, label: duplicate ? `${name} · ${customer.id.slice(-8)}` : name };
      }).sort((a, b) => a.label.localeCompare(b.label)),
      ...Array.from(names)
        .filter((name) => !customers.some((item) =>
          item.display_name.trim().toLowerCase() === name.trim().toLowerCase() ||
          item.company_name.trim().toLowerCase() === name.trim().toLowerCase()))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ value: name, label: name })),
      { value: "__manual__", label: t("common.manualEntry") },
    ];
  }, [customers, quotes, localSalesOrders, customerName, t]);

  const customerContractMap = useMemo(() => {
    const map = new Map<string, string>();
    customers.forEach((customer) => {
      const key = (customer.display_name || customer.company_name || "").trim().toLowerCase();
      if (key && customer.contract_nr?.trim()) {
        map.set(key, customer.contract_nr.trim());
      }
    });
    localSalesOrders
      .filter((order) => order.customer_name?.trim())
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .forEach((order) => {
        const key = order.customer_name.trim().toLowerCase();
        if (!map.has(key) && order.seller_info?.trim()) {
          map.set(key, order.seller_info.trim());
        }
      });
    return map;
  }, [customers, localSalesOrders]);

  const companyOptions = useMemo(() => {
    const rows = companyProfiles.map((item) => ({ value: item.companyName, label: item.companyName }));
    return rows.length ? rows : [{ value: "", label: t("sales.orders.noCompanyProfileSavedYet") }];
  }, [companyProfiles, t]);

  const inferredContextBrand = useMemo(() => {
    const brands = new Set<string>();
    quoteBuilderLines.forEach((line) => {
      if (line.brand?.trim()) brands.add(line.brand.trim());
    });
    detail.lines.forEach((line) => {
      if (line.brand_text?.trim()) brands.add(line.brand_text.trim());
    });
    if (brands.size === 1) return [...brands][0];
    return "";
  }, [detail.lines, quoteBuilderLines]);

  async function hydrateStoredBuilderLine(
    line: QuoteBuilderLine,
    orderCustomerType: "A" | "B" | "C" | "Other",
  ) {
    const selectedFromOptions =
      line.supplierOptions.find((option, index) => `${option.supplier_name}-${index}` === line.selectedSupplierKey) || line.supplierOptions[0] || null;

    const hasVisiblePrices = Number(line.buy_price ?? 0) > 0 || Number(line.sell_price ?? 0) > 0;
    const optionHasPrices = selectedFromOptions ? Number(selectedFromOptions.buy_price ?? 0) > 0 || Number(selectedFromOptions.sell_price ?? 0) > 0 : false;

    if (hasVisiblePrices || optionHasPrices) {
      try {
        const { resolved } = await resolveQuoteLine({
          code: line.resolvedCode || line.requestedCode,
          brand: line.brand || "",
          customerType: orderCustomerType,
          marginA: effectiveMarginA,
          marginB: effectiveMarginB,
          includeSupplierOptions: false,
        });

        const buyPrice = hasVisiblePrices ? line.buy_price : selectedFromOptions?.buy_price ?? null;
        const sellBase = hasVisiblePrices ? line.sell_price : selectedFromOptions?.sell_price ?? null;
        return {
          ...line,
          resolvedCode: resolved.product_code || line.resolvedCode,
          description: resolved.description || line.description,
          oem_no: resolved.oem_no || line.oem_no,
          hs_code: resolved.hs_code || line.hs_code,
          origin: resolved.origin || line.origin,
          weight_kg: resolved.weight_kg ?? line.weight_kg,
          supplier_name: line.supplier_name || selectedFromOptions?.supplier_name || "",
          buy_price: buyPrice,
          sell_price: shouldUseCPriceForCustomer(orderCustomerType) ? line.c_sell_price ?? sellBase : sellBase,
          price_date: line.price_date || selectedFromOptions?.price_date || "",
          notes: line.notes || selectedFromOptions?.notes || "",
          lifecycle_status: resolved.lifecycle_status ?? line.lifecycle_status ?? "active",
          lifecycle_note: resolved.lifecycle_note ?? line.lifecycle_note ?? null,
          lifecycle_warning: resolved.lifecycle_warning ?? line.lifecycle_warning ?? null,
        };
      } catch {
        const buyPrice = hasVisiblePrices ? line.buy_price : selectedFromOptions?.buy_price ?? null;
        const sellBase = hasVisiblePrices ? line.sell_price : selectedFromOptions?.sell_price ?? null;
        return {
          ...line,
          supplier_name: line.supplier_name || selectedFromOptions?.supplier_name || "",
          buy_price: buyPrice,
          sell_price: shouldUseCPriceForCustomer(orderCustomerType) ? line.c_sell_price ?? sellBase : sellBase,
          price_date: line.price_date || selectedFromOptions?.price_date || "",
          notes: line.notes || selectedFromOptions?.notes || "",
          lifecycle_status: line.lifecycle_status ?? "active",
          lifecycle_note: line.lifecycle_note ?? null,
          lifecycle_warning: line.lifecycle_warning ?? null,
        };
      }
    }

    try {
      const { resolved, supplierOptions } = await resolveQuoteLine({
        code: line.resolvedCode || line.requestedCode,
        brand: line.brand || "",
        customerType: orderCustomerType,
        quantity: line.qty,
        marginA: effectiveMarginA,
        marginB: effectiveMarginB,
      });

      const cPriceMap = await fetchCPriceMapForRows([
        {
          brand: line.brand || "",
          product_code: line.resolvedCode || line.requestedCode,
        },
      ]);

      const cSellPrice = getCPriceForRow(cPriceMap, {
        brand: line.brand || "",
        product_code: line.resolvedCode || line.requestedCode,
      });

      const selectedKey = supplierOptions[0] ? `${supplierOptions[0].supplier_name}-0` : line.selectedSupplierKey;
      const selectedRule = supplierOptions[0] || {};
      const quantityAdjustment = normalizeOrderQuantity(line.qty, selectedRule);

      return {
        ...line,
        resolvedCode: resolved.product_code || line.resolvedCode,
        description: resolved.description || line.description,
        oem_no: resolved.oem_no || line.oem_no,
        hs_code: resolved.hs_code || line.hs_code,
        origin: resolved.origin || line.origin,
        weight_kg: resolved.weight_kg ?? line.weight_kg,
        supplier_name: resolved.supplier_name || supplierOptions[0]?.supplier_name || line.supplier_name,
        buy_price: resolved.buy_price ?? supplierOptions[0]?.buy_price ?? line.buy_price,
        sell_price: shouldUseCPriceForCustomer(orderCustomerType)
          ? cSellPrice ?? resolved.sell_price ?? supplierOptions[0]?.sell_price ?? line.sell_price
          : resolved.sell_price ?? supplierOptions[0]?.sell_price ?? line.sell_price,
        c_sell_price: cSellPrice ?? line.c_sell_price,
        price_date: resolved.price_date || supplierOptions[0]?.price_date || line.price_date,
        notes: resolved.notes || supplierOptions[0]?.notes || line.notes,
        qty: quantityAdjustment.corrected,
        requested_qty: quantityAdjustment.adjusted ? quantityAdjustment.requested : null,
        moq: selectedRule.moq ?? null,
        order_multiple: selectedRule.order_multiple ?? null,
        quantity_adjusted: quantityAdjustment.adjusted,
        quantity_adjustment_note: orderQuantityAdjustmentMessage(quantityAdjustment, (key, params) => t(key, params)),
        lifecycle_status: resolved.lifecycle_status ?? line.lifecycle_status ?? "active",
        lifecycle_note: resolved.lifecycle_note ?? line.lifecycle_note ?? null,
        lifecycle_warning: resolved.lifecycle_warning ?? line.lifecycle_warning ?? null,
        supplierOptions: supplierOptions.length ? supplierOptions : line.supplierOptions,
        selectedSupplierKey: selectedKey,
      };
    } catch {
      return line;
    }
  }

  async function loadLocalSalesOrderIntoEditor(order: LocalSalesOrder) {
    const generation = invalidateSalesOrderAsyncWork();
    pendingSalesOrderLoadIdRef.current = order.id;
    failedSalesOrderLoadIdRef.current = "";
    setOpeningSalesOrderId(order.id);
    actionFeedback.begin(t("sales.orders.loadingOrder", { salesOrderNo: order.sales_order_no }));
    let timeout: number | undefined;
    try {
      const detailOrder = await Promise.race([
        order.lines.length ? Promise.resolve(order) : fetchSalesOrderById(order.id),
        new Promise<never>((_resolve, reject) => {
          timeout = window.setTimeout(() => reject(new Error(t("sales.orders.openFailed"))), 20000);
        }),
      ]);
      if (generation !== salesOrderLoadGenerationRef.current) return false;
      // Older rows may only have purchase_company. Hydrate the editor baseline
      // with the same fallback rendered in the form so merely opening one of
      // those rows does not look like an unsaved buyer-info edit.
      const editorOrder = {
        ...detailOrder,
        buyer_info: detailOrder.buyer_info || detailOrder.purchase_company || "",
        supplier_mode: detailOrder.supplier_mode || "Best price",
        currency: detailOrder.currency || "EUR",
        lines: hydrateSalesOrderLines(detailOrder.lines || [], detailOrder.id),
      };
      setWorkbenchMode("existing");
      setSalesOrderSourceSnapshot(serializeSalesOrderForDirtyCheck(editorOrder));
      setSalesOrderSourceVersion(editorOrder.updated_at || "");
      setSelectedLocalSalesOrderId(editorOrder.id);
      setSelectedQuoteId("");
      onSelectedQuoteChange?.("");
      setQuoteNo(detailOrder.sales_order_no);
      setCustomerName(detailOrder.customer_name);
      setCustomerSelection(detailOrder.customer_id || detailOrder.customer_name || "");
      setManualCustomerName("");
      setSellerCompany(detailOrder.seller_company || "");
      setQuoteDate(detailOrder.quote_date);
      setCurrency(editorOrder.currency);
      setQuoteBrand("");
      setQuoteBrandSelection("");
      setCustomerType(detailOrder.customer_type);
      setShippingCost(String(detailOrder.shipping_cost ?? 0));
      setDiscountAmount(String(detailOrder.discount_amount ?? 0));
      setSupplierMode(editorOrder.supplier_mode);
      setSellerInfo(detailOrder.seller_info || "");
      setBuyerInfo(editorOrder.buyer_info);
      setDeliveryTermSelection(toTermSelection(detailOrder.delivery_term || "", DELIVERY_TERM_OPTIONS));
      setPaymentTermsSelection(toTermSelection(detailOrder.payment_terms || "", PAYMENT_TERM_OPTIONS));
      setDeliveryTerm(detailOrder.delivery_term || "");
      setPaymentTerms(detailOrder.payment_terms || "");
      setPackingDetails(detailOrder.packing_details || "");
      setQuoteNotes(detailOrder.notes || "");
      loadedSalesOrderIdRef.current = detailOrder.id;
      setQuoteBuilderLines(editorOrder.lines.map((line) => ({ ...line })));
      setBuilderStatus(t("sales.orders.loadedOrder", { salesOrderNo: detailOrder.sales_order_no, status: detailOrder.status }));
      onSelectedSalesOrderChange?.(detailOrder.id);
      actionFeedback.succeed(t("sales.orders.loadedOrderToast", { salesOrderNo: detailOrder.sales_order_no }));
      if (detailOrder.source_channel === "portal" && detailOrder.portal_submitted_at && !detailOrder.portal_seen_at) {
        void markSalesOrderPortalSeen(detailOrder.id).then((seenOrder) => {
          if (seenOrder && generation === salesOrderLoadGenerationRef.current) {
            setLocalSalesOrders((current) => current.map((item) => (item.id === seenOrder.id ? seenOrder : item)));
          }
        }).catch(() => { /* Opening continues even if the seen acknowledgement fails. */ });
      }
      return true;
    } catch {
      if (generation !== salesOrderLoadGenerationRef.current) return false;
      failedSalesOrderLoadIdRef.current = order.id;
      // A failed empty cache is not an edited, hydrated order. Drop only that
      // unverified identity so retrying its row cannot trigger a false save.
      if (selectedLocalSalesOrderId === order.id && !quoteBuilderLines.length) {
        setSelectedLocalSalesOrderId("");
        setSalesOrderSourceSnapshot("");
        setSalesOrderSourceVersion("");
      }
      setSalesOrdersView("list");
      onSelectedSalesOrderChange?.("");
      actionFeedback.fail(t("sales.orders.openFailed"));
      return false;
    } finally {
      if (timeout !== undefined) window.clearTimeout(timeout);
      if (generation === salesOrderLoadGenerationRef.current) {
        pendingSalesOrderLoadIdRef.current = "";
        setOpeningSalesOrderId("");
      }
    }
  }

  function openLocalSalesOrder(order: LocalSalesOrder) {
    void confirmSalesOrderNavigation(async () => {
      setSalesOrdersView("detail");
      await loadLocalSalesOrderIntoEditor(order);
    }).catch(() => {
      // A failed read must leave the list reachable. This flow never writes
      // the selected order, so retrying it is safe.
      setSalesOrdersView("list");
      actionFeedback.fail(t("sales.orders.openFailed"));
    });
  }

  useEffect(() => {
    if (!salesOrdersNavTick || handledSalesOrdersNavTickRef.current === salesOrdersNavTick) return;
    if (resyncingCatalog) return;
    if (externalSelectedSalesOrderId || externalSelectedQuoteId) return;
    handledSalesOrdersNavTickRef.current = salesOrdersNavTick;
    invalidateSalesOrderAsyncWork();
    setSalesOrdersView("list");
    setPdfView(false);
  }, [salesOrdersNavTick, externalSelectedSalesOrderId, externalSelectedQuoteId, resyncingCatalog]);

  async function handleResyncFromCatalog() {
    if (resyncingCatalogRef.current || importingLinesRef.current || resolvingLineRef.current || catalogTransferInFlightRef.current) {
      actionFeedback.fail(locale === "tr" ? "Satır yüklemesi tamamlanınca katalog eşitlemesini başlatın." : "Wait for line loading before synchronizing the catalog.");
      return;
    }
    if (!quoteBuilderLines.length) {
      actionFeedback.fail(t("sales.orders.noLinesToResync"));
      return;
    }
    const workspaceGeneration = salesOrderLoadGenerationRef.current;
    let operation = resyncOperationRef.current;
    let started = false;
    const isCurrent = () => started && operation === resyncOperationRef.current && isSalesOrderWorkCurrent(workspaceGeneration, salesOrderLoadGenerationRef.current);
    try {
      if (customerPricingIssue) throw new Error(customerPricingIssue);
      if (!hasCustomerPricingProfile && workbenchMode === "existing" && quoteBuilderLines.some((line) => line.customer_pricing_pending)) {
        throw new Error(locale === "tr" ? "Bu taslağın bekleyen fiyatları için önce müşteriyi seçin." : "Select a customer before refreshing this draft's pending prices.");
      }
      assertWahlerQuantityPricesReady();
      operation = ++resyncOperationRef.current;
      started = true;
      resyncingCatalogRef.current = true;
      setLoadingDetail(false);
      setResyncingCatalog(true);
      actionFeedback.begin(t("sales.orders.resyncingOrder", { salesOrderNo: quoteNo || t("sales.orders.salesOrder") }));
      const { lines: syncedLines, preservedOtherPrices } = await resyncSalesOrderWithCodeReferenceFallback(quoteBuilderLines, {
        customerType: workbenchMode === "new" && hasCustomerPricingProfile ? effectiveCustomerType : customerType,
        marginA: effectiveMarginA,
        marginB: effectiveMarginB,
        currency,
        onlyFillBlanks: resyncOnlyFillBlanks,
        keepPrices: resyncKeepPrices,
        hydrateMissingPricesIfKeepingPrices: true,
        calculateSellPrice: workbenchMode !== "new" || hasCustomerPricingProfile,
      });
      if (!isCurrent()) return;
      const quantityChanges = syncedLines.flatMap((line, index) => {
        const previous = quoteBuilderLines[index];
        return previous && line.qty !== previous.qty ? [{ line, previous }] : [];
      });
      if (quantityChanges.length) {
        const examples = quantityChanges.slice(0, 5).map(({ line, previous }) =>
          `${line.resolvedCode || line.requestedCode}: ${previous.qty} → ${line.qty}`).join(", ");
        const message = locale === "tr"
          ? `Tedarikçi asgari adet veya sipariş katı nedeniyle ${quantityChanges.length} satırın miktarı değişecek (${examples}${quantityChanges.length > 5 ? ", …" : ""}). Satır toplamları da değişebilir. Devam edilsin mi?`
          : `Supplier minimums or order multiples will change quantity on ${quantityChanges.length} lines (${examples}${quantityChanges.length > 5 ? ", …" : ""}). Line totals may change. Continue?`;
        if (!window.confirm(message)) {
          actionFeedback.succeed(locale === "tr" ? "Katalog eşitlemesi iptal edildi; sipariş değiştirilmedi." : "Catalog synchronization cancelled; the order was not changed.");
          return;
        }
      }
      if (selectedLocalSalesOrderId) {
        const order = buildLocalSalesOrder({
          id: selectedLocalSalesOrderId,
          sales_order_no: quoteNo.trim() || currentLocalSalesOrder?.sales_order_no || "",
          customer_name: resolvedCustomerName,
          seller_company: sellerCompany.trim(),
          purchase_company: buyerInfo.trim(),
          quote_date: quoteDate,
          currency,
          customer_type: customerType,
          shipping_cost: Number(String(shippingCost || "0").replace(",", ".")) || 0,
          discount_amount: Number(String(discountAmount || "0").replace(",", ".")) || 0,
          supplier_mode: supplierMode,
          preferred_supplier: "",
          seller_info: sellerInfo.trim(),
          buyer_info: buyerInfo.trim(),
          delivery_term: deliveryTerm.trim(),
          payment_terms: paymentTerms.trim(),
          packing_details: packingDetails.trim(),
          notes: quoteNotes.trim(),
          status: currentLocalSalesOrder?.status || "draft",
          source_channel: currentLocalSalesOrder?.source_channel || "internal",
          portal_invite_id: currentLocalSalesOrder?.portal_invite_id ?? null,
          portal_submitted_at: currentLocalSalesOrder?.portal_submitted_at ?? null,
          portal_seen_at: currentLocalSalesOrder?.portal_seen_at ?? null,
          lines: syncedLines,
        });
        const saved = await upsertSalesOrder(order, salesOrderSourceVersion);
        if (!isCurrent()) return;
        setQuoteBuilderLines(syncedLines);
        setSalesOrderSourceSnapshot(serializeSalesOrderForDirtyCheck(saved));
        setSalesOrderSourceVersion(saved.updated_at || "");
        await refreshLocalSalesOrders(saved.id);
      } else {
        setQuoteBuilderLines(applySalesOrderCustomerPricing(syncedLines, customerPricingContextRef.current));
      }

      const summary = salesOrderResyncPriceSummary(quoteBuilderLines, syncedLines);
      const codeChanges = syncedLines.filter((line, index) =>
        (line.resolvedCode || line.requestedCode) !== (quoteBuilderLines[index]?.resolvedCode || quoteBuilderLines[index]?.requestedCode)).length;
      const discontinuedCount = syncedLines.filter((line) => line.lifecycle_status === "discontinued").length;
      const replacements = syncedLines.map((line, index) => ({ line, previous: quoteBuilderLines[index] }))
        .filter(({ line }) => line.codeChanged && line.requestedCode !== line.resolvedCode);
      const changedReplacementPrices = replacements.filter(({ line, previous }) =>
        Number(line.buy_price) !== Number(previous?.buy_price)
        || Number(line.sell_price) !== Number(previous?.sell_price)).length;
      const replacementPriceMessage = replacements.length
        ? ` ${t("sales.orders.resyncReplacementPrices", {
          checked: replacements.length, changed: changedReplacementPrices,
          unchanged: replacements.length - changedReplacementPrices,
        })}` : "";
      const tierPending = syncedLines.filter((line) => line.purchase_qty_recheck_required).length;
      const tierNotice = tierPending
        ? locale === "tr" ? ` ${tierPending} satırda adet kademesi için güncel tedarikçi fiyatını doğrulayın.` : ` Verify the current quantity-tier supplier price on ${tierPending} lines.`
        : "";
      const message = `${t("sales.orders.resyncCodeChanges", { count: codeChanges })} ${t("sales.orders.resyncDiscontinuedCount", { count: discontinuedCount })}${replacementPriceMessage} ${t("sales.orders.resyncPriceSummary", summary)}${preservedOtherPrices ? ` ${t("sales.orders.resyncOtherPricesPreserved")}` : ""}${tierNotice}`;
      setBuilderStatus(message);
      if (summary.failed) actionFeedback.fail(message);
      else actionFeedback.succeed(message);
    } catch (caught) {
      if (started && !isCurrent()) return;
      actionFeedback.fail(documentNumberError(caught, locale, t("sales.orders.resyncFailed")));
    } finally {
      if (started && operation === resyncOperationRef.current) {
        resyncingCatalogRef.current = false;
        setResyncingCatalog(false);
      }
    }
  }

  function buildSalesOrderInput(status: "draft" | "confirmed") {
    return {
      id: selectedLocalSalesOrderId || undefined,
      sales_order_no: quoteNo.trim() || `SO-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Date.now().toString().slice(-4)}`,
      customer_name: resolvedCustomerName,
      customer_id: customerSelection === "__manual__" ? null : selectedCustomerProfile?.id ?? null,
      seller_company: sellerCompany.trim(),
      purchase_company: buyerInfo.trim(),
      quote_date: quoteDate,
      currency,
      customer_type: workbenchMode === "new" && hasCustomerPricingProfile ? effectiveCustomerType : customerType,
      shipping_cost: Number(String(shippingCost || "0").replace(",", ".")) || 0,
      discount_amount: Number(String(discountAmount || "0").replace(",", ".")) || 0,
      supplier_mode: supplierMode,
      preferred_supplier: "",
      seller_info: sellerInfo.trim(),
      buyer_info: buyerInfo.trim(),
      delivery_term: deliveryTerm.trim(),
      payment_terms: paymentTerms.trim(),
      packing_details: packingDetails.trim(),
      notes: quoteNotes.trim(),
      status,
      lines: quoteBuilderLines,
    };
  }

  function buildSalesOrderPayload(status: "draft" | "confirmed") {
    return buildLocalSalesOrder(buildSalesOrderInput(status));
  }

  function serializeSalesOrderForDirtyCheck(order: Partial<LocalSalesOrder> | null) {
    if (!order) return "";
    return JSON.stringify({
      sales_order_no: order.sales_order_no || "",
      customer_name: order.customer_name || "",
      customer_id: order.customer_id ?? null,
      seller_company: order.seller_company || "",
      purchase_company: order.purchase_company || "",
      quote_date: order.quote_date || "",
      currency: order.currency || "",
      customer_type: order.customer_type || "",
      shipping_cost: Number(order.shipping_cost || 0) || 0,
      discount_amount: Number(order.discount_amount || 0) || 0,
      supplier_mode: order.supplier_mode || "",
      seller_info: order.seller_info || "",
      buyer_info: order.buyer_info || "",
      delivery_term: order.delivery_term || "",
      payment_terms: order.payment_terms || "",
      packing_details: order.packing_details || "",
      notes: order.notes || "",
      status: order.status || "",
      lines: (order.lines || []).map((line) => ({
        requestedCode: line.requestedCode || "",
        resolvedCode: line.resolvedCode || "",
        brand: line.brand || "",
        description: line.description || "",
        qty: Number(line.qty || 0) || 0,
        oem_no: line.oem_no || "",
        hs_code: line.hs_code || "",
        origin: line.origin || "",
        weight_kg: line.weight_kg ?? null,
        supplier_name: line.supplier_name || "",
        explicit_supplier_choice_id: line.explicit_supplier_choice_id ?? null,
        supplier_override_keep_sell_price: Boolean(line.supplier_override_keep_sell_price),
        customer_price_basis_buy_price: line.customer_price_basis_buy_price ?? null,
        customer_price_basis_context_key: line.customer_price_basis_context_key ?? null,
        purchase_qty_recheck_required: Boolean(line.purchase_qty_recheck_required),
        moq: line.moq ?? null,
        order_multiple: line.order_multiple ?? null,
        stock_qty: line.stock_qty ?? null,
        valid_to: line.valid_to ?? null,
        buy_price: line.buy_price ?? null,
        sell_price: line.sell_price ?? null,
        price_date: line.price_date || "",
        notes: line.notes || "",
        has_product_conflict: Boolean(line.has_product_conflict),
        product_conflict_fields: line.product_conflict_fields || [],
      })),
    });
  }

  const salesOrderDraftSnapshot = useMemo(
    () => serializeSalesOrderForDirtyCheck(buildSalesOrderInput(currentLocalSalesOrder?.status === "confirmed" ? "confirmed" : "draft")),
    [
      currentLocalSalesOrder?.status,
      selectedLocalSalesOrderId,
      quoteNo,
      customerSelection,
      manualCustomerName,
      customerName,
      resolvedCustomerName,
      sellerCompany,
      buyerInfo,
      quoteDate,
      currency,
      customerType,
      shippingCost,
      discountAmount,
      supplierMode,
      sellerInfo,
      deliveryTerm,
      paymentTerms,
      packingDetails,
      quoteNotes,
      quoteBuilderLines,
    ],
  );
  const salesOrderHasUnsavedChanges = useMemo(() => {
    if (workbenchMode === "new") {
      return Boolean(
        quoteBuilderLines.length ||
          customerName.trim() ||
          resolvedCustomerName.trim() ||
          manualCustomerName.trim() ||
          quoteNotes.trim() ||
          discountAmount !== "0" ||
        shippingCost !== "0",
      );
    }
    // A persisted editor identity is not trusted until the tenant-scoped
    // order list has loaded and confirms that the order still exists. This
    // prevents a stale browser cache from blocking navigation on page entry.
    if (!localSalesOrdersLoaded) return false;
    if (!localSalesOrders.some((order) => order.id === selectedLocalSalesOrderId)) return false;
    return Boolean(selectedLocalSalesOrderId) && salesOrderDraftSnapshot !== salesOrderSourceSnapshot;
  }, [
    customerName,
    resolvedCustomerName,
    discountAmount,
    manualCustomerName,
    quoteBuilderLines.length,
    quoteNotes,
    salesOrderDraftSnapshot,
    salesOrderSourceSnapshot,
    selectedLocalSalesOrderId,
    shippingCost,
    workbenchMode,
    localSalesOrders,
    localSalesOrdersLoaded,
  ]);

  function assertWahlerQuantityPricesReady() {
    if (quoteBuilderLines.some(line => wahlerQuantityRequests.current.has(line.lineId))) {
      throw new Error(locale === "tr" ? "Wahler kademe fiyatı hesaplanıyor. Tamamlanınca tekrar deneyin." : "Wahler quantity pricing is still being calculated. Try again when it finishes.");
    }
  }

  function changeWahlerQuantity(row: QuoteBuilderLine, requestedQty: number) {
    const previousRequest = wahlerQuantityRequests.current.get(row.lineId);
    if (previousRequest !== undefined) clearTimeout(previousRequest);
    wahlerQuantityRequests.current.delete(row.lineId);

    function clearEdit() {
      setWahlerQuantityEdits(current => {
        const { [row.lineId]: _removed, ...rest } = current;
        return rest;
      });
    }

    if (requestedQty === row.qty) {
      clearEdit();
      return;
    }

    setWahlerQuantityEdits(current => ({ ...current, [row.lineId]: requestedQty }));
    const request = setTimeout(async () => {
      const adjustment = normalizeOrderQuantity(requestedQty, row);
      try {
        const code = row.resolvedCode || row.requestedCode;
        const priced = await buildBuilderLineWithTimeout({ code, brand: row.brand, qty: adjustment.corrected });
        if (wahlerQuantityRequests.current.get(row.lineId) !== request) return;
        const selected = row.supplierOptions.find((option, index) => `${option.supplier_name}-${index}` === row.selectedSupplierKey);
        const optionIndex = row.supplier_name
          ? priced.supplierOptions.findIndex(option => selected?.supplier_id
            ? option.supplier_id === selected.supplier_id
            : option.supplier_name === row.supplier_name)
          : 0;
        const option = priced.supplierOptions[optionIndex];
        const deferPrice = !customerPricingContextRef.current.hasCustomerProfile && (customerPricingContextRef.current.workbenchMode === "new" || row.customer_pricing_pending);
        if (wahlerPricingScopeRef.current !== wahlerPricingScope || !priced.found || confirmationSku(priced.resolvedCode) !== confirmationSku(code) || !isWahlerBrand(priced.brand)
            || option?.buy_price == null || (!deferPrice && option.sell_price == null && !row.supplier_override_keep_sell_price && !row.manual_sell_price)
            || normalizeOrderQuantity(adjustment.corrected, option).corrected !== adjustment.corrected) {
          throw new Error("Wahler quantity price could not be verified.");
        }

        setQuoteBuilderLines(current => current.map(item => {
          if (item.lineId !== row.lineId || item.supplier_name !== row.supplier_name
              || confirmationSku(item.resolvedCode || item.requestedCode) !== confirmationSku(code)) return item;
          return {
            ...item,
            qty: adjustment.corrected,
            requested_qty: adjustment.adjusted ? adjustment.requested : null,
            quantity_adjusted: adjustment.adjusted,
            quantity_adjustment_note: orderQuantityAdjustmentMessage(adjustment, (key, params) => t(key, params)),
            moq: option.moq ?? null,
            order_multiple: option.order_multiple ?? null,
            supplier_name: option.supplier_name,
            supplierOptions: priced.supplierOptions,
            supplier_options_qty: adjustment.corrected,
            purchase_qty_recheck_required: false,
            selectedSupplierKey: `${option.supplier_name}-${optionIndex}`,
            buy_price: option.buy_price,
            sell_price: item.manual_sell_price || (item.supplier_override_keep_sell_price && item.sell_price != null) ? item.sell_price : deferPrice ? null : priced.c_sell_price ?? option.sell_price,
            customer_pricing_pending: deferPrice && !item.manual_sell_price ? true : item.customer_pricing_pending,
            c_sell_price: item.supplier_override_keep_sell_price ? item.c_sell_price : priced.c_sell_price,
            price_date: option.price_date || "",
          };
        }));
      } catch {
        if (wahlerQuantityRequests.current.get(row.lineId) !== request) return;
        actionFeedback.fail(locale === "tr"
          ? "Wahler için bu adedin güncel kademe fiyatı doğrulanamadı. Satır önceki adet ve fiyatıyla kaldı."
          : "The Wahler tier price could not be verified for this quantity. The line kept its previous quantity and price.");
      } finally {
        if (wahlerQuantityRequests.current.get(row.lineId) === request) {
          wahlerQuantityRequests.current.delete(row.lineId);
          clearEdit();
        }
      }
    }, 300);
    wahlerQuantityRequests.current.set(row.lineId, request);
  }

  async function persistSalesOrderDraft() {
    if (resyncingCatalogRef.current || importingLinesRef.current || resolvingLineRef.current || catalogTransferInFlightRef.current) {
      throw new Error(locale === "tr" ? "Devam eden işlem tamamlanınca kaydedin." : "Wait for the current operation before saving.");
    }
    assertWahlerQuantityPricesReady();
    if (customerPricingIssue) throw new Error(customerPricingIssue);
    if (!quoteBuilderLines.length) {
      actionFeedback.fail(t("sales.orders.addLinesBeforeSavingDraft"));
      return null;
    }
    const saved = await upsertSalesOrder(buildSalesOrderPayload("draft"), selectedLocalSalesOrderId ? salesOrderSourceVersion : null);
    // Publish the committed identity and its row together. Selecting an id
    // absent from the previous summary list would trigger stale-cache cleanup.
    setLocalSalesOrders((current) => mergeSavedSalesOrder(current, saved));
    loadedSalesOrderIdRef.current = saved.id;
    setQuoteBuilderLines(hydrateSalesOrderLines(saved.lines, saved.id));
    setWorkbenchMode("existing");
    setSelectedLocalSalesOrderId(saved.id);
    setSelectedQuoteId("");
    onSelectedQuoteChange?.("");
    setSalesOrderSourceSnapshot(serializeSalesOrderForDirtyCheck(saved));
    setSalesOrderSourceVersion(saved.updated_at || "");
    let listRefreshFailed = false;
    try {
      await refreshLocalSalesOrders(saved.id, saved);
    } catch {
      listRefreshFailed = true;
    }
    // A delete may have committed while this save's list refresh was in flight.
    // Do not reopen the deleted order or replace the delete success message.
    if (deletedSalesOrderIdsRef.current.has(saved.id)) return null;
    setQuoteNo(saved.sales_order_no);
    setBuilderStatus(t("sales.orders.draftSavedAs", { salesOrderNo: saved.sales_order_no }) + (listRefreshFailed
      ? locale === "tr" ? " Liste yenilenemedi; sipariş kaydedildi. Listeyi tekrar açabilirsiniz." : " The order was saved, but the list could not refresh. You can reopen the list."
      : ""));
    return saved;
  }

  function applySupplierOption(item: QuoteBuilderLine, nextKey: string): QuoteBuilderLine {
    const selected = item.supplierOptions.find((option, index) => `${option.supplier_name}-${index}` === nextKey);
    if (!selected || nextKey === item.selectedSupplierKey) return item;
    const adjustment = normalizeOrderQuantity(item.qty, selected);
    const quantitySensitive = isWahlerBrand(item.brand) || selected.applied_min_quantity != null;
    return {
      ...item,
      supplier_override_keep_sell_price: true,
      explicit_supplier_choice_id: String(selected.supplier_id || "").trim() || null,
      customer_price_basis_buy_price: Object.prototype.hasOwnProperty.call(item, "customer_price_basis_buy_price")
        ? item.customer_price_basis_buy_price : item.buy_price,
      purchase_qty_recheck_required: quantitySensitive && (adjustment.adjusted
        || (item.purchase_qty_recheck_required === true && item.supplier_options_qty !== item.qty)),
      selectedSupplierKey: nextKey,
      qty: adjustment.corrected,
      requested_qty: adjustment.adjusted ? adjustment.requested : null,
      moq: selected.moq ?? null,
      order_multiple: selected.order_multiple ?? null,
      stock_qty: selected.stock_qty ?? null,
      valid_to: selected.valid_to ?? null,
      quantity_adjusted: adjustment.adjusted,
      quantity_adjustment_note: orderQuantityAdjustmentMessage(adjustment, (key, params) => t(key, params)),
      supplier_name: selected.supplier_name || "",
      buy_price: selected.buy_price ?? null,
      sell_price: item.sell_price,
      price_date: selected.price_date || "",
      notes: selected.notes || "",
    };
  }

  function chooseAttentionLineSupplier(lineId: string, nextKey: string) {
    const currentLine = quoteBuilderLinesRef.current.find(item => item.lineId === lineId);
    const nextOption = currentLine?.supplierOptions.find((option, index) => `${option.supplier_name}-${index}` === nextKey);
    if (!currentLine || !nextOption || currentLine.selectedSupplierKey === nextKey) return;
    const preview = normalizeOrderQuantity(currentLine.qty, nextOption);
    if (preview.adjusted && !window.confirm(locale === "tr"
      ? `Bu tedarikçinin asgari adet / sipariş katı nedeniyle miktar ${preview.requested} → ${preview.corrected} olarak değişecek. Satış birim fiyatı korunacak; satır toplamı değişecek. Devam edilsin mi?`
      : `This supplier's minimum / order multiple changes quantity from ${preview.requested} to ${preview.corrected}. The sales unit price stays the same, but the line total changes. Continue?`)) return;
    setQuoteBuilderLines((current) => current.map((item) => {
      if (item.lineId !== lineId) return item;
      const selected = item.supplierOptions.find((option, index) => `${option.supplier_name}-${index}` === nextKey);
      if (!selected || item.qty !== currentLine.qty || item.selectedSupplierKey !== currentLine.selectedSupplierKey) return item;
      return applySupplierOption(item, nextKey);
    }));
    setBuilderStatus(t("sales.orders.supplierChoiceSaveDraft") + (preview.adjusted && (isWahlerBrand(currentLine.brand) || nextOption.applied_min_quantity != null)
      ? locale === "tr" ? " Adet kademesi için güncel seçenekleri yenileyin." : " Refresh current options to verify the quantity-tier price."
      : ""));
  }

  const bulkSupplierOptions = useMemo(() => {
    const names = new Map<string, string>();
    quoteBuilderLines.forEach(line => line.supplierOptions.forEach(option => {
      if (!option.saved_order_offer && option.supplier_name && option.supplier_id && Number(option.buy_price) > 0) names.set(option.supplier_id, option.supplier_name);
    }));
    return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [quoteBuilderLines]);

  function chooseBulkSupplier() {
    const supplierId = bulkSupplierId.trim();
    if (!supplierId) return;
    const supplierName = bulkSupplierOptions.find(option => option.id === supplierId)?.name || supplierId;
    const choices = quoteBuilderLinesRef.current.flatMap(line => {
      const candidates = line.supplierOptions.map((option, index) => ({ option, index }))
        .filter(({ option }) => !option.saved_order_offer && option.supplier_id === supplierId && Number(option.buy_price) > 0);
      if (candidates.length !== 1) return [];
      const { option, index } = candidates[0];
      const key = `${option.supplier_name}-${index}`;
      if (key === line.selectedSupplierKey || refreshingSupplierLines[line.lineId]) return [];
      return [{ line, key, adjustment: normalizeOrderQuantity(line.qty, option) }];
    });
    const skipped = choices.filter(choice => choice.adjustment.adjusted);
    const eligible = choices.filter(choice => !choice.adjustment.adjusted);
    if (!eligible.length) {
      setBuilderStatus(skipped.length
        ? locale === "tr" ? `${skipped.length} satırda adet değişmesi gerekiyor; bu satırları tek tek seçin.` : `${skipped.length} lines need quantity changes; choose them individually.`
        : locale === "tr" ? "Uygun değiştirilecek satır bulunamadı." : "No eligible lines to change.");
      return;
    }
    const message = locale === "tr"
      ? `${supplierName} ${eligible.length} uygun satıra uygulanacak; satış birim fiyatları ve adetler korunacak.${skipped.length ? ` Adet değişimi gereken ${skipped.length} satır atlandı; bu satırları tek tek seçin.` : ""} Devam edilsin mi?`
      : `${supplierName} will be applied to ${eligible.length} eligible lines; sales unit prices and quantities stay unchanged.${skipped.length ? ` ${skipped.length} lines needing quantity changes were skipped; choose them individually.` : ""} Continue?`;
    if (!window.confirm(message)) return;
    const byLine = new Map(eligible.map(choice => [choice.line.lineId, choice]));
    setQuoteBuilderLines(current => current.map(item => {
      const choice = byLine.get(item.lineId);
      if (!choice || item.qty !== choice.line.qty || item.selectedSupplierKey !== choice.line.selectedSupplierKey) return item;
      return applySupplierOption(item, choice.key);
    }));
    setBuilderStatus(locale === "tr" ? `${eligible.length} satırın tedarikçisi değiştirildi; adetler ve satış birim fiyatları korundu. Taslağı kaydedin.${skipped.length ? ` ${skipped.length} satırı adet değişimi nedeniyle tek tek seçin.` : ""}` : `Supplier changed on ${eligible.length} lines; quantities and sales unit prices were kept. Save the draft.${skipped.length ? ` Choose ${skipped.length} quantity-adjusted lines individually.` : ""}`);
  }

  async function refreshLineSupplierOptions(row: QuoteBuilderLine) {
    if (refreshingSupplierLinesRef.current.has(row.lineId)) return;
    const request = Symbol(row.lineId);
    refreshingSupplierLinesRef.current.set(row.lineId, request);
    const generation = salesOrderLoadGenerationRef.current;
    const originalKey = row.selectedSupplierKey;
    const code = row.resolvedCode || row.requestedCode;
    setRefreshingSupplierLines(current => ({ ...current, [row.lineId]: true }));
    setBuilderStatus(locale === "tr" ? `${code}: tedarikçi seçenekleri aranıyor…` : `${code}: loading supplier options…`);
    try {
      const supplierOptions = await fetchCurrentSupplierOptionsForOrder({ code, brand: row.brand, quantity: row.qty });
      if (!isSalesOrderWorkCurrent(generation, salesOrderLoadGenerationRef.current)) return;
      if (!supplierOptions.length) {
        setBuilderStatus(locale === "tr" ? `${code}: güncel tedarikçi seçeneği bulunamadı; mevcut seçim korundu.` : `${code}: no current supplier options found; the saved choice was kept.`);
        return;
      }
      const latest = quoteBuilderLinesRef.current.find(item => item.lineId === row.lineId);
      if (!latest || latest.selectedSupplierKey !== originalKey || latest.supplier_name !== row.supplier_name
        || latest.buy_price !== row.buy_price || latest.qty !== row.qty || confirmationSku(latest.resolvedCode || latest.requestedCode) !== confirmationSku(code)) {
        setBuilderStatus(locale === "tr" ? `${code}: satır değiştiği için seçenekler uygulanmadı. Tekrar deneyin.` : `${code}: the line changed, so options were not applied. Try again.`);
        return;
      }
      const prior = row.supplierOptions.find((option, index) => `${option.supplier_name}-${index}` === originalKey);
      const matching = supplierOptions.findIndex(option => prior?.supplier_id
        ? option.supplier_id === prior.supplier_id
        : option.supplier_name.trim().toLowerCase() === row.supplier_name.trim().toLowerCase());
      const current = supplierOptions[matching];
      const isSameOffer = matching >= 0 && current.buy_price === row.buy_price
        && (current.moq ?? null) === (row.moq ?? null)
        && (current.order_multiple ?? null) === (row.order_multiple ?? null)
        && (current.stock_qty ?? null) === (row.stock_qty ?? null)
        && (current.valid_to ?? null) === (row.valid_to ?? null)
        && (current.price_date || "") === (row.price_date || "")
        && (current.notes || "") === (row.notes || "");
      const savedOffer = { ...(prior || {}), supplier_name: row.supplier_name, buy_price: row.buy_price,
        sell_price: row.sell_price, price_date: row.price_date || null, notes: row.notes || null,
        moq: row.moq ?? null, order_multiple: row.order_multiple ?? null,
        stock_qty: row.stock_qty ?? null, valid_to: row.valid_to ?? null, saved_order_offer: true };
      const nextOptions = isSameOffer ? supplierOptions : [savedOffer, ...supplierOptions];
      const nextIndex = isSameOffer ? matching : 0;
      const nextKey = `${nextOptions[nextIndex].supplier_name}-${nextIndex}`;
      setQuoteBuilderLines(currentLines => currentLines.map(item => {
        if (item.lineId !== row.lineId || item.selectedSupplierKey !== originalKey || item.supplier_name !== row.supplier_name
          || item.buy_price !== row.buy_price || item.qty !== row.qty || confirmationSku(item.resolvedCode || item.requestedCode) !== confirmationSku(code)) return item;
        return { ...item, supplierOptions: nextOptions, selectedSupplierKey: nextKey,
          supplier_options_qty: row.qty,
          purchase_qty_recheck_required: item.purchase_qty_recheck_required && !isSameOffer };
      }));
      setBuilderStatus(locale === "tr" ? `${code}: ${supplierOptions.length} güncel seçenek bulundu; mevcut alış ve satış fiyatı korundu. Seçiminizi yapabilirsiniz.` : `${code}: ${supplierOptions.length} current options found; purchase and sales prices were kept. Choose an option to update the supplier.`);
    } catch {
      if (isSalesOrderWorkCurrent(generation, salesOrderLoadGenerationRef.current)) setBuilderStatus(locale === "tr" ? `${code}: tedarikçi seçenekleri alınamadı; mevcut seçim korundu.` : `${code}: supplier options could not be loaded; the saved choice was kept.`);
    } finally {
      if (refreshingSupplierLinesRef.current.get(row.lineId) !== request) return;
      refreshingSupplierLinesRef.current.delete(row.lineId);
      if (isSalesOrderWorkCurrent(generation, salesOrderLoadGenerationRef.current)) setRefreshingSupplierLines(current => {
        const { [row.lineId]: _removed, ...rest } = current;
        return rest;
      });
    }
  }

  async function confirmSalesOrderNavigation(nextAction: () => void | Promise<void>) {
    if (resyncingCatalogRef.current) {
      actionFeedback.fail(locale === "tr" ? "Katalog eşitlemesi tamamlanınca başka siparişe geçin." : "Wait for catalog synchronization before changing orders.");
      return;
    }
    if (openingSalesOrderId) {
      invalidateSalesOrderAsyncWork();
      failedSalesOrderLoadIdRef.current = openingSalesOrderId;
      pendingSalesOrderLoadIdRef.current = "";
      cachedSalesOrderRestoreRef.current = "";
      setOpeningSalesOrderId("");
      actionFeedback.clear();
      await nextAction();
      return;
    }
    if (!salesOrderHasUnsavedChanges) {
      await nextAction();
      return;
    }
    if (!window.confirm(t("sales.orders.unsavedChangesPrompt", { draftLabel: currentDraftDisplayLabel }))) {
      return;
    }
    try {
      setSavingDraft(true);
      actionFeedback.begin(t("sales.orders.savingDraftBeforeLeaving", { draftLabel: currentDraftDisplayLabel }));
      const saved = await persistSalesOrderDraft();
      if (!saved) return;
      actionFeedback.succeed(t("sales.orders.draftSaved", { salesOrderNo: saved.sales_order_no }));
      await nextAction();
    } catch (caught) {
      actionFeedback.fail(documentNumberError(caught, locale, t("sales.orders.saveDraftFailed")));
    } finally {
      setSavingDraft(false);
    }
  }

  const builderColumns = useMemo(() => {
    const columns = [
      { key: "line", header: "#", render: (row: QuoteBuilderLine) => row.lineId.split("-").slice(-1)[0] },
      {
        key: "resolved",
        header: t("sales.orders.code"),
        render: (row: QuoteBuilderLine) => (
          <div>
            <div>{row.resolvedCode}</div>
            {row.codeChanged ? <div className="warning-text">{row.codeChangeWarning}</div> : null}
            {row.has_product_conflict ? (
              <span className="mark-badge mark-badge--danger sales-line-conflict-badge" title={t("sales.warnings.productDataConflict")}>
                {t("sales.orders.productReviewBadge")}
              </span>
            ) : null}
            {renderLifecycleBadge(t, row)}
          </div>
        ),
      },
      { key: "brand", header: t("sales.orders.brand"), render: (row: QuoteBuilderLine) => <BrandPill brand={row.brand} compact /> },
      { key: "name", header: t("sales.orders.description"), render: (row: QuoteBuilderLine) => row.description || "-" },
      ...(effectiveWorkbenchColumnVisibility.origin
        ? [{ key: "origin", header: t("sales.orders.origin"), render: (row: QuoteBuilderLine) => row.origin || "-" }]
        : []),
      {
        key: "qty",
        header: t("sales.orders.qty"),
        render: (row: QuoteBuilderLine) =>
          pdfView ? (
            row.qty
          ) : (
            <div>
              <input
                className="inline-edit-input inline-edit-input--qty"
                type="number"
                min={1}
                step={1}
                value={wahlerQuantityEdits[row.lineId] ?? row.qty}
                disabled={isWahlerBrand(row.brand) && (savingDraft || confirmingOrder || resyncingCatalog)}
                onChange={(event) => {
                  const nextQty = Math.max(1, Number(event.target.value || 1) || 1);
                  if (isWahlerBrand(row.brand)) {
                    changeWahlerQuantity(row, nextQty);
                    return;
                  }
                  setQuoteBuilderLines((current) =>
                    current.map((item) => {
                      if (item.lineId !== row.lineId) return item;
                      const adjustment = normalizeOrderQuantity(nextQty, item);
                      return {
                        ...item,
                        qty: adjustment.corrected,
                        requested_qty: adjustment.adjusted ? adjustment.requested : null,
                        quantity_adjusted: adjustment.adjusted,
                        quantity_adjustment_note: orderQuantityAdjustmentMessage(adjustment, (key, params) => t(key, params)),
                      };
                    }),
                  );
                }}
              />
              {wahlerQuantityEdits[row.lineId] !== undefined ? (
                <div className="info-text" role="status">{locale === "tr" ? "Kademe fiyatı hesaplanıyor…" : "Updating quantity price…"}</div>
              ) : null}
              {row.quantity_adjustment_note ? <div className="warning-text">{row.quantity_adjustment_note}</div> : null}
            </div>
          ),
      },
    ] as Array<{ key: string; header: string; render: (row: QuoteBuilderLine) => ReactNode }>;

    if (!pdfView && effectiveWorkbenchColumnVisibility.stock) {
      columns.push({
        key: "stock",
        header: t("sales.orders.stock"),
        render: (row: QuoteBuilderLine) =>
          renderInventoryAvailabilityBadge(t, inventoryAvailabilityLookup, {
            brand: row.brand,
            qty: row.qty,
            resolvedCode: row.resolvedCode,
            requestedCode: row.requestedCode,
          }),
      });
      if (effectiveWorkbenchColumnVisibility.supplierOption) {
        columns.push({
          key: "supplierOption",
          header: t("sales.orders.purchaseOption"),
          render: (row: QuoteBuilderLine) => (
            <div>
            <select
              className="inline-edit-input"
              value={row.selectedSupplierKey}
              aria-label={`${row.resolvedCode || row.requestedCode} ${t("sales.orders.purchaseOption")}`}
              title={row.supplierOptions.find((option, index) => `${option.supplier_name}-${index}` === row.selectedSupplierKey)?.notes || ""}
              disabled={wahlerQuantityEdits[row.lineId] !== undefined || Boolean(refreshingSupplierLines[row.lineId]) || currentLocalSalesOrder?.status === "confirmed" || savingDraft || confirmingOrder}
              onChange={(event) => chooseAttentionLineSupplier(row.lineId, event.target.value)}
            >
              {!row.supplierOptions.length ? <option value="">{row.supplier_name || (locale === "tr" ? "Seçenek yok" : "No options")}</option> : null}
              {row.supplierOptions.map((option, index) => {
                const optionKey = `${option.supplier_name}-${index}`;
                return (
                  <option key={optionKey} value={optionKey}>
                    {option.supplier_name}{option.saved_order_offer ? (locale === "tr" ? " (siparişteki)" : " (on order)") : ""} · {t("sales.orders.buy")} {option.buy_price == null ? "—" : formatMoney(option.buy_price, currency)}{option.moq ? ` · MOQ ${option.moq}` : ""}{option.order_multiple && option.order_multiple > 1 ? ` · ×${option.order_multiple}` : ""}{option.applied_min_quantity ? ` · ${option.applied_min_quantity}+` : ""}
                  </option>
                );
              })}
            </select>
            {row.purchase_qty_recheck_required ? <div className="warning-text" role="status">{locale === "tr" ? "Adet kademesi değişti; güncel seçenekleri yenileyin ve fiyatı seçin." : "Quantity tier changed; refresh options and select the price."}</div> : null}
            {currentLocalSalesOrder?.status !== "confirmed" ? <button type="button" className="button button--secondary button--compact" disabled={Boolean(refreshingSupplierLines[row.lineId]) || savingDraft || confirmingOrder}
              onClick={() => void refreshLineSupplierOptions(row)} aria-label={`${row.resolvedCode || row.requestedCode} ${locale === "tr" ? "güncel tedarikçileri getir" : "load current suppliers"}`}>
              {refreshingSupplierLines[row.lineId] ? (locale === "tr" ? "Aranıyor…" : "Loading…") : (locale === "tr" ? "Güncel seçenekler" : "Current options")}
            </button> : null}
            </div>
          ),
        });
      }
      if (effectiveWorkbenchColumnVisibility.supplier) {
        columns.push({ key: "supplier", header: t("sales.orders.supplier"), render: (row: QuoteBuilderLine) => row.supplier_name || "-" });
      }
      if (effectiveWorkbenchColumnVisibility.buy) {
        columns.push({ key: "buy", header: t("sales.orders.buy"), render: (row: QuoteBuilderLine) => formatMoney(row.buy_price, currency) });
      }
      if (effectiveWorkbenchColumnVisibility.buyTotal) {
        columns.push({ key: "buyTotal", header: t("sales.orders.buyTotal"), render: (row: QuoteBuilderLine) => formatMoney(roundMoney(toNumber(row.buy_price) * row.qty), currency) });
      }
    }

    columns.push({
      key: "sell",
      header: pdfView ? t("sales.orders.unitPrice") : t("sales.orders.sell"),
      render: (row: QuoteBuilderLine) =>
        pdfView ? (
          row.sell_price == null ? "—" : formatMoney(row.sell_price, currency)
        ) : (
          <input
            className="inline-edit-input"
            type="number"
            min={0}
            step="0.01"
            value={row.sell_price ?? ""}
            onChange={(event) => {
              const raw = event.target.value;
              const nextValue = raw === "" ? null : roundMoney(Number(raw.replace(",", ".")) || 0);
              setQuoteBuilderLines((current) =>
                current.map((item) =>
                  item.lineId !== row.lineId
                    ? item
                    : {
                        ...item,
                        sell_price: nextValue,
                        manual_sell_price: true,
                      },
                ),
              );
            }}
          />
        ),
    });
    columns.push({ key: "sellTotal", header: t("sales.orders.lineTotal"), render: (row: QuoteBuilderLine) => row.sell_price == null ? "—" : formatMoney(roundMoney(toNumber(row.sell_price) * row.qty), currency) });

    if (!pdfView && effectiveWorkbenchColumnVisibility.profit) {
      columns.push({
        key: "profit",
        header: t("sales.orders.profit"),
        render: (row: QuoteBuilderLine) => row.sell_price == null ? "—" : formatMoney(roundMoney((toNumber(row.sell_price) - toNumber(row.buy_price)) * row.qty), currency),
      });
    }
    if (!pdfView && effectiveWorkbenchColumnVisibility.margin) {
      columns.push({
        key: "margin",
        header: t("sales.orders.marginPercent"),
        render: (row: QuoteBuilderLine) => {
          const sellTotal = toNumber(row.sell_price) * row.qty;
          const profit = (toNumber(row.sell_price) - toNumber(row.buy_price)) * row.qty;
          return sellTotal > 0 ? `${roundMoney((profit / sellTotal) * 100)}%` : "-";
        },
      });
    }
    if (!pdfView && effectiveWorkbenchColumnVisibility.date) {
      columns.push({ key: "date", header: t("sales.orders.priceDate"), render: (row: QuoteBuilderLine) => formatDate(row.price_date) });
    }

    columns.push({
      key: "actions",
      header: t("common.actions"),
      render: (row: QuoteBuilderLine) => (
        <div className="inline-actions">
          <Button variant="secondary" className="button--compact danger-button" onClick={() => setQuoteBuilderLines((current) => current.filter((item) => item.lineId !== row.lineId))}>
            {t("common.delete")}
          </Button>
        </div>
      ),
    });

    return columns;
  }, [currency, customerType, pdfView, effectiveMarginA, effectiveMarginB, inventoryAvailabilityLookup, effectiveWorkbenchColumnVisibility, t, locale, wahlerQuantityEdits, shouldUseCPricePricing, wahlerPricingScope, savingDraft, confirmingOrder, resyncingCatalog, hasCustomerPricingProfile, workbenchMode, refreshingSupplierLines, currentLocalSalesOrder?.status]);

  const attentionColumns = useMemo(
    () => [
      { key: "code", header: t("sales.orders.code"), render: (row: QuoteBuilderLine) => row.resolvedCode || row.requestedCode || "-" },
      { key: "brand", header: t("sales.orders.brand"), render: (row: QuoteBuilderLine) => <BrandPill brand={row.brand} compact /> },
      { key: "description", header: t("sales.orders.description"), render: (row: QuoteBuilderLine) => row.description || "-" },
      { key: "qty", header: t("sales.orders.qty"), render: (row: QuoteBuilderLine) => row.qty },
      {
        key: "supplierChoice",
        header: t("sales.orders.purchaseOption"),
        render: (row: QuoteBuilderLine) => row.supplierOptions.length > 1 ? (
          <select className="inline-edit-input" value={row.selectedSupplierKey}
            aria-label={`${row.resolvedCode || row.requestedCode} ${t("sales.orders.purchaseOption")}`}
            disabled={Boolean(refreshingSupplierLines[row.lineId]) || currentLocalSalesOrder?.status === "confirmed" || savingDraft || confirmingOrder}
            onChange={(event) => chooseAttentionLineSupplier(row.lineId, event.target.value)}>
            {row.supplierOptions.map((option, index) => (
              <option key={`${option.supplier_name}-${index}`} value={`${option.supplier_name}-${index}`}>
                {option.supplier_name}{option.saved_order_offer ? (locale === "tr" ? " (siparişteki)" : " (on order)") : ""} · {t("sales.orders.buy")} {option.buy_price == null ? "—" : formatMoney(option.buy_price, currency)}{option.moq ? ` · MOQ ${option.moq}` : ""}{option.order_multiple && option.order_multiple > 1 ? ` · ×${option.order_multiple}` : ""}
              </option>
            ))}
          </select>
        ) : `${row.supplier_name || "-"} · ${isMissingDocumentPrice(row.buy_price) ? "—" : formatMoney(row.buy_price, currency)}`,
      },
      {
        key: "issues",
        header: t("sales.orders.issue"),
        render: (row: QuoteBuilderLine) => (
          <div className="document-marks document-marks--compact">
            {getQuoteBuilderLineIssues(t, row).filter((issue) => issue !== t("sales.warnings.productDataConflict")).map((issue) => (
              <span
                key={`${row.lineId}-${issue}`}
                className={`mark-badge ${
                  issue === t("sales.warnings.discontinued") || issue.startsWith(t("sales.warnings.productDataConflict"))
                    ? "mark-badge--danger"
                    : issue === t("sales.warnings.replacement")
                      ? "mark-badge--accent"
                      : "mark-badge--info"
                }`}
              >
                {issue}
              </span>
            ))}
          </div>
        ),
      },
      { key: "sell", header: t("sales.orders.sell"), render: (row: QuoteBuilderLine) => isMissingDocumentPrice(row.sell_price) ? "—" : formatMoney(row.sell_price, currency) },
    ],
    [currency, t, customerType, effectiveMarginA, effectiveMarginB, shouldUseCPricePricing, hasCustomerPricingProfile, workbenchMode, refreshingSupplierLines, currentLocalSalesOrder?.status, savingDraft, confirmingOrder, locale],
  );

  async function buildBuilderLine(
    input: { code: string; brand: string; qty: number },
    options?: {
      referenceMatch?: CodeReferenceMatch | null;
      cPriceMap?: Map<string, number>;
      includeSupplierOptions?: boolean;
    },
  ) {
    if (customerPricingContextRef.current.pricingBlocked) throw new Error(customerPricingIssue);
    const candidateReferenceMatch = options?.referenceMatch ?? (await findCodeReferenceMatch({ code: input.code, brand: input.brand || "" }));
    const referenceMatch = candidateReferenceMatch
      && confirmationSku(candidateReferenceMatch.old_code) === confirmationSku(input.code)
      ? candidateReferenceMatch : null;
    const codeToResolve = referenceMatch?.new_code || input.code;
    const { resolved, supplierOptions } = await resolveQuoteLine({
      code: codeToResolve,
      brand: input.brand || "",
      customerType: customerPricingContextRef.current.customerType,
      marginA: customerPricingContextRef.current.marginA,
      marginB: customerPricingContextRef.current.marginB,
      includeSupplierOptions: options?.includeSupplierOptions,
      quantity: input.qty,
      calculateSellPrice: customerPricingContextRef.current.hasCustomerProfile && !customerPricingContextRef.current.pricingBlocked,
    });

    let cSellPrice: number | null = null;
    if (shouldUseCPricePricing && customerPricingContextRef.current.hasCustomerProfile) {
      const cPriceMap =
        options?.cPriceMap ||
        (await fetchCPriceMapForRows([
          {
            brand: resolved.brand || input.brand || "",
            product_code: resolved.product_code || codeToResolve,
          },
        ]));

      cSellPrice = getCPriceForRow(cPriceMap, {
        brand: resolved.brand || input.brand || "",
        product_code: resolved.product_code || codeToResolve,
      });
    }

    const effectiveSupplierOptions =
      supplierOptions.length
        ? supplierOptions
        : resolved.found && (resolved.supplier_name || resolved.buy_price != null || resolved.sell_price != null)
          ? [
              {
                supplier_id: resolved.supplier_id || null,
                supplier_name: resolved.supplier_name || "",
                buy_price: resolved.buy_price ?? null,
                price_date: resolved.price_date || null,
                sell_price: shouldUseCPricePricing ? cSellPrice ?? resolved.sell_price ?? null : resolved.sell_price ?? null,
                notes: resolved.notes || null,
              },
            ]
          : [];

    const selectedKey = effectiveSupplierOptions[0] ? `${effectiveSupplierOptions[0].supplier_name}-0` : "";
    const initialBuyPrice = resolved.buy_price ?? effectiveSupplierOptions[0]?.buy_price ?? null;
    const initialSupplierName = resolved.supplier_name || effectiveSupplierOptions[0]?.supplier_name || "";
    const priceVerified = isVerifiedNewSupplierPrice(resolved, supplierOptions[0], {
      code: codeToResolve, brand: input.brand, quantity: input.qty, buyPrice: initialBuyPrice, supplierName: initialSupplierName,
    });

    return {
      lineId: nextLineId(),
      requestedCode: input.code,
      resolvedCode: resolved.product_code || codeToResolve,
      brand: resolved.brand || input.brand || "",
      description: resolved.description || "",
      qty: input.qty,
      oem_no: resolved.oem_no || "",
      hs_code: resolved.hs_code || "",
      origin: resolved.origin || "",
      weight_kg: resolved.weight_kg ?? null,
      supplier_name: initialSupplierName,
      buy_price: initialBuyPrice,
      sell_price: shouldUseCPricePricing
        ? cSellPrice ?? resolved.sell_price ?? effectiveSupplierOptions[0]?.sell_price ?? null
        : resolved.sell_price ?? effectiveSupplierOptions[0]?.sell_price ?? null,
      c_sell_price: cSellPrice,
      manual_sell_price: false,
      customer_pricing_pending: !customerPricingContextRef.current.hasCustomerProfile,
      price_date: resolved.price_date || effectiveSupplierOptions[0]?.price_date || "",
      notes: resolved.notes || effectiveSupplierOptions[0]?.notes || "",
      found: resolved.found === true,
      codeChanged: Boolean(referenceMatch),
      codeChangeWarning: referenceMatch
        ? `${t("sales.warnings.changedCode", {
            oldCode: referenceMatch.old_code,
            newCode: referenceMatch.new_code,
          })}${referenceMatch.reason ? ` ${referenceMatch.reason}` : ""}`
        : "",
      lifecycle_status: resolved.lifecycle_status ?? "active",
      lifecycle_note: resolved.lifecycle_note ?? null,
      lifecycle_warning: resolved.lifecycle_warning ?? null,
      has_product_conflict: resolved.has_product_conflict === true,
      product_conflict_fields: Array.isArray(resolved.product_conflict_fields) ? resolved.product_conflict_fields : [],
      supplierOptions: effectiveSupplierOptions,
      selectedSupplierKey: selectedKey,
      ...(priceVerified ? { purchase_qty_recheck_required: false, supplier_options_qty: input.qty } : {}),
    } satisfies QuoteBuilderLine;
  }

  async function buildBuilderLineWithTimeout(
    input: { code: string; brand: string; qty: number },
    timeoutMs = 12000,
    options?: {
      referenceMatch?: CodeReferenceMatch | null;
      cPriceMap?: Map<string, number>;
      includeSupplierOptions?: boolean;
    },
  ) {
    return await Promise.race([
      buildBuilderLine(input, options),
      new Promise<QuoteBuilderLine>((_, reject) => {
        window.setTimeout(() => reject(new Error(`Timed out while resolving ${input.code}.`)), timeoutMs);
      }),
    ]);
  }

  async function buildImportLines(
    rows: QuoteImportRow[],
    onChunkResolved?: (resolvedLines: QuoteBuilderLine[], detail: { processedRows: number; totalRows: number }) => void,
    isCurrent: () => boolean = () => true,
  ) {
    if (customerPricingContextRef.current.pricingBlocked) throw new Error(customerPricingIssue);
    const batches = chunkRows(rows, SALES_ORDER_IMPORT_CHUNK_SIZE);
    const allLines: QuoteBuilderLine[] = [];
    let processedRows = 0;

    for (const batch of batches) {
      if (!isCurrent()) break;
      const resolvedLines = await batchResolveQuoteImportRows({
        rows: batch,
        customerType: customerPricingContextRef.current.customerType,
        marginA: customerPricingContextRef.current.marginA,
        marginB: customerPricingContextRef.current.marginB,
        calculateSellPrice: customerPricingContextRef.current.hasCustomerProfile && !customerPricingContextRef.current.pricingBlocked,
      });
      if (!isCurrent()) break;
      processedRows += batch.length;
      allLines.push(...resolvedLines);
      onChunkResolved?.(resolvedLines, {
        processedRows,
        totalRows: rows.length,
      });
      // Leave a small gap between read batches so a large sales-order import
      // does not compete with catalog/supplier workers for the same indexes.
      if (processedRows < rows.length) {
        await new Promise((resolve) => window.setTimeout(resolve, 150));
      }
    }

    return allLines;
  }

  function clearOeSearch() {
    oeSearchGenerationRef.current += 1;
    setOeCandidates([]);
    setOeSearchMessage("");
    setSearchingOe(false);
  }

  useEffect(() => {
    // Invalidate results (and in-flight responses) when the query or brand changes.
    clearOeSearch();
  }, [quoteCode, quoteBrand, quoteBrandSelection]);

  async function handleSearchOe() {
    const code = quoteCode.trim();
    const brand = getSelectedBrandValue(quoteBrandSelection, quoteBrand);
    if (normalizePartCode(code).length < 3) {
      setOeSearchMessage(locale === "tr" ? "En az 3 harf veya rakam içeren bir OE numarası girin." : "Enter an OE number with at least 3 letters or digits.");
      return;
    }
    const generation = ++oeSearchGenerationRef.current;
    setOeCandidates([]);
    setSearchingOe(true);
    setOeSearchMessage(locale === "tr" ? "OE numarasına bağlı ürünler aranıyor…" : "Searching products linked to this OE number…");
    try {
      const rows: SalesOrderOeCandidate[] = [];
      const pageSize = 50;
      const maxPages = 20;
      let hasMore = false;
      for (let page = 1; page <= maxPages; page += 1) {
        const batch = await callAppRpc<SalesOrderOeCandidate[]>("sales_order_exact_oe_candidates", {
          input_oe: code,
          input_brand: brand,
          input_page: page,
          input_page_size: pageSize,
        });
        if (generation !== oeSearchGenerationRef.current) return;
        rows.push(...batch);
        hasMore = Boolean(batch.at(-1)?.has_more);
        if (!hasMore || !batch.length) break;
      }
      const candidates = selectExactOeCandidates(rows, code);
      setOeCandidates(candidates);
      setOeSearchMessage(hasMore
        ? locale === "tr" ? "Sonuçlar çok fazla; liste eksik olabilir. Marka seçip yeniden arayın." : "There are too many results; the list may be incomplete. Select a brand and search again."
        : candidates.length
          ? locale === "tr" ? `${candidates.length} ürün bulundu. Siparişe eklemek için bir ürün seçin.` : `${candidates.length} products found. Select a product to add it to the order.`
          : locale === "tr" ? "Bu OE numarasına bağlı ürün bulunamadı." : "No products linked to this OE number were found.");
    } catch (caught) {
      if (generation !== oeSearchGenerationRef.current) return;
      const reason = caught instanceof Error ? caught.message : "";
      setOeSearchMessage(locale === "tr" ? `OE araması tamamlanamadı${reason ? `: ${reason}` : "."}` : `OE search failed${reason ? `: ${reason}` : "."}`);
    } finally {
      if (generation === oeSearchGenerationRef.current) setSearchingOe(false);
    }
  }

  function selectOeCandidate(row: SalesOrderOeCandidate) {
    // Use the chosen manufacturer's real SKU and brand for the existing price
    // resolver; an OE identifier itself is never used to choose a supplier.
    setQuoteCode(row.product_code);
    const brandOption = brandOptions.find((option) => normalizeBrandKey(option.value) === normalizeBrandKey(row.brand));
    setQuoteBrandSelection(brandOption?.value || "__manual__");
    setQuoteBrand(row.brand);
    clearOeSearch();
    setBuilderStatus(locale === "tr" ? `${row.brand} ${row.product_code} seçildi. Fiyatı getirmek ve satırı eklemek için “Yeni satır ekle”ye basın.` : `${row.brand} ${row.product_code} selected. Press “Add new row” to retrieve its price and add it.`);
  }

  async function handleResolveQuoteLine() {
    if (resyncingCatalogRef.current || importingLinesRef.current || resolvingLineRef.current || catalogTransferInFlightRef.current) {
      actionFeedback.fail(locale === "tr" ? "Devam eden işlem tamamlanınca satırı ekleyin." : "Wait for the current operation before adding a line.");
      return;
    }
    const code = quoteCode.trim();
    const brand = getSelectedBrandValue(quoteBrandSelection, quoteBrand);
    const qty = Math.max(1, Number(quoteQty || "1") || 1);
    if (!code) {
      setBuilderStatus(t("sales.orders.enterProductCodeFirst"));
      return;
    }
    if (!brand) {
      const message = t("sales.orders.selectBrandFirst");
      setBuilderStatus(message);
      actionFeedback.fail(message);
      return;
    }

    const workspaceGeneration = salesOrderLoadGenerationRef.current;
    const operation = ++resolveOperationRef.current;
    const isCurrent = () => operation === resolveOperationRef.current && isSalesOrderWorkCurrent(workspaceGeneration, salesOrderLoadGenerationRef.current);
    resolvingLineRef.current = true;
    try {
      setBuilderStatus(t("sales.orders.resolvingQuoteLine"));
      setResolvingLine(true);
      actionFeedback.begin(t("sales.orders.resolvingQuoteLineFor", { code }));
      const line = await buildBuilderLine({ code, brand, qty });
      if (!isCurrent()) return;
      setQuoteBuilderLines((current) => !isCurrent() ? current : [applySalesOrderCustomerPricing([line], { ...customerPricingContextRef.current, workbenchMode: "new" })[0], ...current]);
      setBuilderStatus(
        line.found
          ? line.lifecycle_status === "discontinued"
            ? t("sales.orders.resolvedWithDiscontinued", { code, resolvedCode: line.resolvedCode })
            : t("sales.orders.resolvedSuccessfully", { code })
          : t("sales.orders.noSystemMatch", { code }),
      );
      line.found ? actionFeedback.succeed(t("sales.orders.resolvedSuccessfully", { code })) : actionFeedback.fail(t("sales.orders.noSystemMatch", { code }));
      setQuoteCode("");
      setQuoteBrand("");
      setQuoteBrandSelection("");
      setQuoteQty("1");
    } catch (caught) {
      if (!isCurrent()) return;
      const message = caught instanceof Error ? caught.message : t("sales.orders.quoteResolveFailed");
      setBuilderStatus(message);
      actionFeedback.fail(message);
    } finally {
      if (operation === resolveOperationRef.current) {
        resolvingLineRef.current = false;
        setResolvingLine(false);
      }
    }
  }

  async function handleImportQuoteFile(file: File) {
    // A saved order is an existing commercial document. File imports are
    // permitted only while composing a new order; saved orders remain editable
    // through the individual add-line action.
    if (workbenchModeRef.current !== "new" || selectedLocalSalesOrderId || externalSelectedSalesOrderId) {
      actionFeedback.fail(locale === "tr" ? "Kaydedilmiş siparişe dosya yüklenemez. Ürünleri tek tek ekleyebilirsiniz." : "Files cannot be imported into a saved order. Add products individually.");
      if (importRef.current) importRef.current.value = "";
      return;
    }
    if (resyncingCatalogRef.current || importingLinesRef.current || resolvingLineRef.current || catalogTransferInFlightRef.current) {
      actionFeedback.fail(locale === "tr" ? "Devam eden işlem tamamlanınca dosyayı yükleyin." : "Wait for the current operation before importing a file.");
      if (importRef.current) importRef.current.value = "";
      return;
    }
    const workspaceGeneration = salesOrderLoadGenerationRef.current;
    const operation = ++importOperationRef.current;
    const isCurrent = () => operation === importOperationRef.current && isSalesOrderWorkCurrent(workspaceGeneration, salesOrderLoadGenerationRef.current);
    importingLinesRef.current = true;
    try {
      if (!/\.csv$|\.txt$|\.tsv$/i.test(file.name)) {
        throw new Error(t("sales.orders.importCsvTsvOnly"));
      }
      setImportingLines(true);
      actionFeedback.begin(t("sales.orders.importingQuoteFile", { fileName: file.name }));
      const rows = parseQuoteImportRows(await file.text());
      if (!isCurrent()) return;
      if (!rows.length) {
        throw new Error(t("sales.orders.noQuoteRowsFound"));
      }
      const activeBrandOptions = await getActiveBrandOptions(brandOptions);
      if (!isCurrent()) return;
      const brandLookup = buildBrandLookup(activeBrandOptions);
      const selectedBrand = getSelectedBrandValue(quoteBrandSelection, quoteBrand);
      const fallbackBrand = selectedBrand || inferredContextBrand || inferBrandFromFilename(file.name, activeBrandOptions);
      const normalizedRows = rows.map((row) => ({
        ...row,
        brand: normalizeBrandName(row.brand || fallbackBrand),
      }));
      const missingBrandCount = normalizedRows.filter((row) => !row.brand.trim()).length;
      if (missingBrandCount) {
        throw new Error(t("sales.orders.importBrandRequired"));
      }
      const resolvedRows = normalizedRows.map((row) => ({
        ...row,
        brandResolution: resolveCanonicalBrandName(row.brand, brandLookup),
      }));
      const unknownBrands = Array.from(
        new Set(
          resolvedRows
            .filter((row) => !row.brandResolution.found)
            .map((row) => row.brandResolution.resolvedName || row.brand),
        ),
      );
      if (unknownBrands.length) {
        throw new Error(`Brand not found: ${unknownBrands.join(", ")}. Please check before upload.`);
      }
      const canonicalRows = resolvedRows.map(({ brandResolution, ...row }) => ({
        ...row,
        brand: brandResolution.canonicalName,
      }));
      setBuilderStatus(t("sales.orders.importingAndPricing", { count: canonicalRows.length.toLocaleString("en-US") }));
      let importedDiscontinuedCount = 0;
      const hydratedLines = await buildImportLines(canonicalRows, (resolvedLines, progress) => {
        if (!isCurrent()) return;
        importedDiscontinuedCount += resolvedLines.filter((line) => line.lifecycle_status === "discontinued").length;
        setQuoteBuilderLines((current) => !isCurrent() ? current : [...current, ...applySalesOrderCustomerPricing(resolvedLines, { ...customerPricingContextRef.current, workbenchMode: "new" })]);
        setBuilderStatus(t("sales.orders.importProgress", { processed: progress.processedRows.toLocaleString("en-US"), total: progress.totalRows.toLocaleString("en-US") }));
      }, isCurrent);
      if (!isCurrent()) return;
      setBuilderStatus(
        !customerPricingContextRef.current.hasCustomerProfile
          ? locale === "tr" ? `${hydratedLines.length} satır yüklendi. Satış fiyatları müşteri seçildiğinde hesaplanır.` : `${hydratedLines.length} lines loaded. Sales prices are calculated after selecting a customer.`
          : importedDiscontinuedCount
          ? t("sales.orders.importPricingReadyWithDiscontinued", {
              count: hydratedLines.length.toLocaleString("en-US"),
              discontinuedCount: importedDiscontinuedCount.toLocaleString("en-US"),
            })
          : t("sales.orders.importPricingReady", { count: hydratedLines.length.toLocaleString("en-US") }),
      );
      actionFeedback.succeed(!customerPricingContextRef.current.hasCustomerProfile
        ? locale === "tr" ? `${hydratedLines.length} satır yüklendi. Satış fiyatları için müşteri seçin.` : `${hydratedLines.length} lines loaded. Select a customer for sales prices.`
        : t("sales.orders.importedLinesWithPricing", { count: hydratedLines.length.toLocaleString("en-US") }));
    } catch (caught) {
      if (!isCurrent()) return;
      const message = caught instanceof Error ? caught.message : t("sales.orders.salesOrderImportFailed");
      setBuilderStatus(message);
      actionFeedback.fail(message);
    } finally {
      if (operation === importOperationRef.current) {
        importingLinesRef.current = false;
        setImportingLines(false);
        if (importRef.current) importRef.current.value = "";
      }
    }
  }

  async function handleExportQuoteXlsx() {
    if (hasIncompleteSalesPrices) {
      actionFeedback.fail(locale === "tr" ? "Excel oluşturmadan önce bekleyen satış fiyatlarını tamamlayın." : "Complete pending sales prices before exporting.");
      return;
    }
    setExportingXlsx(true);
    try {
      actionFeedback.begin("Checking Sales Order totals and preparing Excel...");
      const model = buildDocumentWorksheet({
        kind: "sales-order", audience: "admin", number: quoteNo || "sales-order-draft",
        party: resolvedCustomerName, currency, date: quoteDate,
        status: currentLocalSalesOrder?.status || String(detail.quote?.status || "draft"),
        lines: quoteBuilderLines.map((line) => ({
          code: line.resolvedCode, brand: line.brand, description: line.description,
          qty: line.qty, unitPrice: Number(line.sell_price || 0),
          origin: line.origin, weight: line.weight_kg, tariff: line.hs_code,
          oldCode: line.codeChanged && line.requestedCode !== line.resolvedCode ? line.requestedCode : "",
          lifecycleStatus: line.lifecycle_status,
          productNotice: buildSalesOrderPrintAlerts(line).map((alert) => alert.text).join(" | "),
        })),
        shipping: draftTotals.shipping, discount: draftTotals.discount, total: draftTotals.totalAmount,
      });
      const blob = await buildXlsxBlobAsync("Sales Order", model.rows, model.numericColumns, model.options);
      downloadBlob(`${(quoteNo || "sales-order-draft").replace(/[^a-z0-9_-]+/gi, "-")}.xlsx`, blob);
      actionFeedback.succeed("Sales order Excel is ready. Choose where to save it in the file-ready box.");
    } catch (caught) {
      actionFeedback.fail(caught instanceof Error ? caught.message : "Sales order Excel export failed");
    } finally { setExportingXlsx(false); }
  }

  async function handleExportPurchaseAnalysis() {
    if (!isSuperadminRole(appRole) || exportingPurchaseAnalysis) return;
    setExportingPurchaseAnalysis(true);
    const tr = locale === "tr";
    try {
      const lines = quoteBuilderLines.map(l => ({code:l.resolvedCode || l.requestedCode,brand:l.brand,description:l.description,
        qty:l.qty,supplier:l.supplier_name,buyPrice:l.buy_price,sellPrice:l.sell_price}));
      actionFeedback.begin(tr ? "Güncel tedarikçi alış fiyatları yükleniyor…" : "Loading current supplier buy prices…");
      const offers = await loadSalesPurchaseAnalysisOffers(lines,args => callAppRpc("sales_order_purchase_analysis_options",args),
        count => actionFeedback.begin(tr ? `Alış fiyatları: ${count}/${lines.length} satır` : `Buy prices: ${count}/${lines.length} lines`));
      const model = buildSalesPurchaseAnalysis({number:quoteNo || "sales-order-draft",currency,lines,offers,generatedAt:new Date().toISOString()});
      const blob = await buildXlsxBlobAsync("Purchase analysis",model.rows,model.numericColumns,model.options);
      downloadBlob(`${(quoteNo || "sales-order-draft").replace(/[^a-z0-9_-]+/gi,"-")}-purchase-analysis.xlsx`,blob);
      actionFeedback.succeed(tr ? "Alış alternatifleri Excel dosyası hazır." : "Purchase alternatives Excel is ready.");
    } catch(caught) {
      actionFeedback.fail(caught instanceof Error ? caught.message : (tr ? "Alış analizi hazırlanamadı." : "Purchase analysis export failed."));
    } finally {setExportingPurchaseAnalysis(false);}
  }

  function handlePrintDraftPdf() {
    if (hasIncompleteSalesPrices) {
      actionFeedback.fail(locale === "tr" ? "PDF oluşturmadan önce bekleyen satış fiyatlarını tamamlayın." : "Complete pending sales prices before printing.");
      return;
    }
    if (!quoteBuilderLines.length) {
      actionFeedback.fail("Add quote lines first.");
      return;
    }
    const profile =
      findCompanyProfileByName(companyProfiles, sellerCompany) || {
        id: "",
        companyName: "",
        email: "",
        phone: "",
        website: "",
        address: "",
        bankDetails: "",
        taxOffice: "",
        taxNumber: "",
        footerNote: "",
        logoDataUrl: "",
      };
    const currentCustomer = selectedCustomerProfile;
    const safeCompany = profile.companyName
      ? profile
      : {
          ...profile,
          companyName: sellerCompany || "Company",
          address: profile.address || "",
          taxNumber: profile.taxNumber || "",
        };
    setPrintingDraft(true);
    try {
      actionFeedback.begin(`Preparing PDF view for ${quoteNo || "sales order draft"}...`);
      openBusinessDocumentPreview(
        buildDraftQuoteHtml({
          quoteNo,
          quoteDate,
          customerName: resolvedCustomerName,
          contractNr: sellerInfo,
          currency,
          deliveryTerm,
          paymentTerms,
          notes: quoteNotes,
          subtotal: draftTotals.subtotal,
          discount: draftTotals.discount,
          shipping: draftTotals.shipping,
          totalAmount: draftTotals.totalAmount,
          lines: quoteBuilderLines,
          company: safeCompany,
          customer: currentCustomer,
        }),
      );
      actionFeedback.succeed("PDF view opened.");
    } catch (caught) {
      actionFeedback.fail(caught instanceof Error ? caught.message : "PDF view failed");
    } finally {
      setPrintingDraft(false);
    }
  }

  function clearDraft() {
    if (resyncingCatalogRef.current) {
      actionFeedback.fail(locale === "tr" ? "Katalog eşitlemesi tamamlanınca taslağı temizleyin." : "Wait for catalog synchronization before clearing the draft.");
      return;
    }
    if (!quoteBuilderLines.length && !customerName && !quoteNo && !quoteNotes) {
      actionFeedback.fail(t("sales.orders.draftAlreadyEmpty"));
      return;
    }
    invalidateSalesOrderAsyncWork();
    setQuoteBuilderLines([]);
    setCustomerName("");
    setCustomerSelection("");
    setManualCustomerName("");
    setQuoteNo("");
    setSellerCompany(companyProfiles[0]?.companyName || "");
    setQuoteDate(new Date().toISOString().slice(0, 10));
    setCurrency("EUR");
    setQuoteBrand("");
    setQuoteBrandSelection("");
    setShippingCost("0");
    setDiscountAmount("0");
    setSupplierMode("Best price");
    setSellerInfo("");
    setBuyerInfo("");
    setDeliveryTermSelection("");
    setPaymentTermsSelection("");
    setDeliveryTerm("");
    setPaymentTerms("");
    setPackingDetails("");
    setQuoteNotes("");
    setSelectedLocalSalesOrderId("");
    setBuilderStatus(t("sales.orders.draftCleared"));
    actionFeedback.succeed(t("sales.orders.draftSalesOrderCleared"));
  }

  function resetSalesOrderEditor() {
    invalidateSalesOrderAsyncWork();
    loadedSalesOrderIdRef.current = "";
    pendingSalesOrderLoadIdRef.current = "";
    cachedSalesOrderRestoreRef.current = "";
    setOpeningSalesOrderId("");
    setSalesOrdersView("detail");
    setWorkbenchMode("new");
    setSalesOrderSourceSnapshot("");
    setSalesOrderSourceVersion("");
    onSelectedSalesOrderChange?.("");
    setSelectedQuoteId("");
    onSelectedQuoteChange?.("");
    setSelectedLocalSalesOrderId("");
    setQuoteBuilderLines([]);
    setCustomerName("");
    setCustomerSelection("");
    setManualCustomerName("");
    setQuoteNo(`SO-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Date.now().toString().slice(-4)}`);
    setQuoteDate(new Date().toISOString().slice(0, 10));
    setCurrency("EUR");
    setShippingCost("0");
    setDiscountAmount("0");
    setSupplierMode("Best price");
    setSellerCompany(companyProfiles[0]?.companyName || "");
    setSellerInfo("");
    setBuyerInfo("");
    setDeliveryTermSelection("");
    setPaymentTermsSelection("");
    setDeliveryTerm("");
    setPaymentTerms("");
    setPackingDetails("");
    setQuoteNotes("");
    setPdfView(false);
    setBuilderStatus(t("sales.orders.newSalesOrderDraftReady"));
  }

  function startNewSalesOrder() {
    void confirmSalesOrderNavigation(async () => {
      resetSalesOrderEditor();
      actionFeedback.succeed(t("sales.orders.newSalesOrderDraftReady"));
    });
  }

  function closeSalesOrderEditor() {
    void confirmSalesOrderNavigation(async () => {
      invalidateSalesOrderAsyncWork();
      onSelectedSalesOrderChange?.("");
      setSalesOrdersView("list");
      setPdfView(false);
      setBuilderStatus("");
    });
  }

  function mergeSavedSalesOrder(orders: LocalSalesOrder[], saved: LocalSalesOrder) {
    return [...orders.filter((item) => item.id !== saved.id), saved].sort((left, right) =>
      right.quote_date.localeCompare(left.quote_date) || right.created_at.localeCompare(left.created_at));
  }

  async function refreshLocalSalesOrders(nextSelectedId?: string, committedOrder?: LocalSalesOrder) {
    const nextSalesOrders = await fetchSalesOrderSummaries();
    const visibleOrders = nextSalesOrders.filter((order) => !deletedSalesOrderIdsRef.current.has(order.id));
    setLocalSalesOrders(committedOrder && !deletedSalesOrderIdsRef.current.has(committedOrder.id) ? mergeSavedSalesOrder(visibleOrders, committedOrder) : visibleOrders);
    const nextBrandSummaries = await fetchSalesOrderBrandSummaries().catch(() => null);
    if (nextBrandSummaries) {
      setSalesOrderBrandsById(Object.fromEntries(nextBrandSummaries.filter((row) => !deletedSalesOrderIdsRef.current.has(row.id)).map((row) => [row.id, row.brands])));
    }
    if (nextSelectedId && !deletedSalesOrderIdsRef.current.has(nextSelectedId)) {
      setSelectedLocalSalesOrderId(nextSelectedId);
    }
    void Promise.all([fetchPurchaseOrderSalesLinkSummaries(), fetchInvoiceSalesLinkSummaries()])
      .then(([nextPurchaseOrders, nextInvoices]) => {
        setSavedPurchaseOrders(nextPurchaseOrders);
        setSavedInvoices(nextInvoices);
      })
      .catch(() => {
        setSavedPurchaseOrders([]);
        setSavedInvoices([]);
      });
  }

  function toggleLocalSalesOrderSelection(orderId: string, forceChecked?: boolean) {
    setSelectedLocalSalesOrderIds((current) => {
      const hasOrder = current.includes(orderId);
      const shouldSelect = typeof forceChecked === "boolean" ? forceChecked : !hasOrder;
      if (shouldSelect) {
        return hasOrder ? current : [...current, orderId];
      }
      return current.filter((item) => item !== orderId);
    });
  }

  async function handleDeleteSalesOrders(orderIds: string[]) {
    if (deletingSalesOrdersRef.current) return;
    const uniqueIds = Array.from(new Set(orderIds.filter(Boolean)));
    if (!uniqueIds.length) {
      actionFeedback.fail(t("sales.orders.noSalesOrdersSelected"));
      return;
    }

    const blocked = uniqueIds.filter((orderId) => {
      const poCount = salesOrderDocumentState.purchaseOrderCountBySalesOrderId.get(orderId) || 0;
      const invoiceCount = salesOrderDocumentState.invoiceCountBySalesOrderId.get(orderId) || 0;
      return poCount > 0 || invoiceCount > 0;
    });

    if (blocked.length) {
      actionFeedback.fail(t("sales.orders.deleteBlocked", { count: blocked.length.toLocaleString("en-US") }));
      return;
    }

    if (!window.confirm(t("sales.orders.deleteConfirm", { count: uniqueIds.length.toLocaleString("en-US") }))) {
      return;
    }

    try {
      deletingSalesOrdersRef.current = true;
      actionFeedback.begin(t("sales.orders.deleting", { count: uniqueIds.length.toLocaleString("en-US") }));
      const selected = uniqueIds.map((id) => localSalesOrders.find((row) => row.id === id));
      if (selected.some((row) => !row?.updated_at)) throw new Error("Siparişin sürümü bulunamadı. Listeyi yenileyip tekrar deneyin.");
      await deleteSalesOrders(selected.map((row) => ({id: row!.id, updated_at: row!.updated_at!})));
      uniqueIds.forEach((id) => deletedSalesOrderIdsRef.current.add(id));
      setLocalSalesOrders((current) => current.filter((order) => !deletedSalesOrderIdsRef.current.has(order.id)));
      setSalesOrderBrandsById((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !deletedSalesOrderIdsRef.current.has(id))));
      setSelectedLocalSalesOrderIds((current) => current.filter((orderId) => !uniqueIds.includes(orderId)));
      if (uniqueIds.includes(selectedLocalSalesOrderId)) {
        invalidateSalesOrderAsyncWork();
        setSelectedLocalSalesOrderId("");
        onSelectedSalesOrderChange?.("");
        setSalesOrdersView("list");
        setPdfView(false);
        setBuilderStatus("");
      }
      actionFeedback.succeed(t("sales.orders.deleted", { count: uniqueIds.length.toLocaleString("en-US") }));
    } catch (caught) {
      actionFeedback.fail(orderConcurrencyError(caught, locale, t("sales.orders.deleteFailed")));
    } finally {
      deletingSalesOrdersRef.current = false;
    }
  }

  async function handleConvertSalesOrdersToInvoices(orderIds: string[]) {
    const uniqueIds = Array.from(new Set(orderIds.filter(Boolean)));
    if (!uniqueIds.length) {
      actionFeedback.fail(t("sales.orders.noSalesOrdersSelected"));
      return;
    }

    const selectedOrders = await Promise.all(
      localSalesOrders.filter((order) => uniqueIds.includes(order.id)).map((order) => fetchSalesOrderById(order.id)),
    );
    const invoiceReadyOrders = selectedOrders.filter((order) => order.status === "confirmed");
    if (!invoiceReadyOrders.length) {
      actionFeedback.fail(t("sales.orders.onlyConfirmedCanConvert"));
      return;
    }

    try {
      actionFeedback.begin(t("sales.orders.convertingToInvoices", { count: invoiceReadyOrders.length.toLocaleString("en-US") }));
      await createFullSalesInvoices(invoiceReadyOrders.map((order) => buildInvoiceFromSalesOrder(order)), invoiceReadyOrders);
      const seen = await Promise.allSettled(
        invoiceReadyOrders
          .filter((order) => order.source_channel === "portal" && order.portal_submitted_at)
          .map((order) => markSalesOrderPortalSeen(order.id)),
      );
      let refreshFailed = false;
      try { await refreshLocalSalesOrders(); } catch { refreshFailed = true; }
      if (refreshFailed || seen.some((result) => result.status === "rejected")) {
        actionFeedback.succeed(locale === "tr" ? "Faturalar oluşturuldu. Liste veya portal durumu yenilenemedi; tekrar fatura oluşturmadan önce sayfayı yenileyin." : "Invoices were created. Refresh the page before retrying; the list or portal state could not be refreshed.");
        return;
      }
      actionFeedback.succeed(
        t("sales.orders.invoicesCreated", {
          count: invoiceReadyOrders.length.toLocaleString("en-US"),
          skipped: invoiceReadyOrders.length !== selectedOrders.length ? selectedOrders.length - invoiceReadyOrders.length : 0,
        }),
      );
    } catch (caught) {
      actionFeedback.fail(documentNumberError(caught, locale, t("sales.orders.bulkInvoiceConversionFailed")));
    }
  }

  const salesOrderDocumentState = useMemo(() => {
    const purchaseOrderCountBySalesOrderId = new Map<string, number>();
    const invoiceCountBySalesOrderId = new Map<string, number>();

    savedPurchaseOrders.forEach((row) => {
      if (!row.sales_order_id) return;
      purchaseOrderCountBySalesOrderId.set(row.sales_order_id, (purchaseOrderCountBySalesOrderId.get(row.sales_order_id) || 0) + 1);
    });

    savedInvoices.forEach((row) => {
      const linkedOrderIds = new Set<string>();
      if (row.sales_order_id) linkedOrderIds.add(row.sales_order_id);
      (row.sales_order_ids || []).forEach((id) => {
        if (id) linkedOrderIds.add(id);
      });
      linkedOrderIds.forEach((id) => {
        invoiceCountBySalesOrderId.set(id, (invoiceCountBySalesOrderId.get(id) || 0) + 1);
      });
    });

    return {
      purchaseOrderCountBySalesOrderId,
      invoiceCountBySalesOrderId,
    };
  }, [savedPurchaseOrders, savedInvoices]);

  const filteredLocalSalesOrders = useMemo(() => {
    const searchTerm = search.trim();
    return localSalesOrders.filter((order) => {
      if (!matchesSalesOrderSearch(order, searchTerm, salesOrderBrandsById[order.id] || [])) return false;
      const poCount = salesOrderDocumentState.purchaseOrderCountBySalesOrderId.get(order.id) || 0;
      const invoiceCount = salesOrderDocumentState.invoiceCountBySalesOrderId.get(order.id) || 0;
      switch (salesOrderFilter) {
        case "draft":
          return order.status === "draft";
        case "confirmed":
          return order.status === "confirmed";
        case "purchased":
          return poCount > 0;
        case "invoiced":
          return invoiceCount > 0;
        default:
          return true;
      }
    });
  }, [localSalesOrders, salesOrderBrandsById, salesOrderDocumentState, salesOrderFilter, search]);

  const selectedLocalSalesOrders = useMemo(
    () => localSalesOrders.filter((order) => selectedLocalSalesOrderIds.includes(order.id)),
    [localSalesOrders, selectedLocalSalesOrderIds],
  );

  const attentionLines = useMemo(
    () =>
      quoteBuilderLines.filter((line) => {
        const issues = getQuoteBuilderLineIssues(t, line).filter((issue) => issue !== t("sales.warnings.productDataConflict"));
        return issues.length > 0;
      }),
    [quoteBuilderLines, t],
  );

  const savedSalesOrderColumns = useMemo(
    () => [
      {
        key: "select",
        header: "",
        render: (row: LocalSalesOrder) => (
          <input
            type="checkbox"
            checked={selectedLocalSalesOrderIds.includes(row.id)}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => toggleLocalSalesOrderSelection(row.id, event.target.checked)}
          />
        ),
      },
      {
        key: "customer",
        header: t("sales.common.customer"),
        render: (row: LocalSalesOrder) => <strong title={row.customer_name || t("sales.orders.unnamedCustomer")}>{getAdminCustomerLabel(row.customer_name)}</strong>,
        sortValue: (row: LocalSalesOrder) => getAdminCustomerLabel(row.customer_name),
      },
      {
        key: "salesOrderNo",
        header: t("sales.orders.salesOrder"),
        render: (row: LocalSalesOrder) => row.sales_order_no,
        sortValue: (row: LocalSalesOrder) => row.sales_order_no,
      },
      {
        key: "status",
        header: t("sales.orders.status"),
        render: (row: LocalSalesOrder) => {
          const poCount = salesOrderDocumentState.purchaseOrderCountBySalesOrderId.get(row.id) || 0;
          const invoiceCount = salesOrderDocumentState.invoiceCountBySalesOrderId.get(row.id) || 0;
          return (
            <span className="document-marks document-marks--compact">
              <span className={`mark-badge ${row.status === "confirmed" ? "mark-badge--success" : ""}`}>{t(`sales.statuses.${row.status}`)}</span>
              <span className={`mark-badge ${row.source_channel === "portal" ? "mark-badge--accent" : "mark-badge--info"}`}>
                {row.source_channel === "portal" ? t("sales.orders.portal") : t("sales.orders.internal")}
              </span>
              {isDraftPortalAlert(row, poCount, invoiceCount) ? (
                <span className="mark-badge mark-badge--accent">{t("sales.orders.newOrder")}</span>
              ) : null}
              {hasPortalCustomerMessage(row) ? (
                <span className="mark-badge mark-badge--warning">{t("sales.orders.customerMessage")}</span>
              ) : null}
              {poCount > 0 ? <span className="mark-badge mark-badge--info">{t("sales.orders.poShort", { count: poCount })}</span> : null}
              {invoiceCount > 0 ? <span className="mark-badge mark-badge--accent">{t("sales.orders.invoiceShort", { count: invoiceCount })}</span> : null}
            </span>
          );
        },
        sortValue: (row: LocalSalesOrder) => row.status,
      },
      {
        key: "brands",
        header: t("sales.orders.brands"),
        render: (row: LocalSalesOrder) => {
          const brands = salesOrderBrandsById[row.id] || [];
          if (!brands.length) return "-";
          return (
            <div className="document-marks document-marks--compact">
              {brands.slice(0, 3).map((brand) => (
                <BrandPill key={`${row.id}-${brand}`} brand={brand} compact />
              ))}
              {brands.length > 3 ? <span className="mark-badge mark-badge--info">+{brands.length - 3}</span> : null}
            </div>
          );
        },
        sortValue: (row: LocalSalesOrder) => (salesOrderBrandsById[row.id] || []).join("|"),
      },
      {
        key: "sellerCompany",
        header: t("sales.orders.sellerCompany"),
        render: (row: LocalSalesOrder) => <span title={row.seller_company || "-"}>{buildEntityAlias(row.seller_company)}</span>,
        sortValue: (row: LocalSalesOrder) => buildEntityAlias(row.seller_company),
      },
      {
        key: "date",
        header: t("sales.common.date"),
        render: (row: LocalSalesOrder) => formatDate(row.quote_date),
        sortValue: (row: LocalSalesOrder) => row.quote_date,
      },
      {
        key: "amount",
        header: t("sales.orders.amount"),
        render: (row: LocalSalesOrder) => formatMoney(row.sales_total, row.currency || "EUR"),
        sortValue: (row: LocalSalesOrder) => row.sales_total,
      },
      {
        key: "actions",
        header: t("common.delete"),
        render: (row: LocalSalesOrder) => (
          <Button
            variant="secondary"
            className="button--compact danger-button"
            onClick={(event) => {
              event.stopPropagation();
              void handleDeleteSalesOrders([row.id]);
            }}
          >
            {t("common.delete")}
          </Button>
        ),
      },
    ],
    [selectedLocalSalesOrderIds, salesOrderBrandsById, salesOrderDocumentState, t],
  );

  async function handleSaveDraft() {
    if (resyncingCatalogRef.current || importingLinesRef.current || resolvingLineRef.current || catalogTransferInFlightRef.current) { actionFeedback.fail(locale === "tr" ? "Devam eden işlem tamamlanınca kaydedin." : "Wait for the current operation before saving."); return; }
    try {
      setSavingDraft(true);
      actionFeedback.begin(t("sales.orders.savingDraftOrder", { salesOrderNo: quoteNo || t("sales.orders.salesOrder") }));
      const saved = await persistSalesOrderDraft();
      if (!saved) return;
      actionFeedback.succeed(t("sales.orders.draftSavedAs", { salesOrderNo: saved.sales_order_no }));
    } catch (caught) {
      actionFeedback.fail(documentNumberError(caught, locale, t("sales.orders.saveDraftFailed")));
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleMarkConfirmed() {
    if (resyncingCatalogRef.current || importingLinesRef.current || resolvingLineRef.current || catalogTransferInFlightRef.current) { actionFeedback.fail(locale === "tr" ? "Devam eden işlem tamamlanınca onaylayın." : "Wait for the current operation before confirming."); return; }
    if (customerPricingIssue) {
      actionFeedback.fail(customerPricingIssue);
      return;
    }
    if (!quoteBuilderLines.length) {
      actionFeedback.fail(t("sales.orders.addLinesBeforeConfirming"));
      return;
    }
    if (
      discontinuedLineCount > 0 &&
      !window.confirm(
        t("sales.orders.confirmWithDiscontinued", { count: discontinuedLineCount.toLocaleString("en-US") }),
      )
    ) {
      return;
    }
    if (
      productConflictLines.length > 0 &&
      !window.confirm(
        t("sales.orders.confirmWithProductDataConflicts", {
          count: productConflictLines.length.toLocaleString("en-US"),
        }),
      )
    ) {
      return;
    }
    try {
      assertWahlerQuantityPricesReady();
      setConfirmingOrder(true);
      actionFeedback.begin(t("sales.orders.confirmingAndCreatingPurchaseOrders", { salesOrderNo: quoteNo || t("sales.orders.salesOrder") }));
      const quantityPricePending = quoteBuilderLines.find(line => line.purchase_qty_recheck_required);
      if (quantityPricePending) throw new Error(locale === "tr"
        ? `${quantityPricePending.resolvedCode || quantityPricePending.requestedCode} için adet kademesi değişti. Güncel seçenekleri yenileyip fiyatı seçin.`
        : `The quantity tier changed for ${quantityPricePending.resolvedCode || quantityPricePending.requestedCode}. Refresh options and select the current price.`);
      await assertCurrentPricesBeforeConfirmation(quoteBuilderLines, workbenchMode === "new" && hasCustomerPricingProfile ? effectiveCustomerType : customerType, effectiveMarginA, effectiveMarginB, currency, selectedLocalSalesOrderId || undefined, selectedCustomerProfile?.id ?? null, resolvedCustomerName);
      const order = buildSalesOrderPayload("confirmed");
      salesOrderTotals(order.lines, order.shipping_cost, order.discount_amount, true);
      const fingerprint = JSON.stringify({ ...order, id: selectedLocalSalesOrderId || "", sales_order_no: quoteNo.trim(), created_at: "", updated_at: "", confirmed_at: "" });
      const pending = confirmationAttemptRef.current;
      if (pending && pending.fingerprint !== fingerprint) {
        throw new Error("The previous confirmation result must be checked before changing the order. Reload its status first.");
      }
      const attempt = pending || { fingerprint, order, decisionId: crypto.randomUUID() };
      confirmationAttemptRef.current = attempt;
      const { salesOrder: saved, purchaseOrders } = await confirmSalesOrderWithPurchases(attempt.order, attempt.decisionId, selectedLocalSalesOrderId ? salesOrderSourceVersion : null);
      confirmationAttemptRef.current = null;
      // Confirmation and PO creation have already committed. A failed portal
      // marker or list refresh must never make the user think they failed.
      let effectiveOrder = saved;
      let auxiliaryRefreshFailed = false;
      if (saved.source_channel === "portal" && saved.portal_submitted_at) {
        try {
          const seenOrder = await markSalesOrderPortalSeen(saved.id);
          if (seenOrder) effectiveOrder = seenOrder;
          else effectiveOrder = await fetchSalesOrderById(saved.id);
        } catch {
          auxiliaryRefreshFailed = true;
          // The marker may have committed even if its response was lost. Use a
          // fresh server version for the optional invoice if it is reachable.
          try { effectiveOrder = await fetchSalesOrderById(saved.id); } catch { /* retain the confirmed server response */ }
        }
      }
      setSelectedQuoteId("");
      onSelectedQuoteChange?.("");
      setSalesOrderSourceSnapshot(serializeSalesOrderForDirtyCheck(effectiveOrder));
      setSalesOrderSourceVersion(effectiveOrder.updated_at || "");
      try { await refreshLocalSalesOrders(effectiveOrder.id); } catch { auxiliaryRefreshFailed = true; }
      setPendingConfirmedOrder(effectiveOrder);
      setInvoicePromptOpen(true);
      setQuoteNo(effectiveOrder.sales_order_no);
      setBuilderStatus(t("sales.orders.confirmedWithPurchaseOrders", { salesOrderNo: effectiveOrder.sales_order_no, count: purchaseOrders.length.toLocaleString("en-US") }));
      actionFeedback.succeed(auxiliaryRefreshFailed
        ? locale === "tr" ? `Sipariş ${effectiveOrder.sales_order_no} onaylandı ve ${purchaseOrders.length} satın alma siparişi oluşturuldu. Portal durumu veya liste yenilenemedi; sayfayı yenileyip kontrol edin.` : `Order ${effectiveOrder.sales_order_no} was confirmed and ${purchaseOrders.length} purchase orders created. The portal status or list could not be refreshed; reload the page to check.`
        : t("sales.orders.confirmedWithPurchaseOrdersToast", { salesOrderNo: effectiveOrder.sales_order_no, count: purchaseOrders.length.toLocaleString("en-US") }));
    } catch (caught) {
      actionFeedback.fail(salesConfirmationError(caught, locale) || documentNumberError(caught, locale, t("sales.orders.markConfirmedFailed")));
    } finally {
      setConfirmingOrder(false);
    }
  }

  async function handleConvertConfirmedToInvoice() {
    if (!pendingConfirmedOrder) {
      actionFeedback.fail(t("sales.orders.noConfirmedOrderForInvoice"));
      return;
    }
    try {
      setCreatingInvoice(true);
      actionFeedback.begin(t("sales.orders.creatingInvoiceFrom", { salesOrderNo: pendingConfirmedOrder.sales_order_no }));
      const [invoice] = await createFullSalesInvoices([buildInvoiceFromSalesOrder(pendingConfirmedOrder)], [pendingConfirmedOrder]);
      let refreshFailed = false;
      if (pendingConfirmedOrder.source_channel === "portal" && pendingConfirmedOrder.portal_submitted_at) {
        try { await markSalesOrderPortalSeen(pendingConfirmedOrder.id); } catch { refreshFailed = true; }
      }
      try { await refreshLocalSalesOrders(pendingConfirmedOrder.id); } catch { refreshFailed = true; }
      setBuilderStatus(t("sales.orders.invoiceCreatedFromOrder", { salesOrderNo: pendingConfirmedOrder.sales_order_no, invoiceNo: invoice.id }));
      actionFeedback.succeed(refreshFailed
        ? locale === "tr" ? `Fatura ${invoice.id} oluşturuldu; liste yenilenemedi. Tekrar denemeden önce sayfayı yenileyin.` : `Invoice ${invoice.id} was created; refresh the page before retrying.`
        : t("sales.orders.invoiceCreatedFromOrderToast", { salesOrderNo: pendingConfirmedOrder.sales_order_no, invoiceNo: invoice.id }));
      setInvoicePromptOpen(false);
      setPendingConfirmedOrder(null);
    } catch (caught) {
      actionFeedback.fail(documentNumberError(caught, locale, t("sales.orders.convertToInvoiceFailed")));
    } finally {
      setCreatingInvoice(false);
    }
  }

  return (
    <PageShell className={`quotes-workspace sales-workbench${salesOrdersView === "list" ? " quotes-workspace--list-only" : " quotes-workspace--detail-only"}`}>
      {salesOrdersView === "list" ? (
      <aside className="quote-list-panel quote-list-panel--full">
        <div className="quote-list-panel__header sales-list-header">
          <PageHeader
            title={t("sales.orders.listTitle")}
            subtitle={t("sales.orders.listSubtitle")}
            actions={
            <Button variant="secondary" onClick={startNewSalesOrder}>
              {t("sales.orders.newSalesOrder")}
            </Button>
            }
          />
          <CompactFilterBar className="sales-list-filters">
            <Select
              label={t("sales.orders.filterStatus")}
              value={salesOrderFilter}
              options={[
                { value: "all", label: t("sales.statuses.all") },
                { value: "draft", label: t("sales.statuses.draft") },
                { value: "confirmed", label: t("sales.statuses.confirmed") },
                { value: "purchased", label: t("sales.statuses.purchased") },
                { value: "invoiced", label: t("sales.statuses.invoiced") },
              ]}
              onChange={(value) => setSalesOrderFilter(value as "all" | "draft" | "confirmed" | "purchased" | "invoiced")}
            />
            <Input
              value={search}
              onChange={setSearch}
              placeholder={t("sales.orders.searchPlaceholder")}
              onEnter={() => {
                actionFeedback.succeed(t("sales.orders.salesOrdersLoaded", { count: filteredLocalSalesOrders.length.toLocaleString("en-US") }));
              }}
            />
            <Button
              onClick={() => {
                actionFeedback.succeed(t("sales.orders.salesOrdersLoaded", { count: filteredLocalSalesOrders.length.toLocaleString("en-US") }));
              }}
            >
              {t("common.search")}
            </Button>
          </CompactFilterBar>
        </div>

        <div className="quote-list-panel__body">
          {!!filteredLocalSalesOrders.length ? (
            <div className="quote-list-section">
              <div className="quote-list-section__header">
                <div className="quote-list-section__title">{t("sales.orders.listTitle")}</div>
                <div className="toolbar toolbar--wrap">
                  <Button variant="secondary" className="button--compact" onClick={() => setSalesOrderActionsOpen((current) => !current)}>
                    {salesOrderActionsOpen ? t("sales.orders.hideActions") : t("common.actions")}
                  </Button>
                </div>
              </div>
              {salesOrderActionsOpen ? (
                <div className="action-menu-card">
                  <div className="meta-row">
                    <span>{t("sales.orders.selectedCount", { count: selectedLocalSalesOrderIds.length.toLocaleString("en-US") })}</span>
                    <span>{t("sales.orders.actionGuardrail")}</span>
                  </div>
                  <div className="toolbar toolbar--wrap">
                    <Button
                      variant="secondary"
                      className="button--compact"
                      onClick={() =>
                        setSelectedLocalSalesOrderIds((current) =>
                          current.length === filteredLocalSalesOrders.length ? [] : filteredLocalSalesOrders.map((order) => order.id),
                        )
                      }
                    >
                      {selectedLocalSalesOrderIds.length === filteredLocalSalesOrders.length ? t("sales.orders.clearSelection") : t("sales.orders.selectFiltered")}
                    </Button>
                    <Button
                      variant="secondary"
                      className="button--compact danger-button"
                      onClick={() => void handleDeleteSalesOrders(selectedLocalSalesOrderIds)}
                    >
                      {t("sales.orders.bulkDelete")}
                    </Button>
                    <Button
                      variant="secondary"
                      className="button--compact"
                      onClick={() => void handleConvertSalesOrdersToInvoices(selectedLocalSalesOrderIds)}
                    >
                      {t("sales.orders.bulkConvertInvoice")}
                    </Button>
                    {currentLocalSalesOrder ? (
                      <>
                        <Button
                          variant="secondary"
                          className="button--compact danger-button"
                          onClick={() => void handleDeleteSalesOrders([currentLocalSalesOrder.id])}
                        >
                          {t("sales.orders.deleteCurrent")}
                        </Button>
                        <Button
                          variant="secondary"
                          className="button--compact"
                          onClick={() => void handleConvertSalesOrdersToInvoices([currentLocalSalesOrder.id])}
                        >
                          {t("sales.orders.convertCurrentInvoice")}
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}
              <DataTable
                rows={filteredLocalSalesOrders}
                columns={savedSalesOrderColumns}
                emptyText={t("sales.orders.noSavedOrders")}
                onRowClick={openLocalSalesOrder}
                rowClassName={(row) => (row.id === selectedLocalSalesOrderId ? "data-table__row--active" : "")}
              />
            </div>
          ) : null}
          {loadingQuotes ? <div className="empty-state">{t("sales.orders.loading")}</div> : null}
          {!loadingQuotes && error ? <div className="empty-state error-text">{error}</div> : null}
        </div>
      </aside>
      ) : null}

      {salesOrdersView === "detail" && openingSalesOrderId ? (
        <section className="quote-editor-panel" aria-busy="true">
          <p role="status">{t("sales.orders.loadingOrder", { salesOrderNo: localSalesOrders.find((item) => item.id === openingSalesOrderId)?.sales_order_no || openingSalesOrderId })}</p>
          <Button variant="secondary" onClick={closeSalesOrderEditor}>{t("sales.orders.exit")}</Button>
        </section>
      ) : null}
      {salesOrdersView === "detail" && !openingSalesOrderId ? (
      <section className="quote-editor-panel">
        <div className="quote-editor-panel__header sales-editor-header">
          <div>
            <span className="settings-label">{t("sales.orders.detailLabel")}</span>
            <h2>{quoteNo || String(detail.quote?.quote_no || (workbenchMode === "new" ? t("sales.orders.newSalesOrderTitle") : t("sales.orders.draftSalesOrderTitle")))}</h2>
            <p>
              {workbenchMode === "new"
                ? t("sales.orders.createManualDescription")
                : customerName || String(detail.quote?.customer_name || t("sales.orders.openOrStartDescription"))}
            </p>
            {currentLocalSalesOrder ? (
              <div className="document-marks document-marks--header">
                <div className={`status-badge ${currentLocalSalesOrder.status === "confirmed" ? "status-badge--success" : ""}`}>
                  {t(`sales.statuses.${currentLocalSalesOrder.status}`)}
                </div>
                {currentLocalSalesOrder.source_channel === "portal" && currentLocalSalesOrder.portal_submitted_at ? (
                  <span className="mark-badge mark-badge--accent">
                    {isDraftPortalAlert(
                      currentLocalSalesOrder,
                      salesOrderDocumentState.purchaseOrderCountBySalesOrderId.get(currentLocalSalesOrder.id) || 0,
                      salesOrderDocumentState.invoiceCountBySalesOrderId.get(currentLocalSalesOrder.id) || 0,
                    )
                      ? t("sales.orders.newPortalOrder")
                      : t("sales.orders.portalOrder")}
                  </span>
                ) : null}
                {hasPortalCustomerMessage(currentLocalSalesOrder) ? (
                  <span className="mark-badge mark-badge--warning">{t("sales.orders.customerMessage")}</span>
                ) : null}
                {(salesOrderDocumentState.purchaseOrderCountBySalesOrderId.get(currentLocalSalesOrder.id) || 0) > 0 ? (
                  <span className="mark-badge mark-badge--info">
                    {t("sales.orders.poCreated", { count: (salesOrderDocumentState.purchaseOrderCountBySalesOrderId.get(currentLocalSalesOrder.id) || 0).toLocaleString("en-US") })}
                  </span>
                ) : null}
                {(salesOrderDocumentState.invoiceCountBySalesOrderId.get(currentLocalSalesOrder.id) || 0) > 0 ? (
                  <span className="mark-badge mark-badge--accent">
                    {t("sales.orders.invoiceCreated", { count: (salesOrderDocumentState.invoiceCountBySalesOrderId.get(currentLocalSalesOrder.id) || 0).toLocaleString("en-US") })}
                  </span>
                ) : null}
              </div>
            ) : null}
            {currentLocalSalesOrder && hasPortalCustomerMessage(currentLocalSalesOrder) ? (
              <div className="portal-customer-message" role="alert">
                <div className="portal-customer-message__title">{t("sales.orders.customerMessage")}</div>
                <div className="portal-customer-message__hint">{t("sales.orders.customerMessageHint")}</div>
                <p>{currentLocalSalesOrder.notes.trim()}</p>
              </div>
            ) : null}
          </div>
          <div className="toolbar toolbar--wrap sales-editor-actions">
            <div className="quote-toolbar-brand">
              <Select
                label={t("sales.orders.brandContext")}
                value={quoteBrandSelection}
                options={[
                  { value: "", label: t("common.select") },
                  ...brandOptions,
                  { value: "__manual__", label: t("common.manualEntry") },
                ]}
                onChange={(value) => {
                  setQuoteBrandSelection(value);
                  if (value && value !== "__manual__") setQuoteBrand(value);
                  if (!value) setQuoteBrand("");
                }}
              />
              {quoteBrandSelection === "__manual__" ? (
                <Input value={quoteBrand} onChange={setQuoteBrand} placeholder={t("sales.orders.manualBrand")} />
              ) : null}
            </div>
            <input
              ref={importRef}
              type="file"
              accept=".csv,.tsv,.txt"
              hidden
              disabled={workbenchMode !== "new" || Boolean(selectedLocalSalesOrderId) || Boolean(externalSelectedSalesOrderId)}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handleImportQuoteFile(file);
              }}
            />
            <Button variant="secondary" onClick={() => {
              if (workbenchModeRef.current !== "new" || selectedLocalSalesOrderId || externalSelectedSalesOrderId) {
                actionFeedback.fail(locale === "tr" ? "Kaydedilmiş siparişe dosya yüklenemez. Ürünleri tek tek ekleyebilirsiniz." : "Files cannot be imported into a saved order. Add products individually.");
                return;
              }
              if (resyncingCatalogRef.current || resolvingLineRef.current || importingLinesRef.current || catalogTransferInFlightRef.current) {
                actionFeedback.fail(locale === "tr" ? "Devam eden işlem tamamlanınca dosyayı yükleyin." : "Wait for the current operation before importing a file.");
                return;
              }
              importRef.current?.click();
            }} disabled={workbenchMode !== "new" || Boolean(selectedLocalSalesOrderId) || Boolean(externalSelectedSalesOrderId) || resyncingCatalog || resolvingLine || catalogTransferRunning} busy={importingLines} busyLabel={t("sales.orders.importing")}>
              <InterfaceText text={"Import CSV"}/></Button>
            {workbenchMode !== "new" ? <span className="info-text">{locale === "tr" ? "Kaydedilmiş siparişe ürünleri tek tek ekleyebilirsiniz." : "Add products individually to a saved order."}</span> : null}
            <Button variant="secondary" onClick={downloadQuoteTemplate}>
              <InterfaceText text={"Sample Template"}/></Button>
            <Button variant="secondary" onClick={handleExportQuoteXlsx} busy={exportingXlsx} busyLabel="Preparing Excel...">
              <InterfaceText text={"Internal Excel"}/></Button>
            {isSuperadminRole(appRole) && <Button variant="secondary" onClick={() => void handleExportPurchaseAnalysis()} busy={exportingPurchaseAnalysis}
              busyLabel={locale === "tr" ? "Alış analizi hazırlanıyor…" : "Preparing purchase analysis…"} disabled={!quoteBuilderLines.length}
              title={locale === "tr" ? "Yalnızca süper yönetici · güncel EUR alış fiyatları; sipariş değişmez" : "Superadmin only · current EUR buy prices; order remains unchanged"}>
              {locale === "tr" ? "Alış alternatifleri Excel" : "Purchase alternatives Excel"}
            </Button>}
            <Button variant="secondary" onClick={handlePrintDraftPdf} busy={printingDraft} busyLabel="Opening PDF...">
              <InterfaceText text={"PDF / Print"}/></Button>
            {quoteBuilderLines.length ? (
              <>
                <label className="checkbox-field quote-toolbar-checkbox">
                  <input type="checkbox" checked={resyncOnlyFillBlanks} onChange={(event) => setResyncOnlyFillBlanks(event.target.checked)} />
                  <span className="field__label">{t("sales.orders.onlyFillBlanks")}</span>
                </label>
                <label className="checkbox-field quote-toolbar-checkbox">
                  <input type="checkbox" checked={resyncKeepPrices} onChange={(event) => setResyncKeepPrices(event.target.checked)} />
                  <span className="field__label">{t("sales.orders.keepPrices")}</span>
                </label>
                <Button variant="secondary" onClick={() => void handleResyncFromCatalog()} disabled={importingLines || resolvingLine || catalogTransferRunning} busy={resyncingCatalog} busyLabel={t("sales.orders.resyncing")}>
                  {t("sales.orders.resyncFromCatalog")}
                </Button>
              </>
            ) : null}
            <Button variant="secondary" onClick={() => void handleSaveDraft()} disabled={importingLines || resolvingLine || resyncingCatalog || catalogTransferRunning} busy={savingDraft} busyLabel={t("sales.orders.savingDraft")}>
              {t("sales.orders.saveDraft")}
            </Button>
            <Button onClick={() => void handleMarkConfirmed()} disabled={importingLines || resolvingLine || resyncingCatalog || catalogTransferRunning} busy={confirmingOrder} busyLabel={t("sales.orders.confirming")}>
              {t("sales.orders.markConfirmed")}
            </Button>
            <Button variant="secondary" className="danger-button" onClick={clearDraft}>
              {t("sales.orders.clearDraft")}
            </Button>
            <Button variant="secondary" onClick={closeSalesOrderEditor}>
              {t("sales.orders.exit")}
            </Button>
          </div>
        </div>

        <div className="section-card quote-workbench-card">
          <div className="section-card__header section-card__header--row">
            <div>
              <h2>{t("sales.orders.workbenchTitle")}</h2>
              <p>{t("sales.orders.workbenchDescription")}</p>
            </div>
            <div className="workbench-controls">
              <label className="quote-pdf-toggle">
                <span><InterfaceText text={"Show PDF View"}/></span>
                <input type="checkbox" checked={pdfView} onChange={(event) => setPdfView(event.target.checked)} />
              </label>
            </div>
          </div>
          <div className="section-card__body">
            <div className="quote-layout-grid">
              <div className="quote-draft-block">
                <div className="invoice-edit-shell">
                  <div className="invoice-edit-topbar">
                    <div className="invoice-customer-field">
                      <Select
                        label={t("sales.orders.customer")}
                        value={customerSelection === "__manual__" ? customerSelection : hasPendingSalesPrices && !hasCustomerPricingProfile ? "" : selectedCustomerProfile?.id || customerSelection}
                        options={customerOptions}
                        onChange={(value) => {
                          setCustomerSelection(value);
                          if (value !== "__manual__") {
                            const customer = customers.find((item) => item.id === value) || findCustomerByNameInList(customers, value);
                            const name = customer?.display_name || customer?.company_name || value;
                            setCustomerName(name);
                            setSellerInfo(customer?.contract_nr || customerContractMap.get(name.trim().toLowerCase()) || "");
                            if (customer?.currency) setCurrency(customer.currency);
                            if (customer?.payment_terms) {
                              setPaymentTermsSelection(toTermSelection(customer.payment_terms, PAYMENT_TERM_OPTIONS));
                              setPaymentTerms(customer.payment_terms);
                            }
                            if (customer?.price_list_type) setCustomerType(customer.price_list_type);
                          }
                        }}
                      />
                    </div>
                    {accountMarginActive ? <span className="mark-badge mark-badge--accent">{t("sales.orders.customMarginActive", { margin: customerMarginOverride ?? 0 })}</span> : null}
                    {hasPendingSalesPrices && !hasCustomerPricingProfile ? <div className="info-text" role="status">{locale === "tr" ? "Satış fiyatlarını hesaplamak için kayıtlı müşteri seçin." : "Select a registered customer to calculate sales prices."}</div> : null}
                    <Select
                      label={t("sales.orders.currency")}
                      value={currency}
                      fieldClassName="field--mini invoice-currency-field"
                      options={[
                        { value: "EUR", label: "EUR" },
                        { value: "USD", label: "USD" },
                        { value: "TRY", label: "TRY" },
                      ]}
                      onChange={setCurrency}
                    />
                  </div>

                  {customerSelection === "__manual__" ? (
                    <label className="field invoice-manual-customer">
                      <span className="field__label">{t("sales.orders.manualCustomer")}</span>
                      <input
                        className="field__input"
                        value={manualCustomerName}
                        onChange={(event) => {
                          setManualCustomerName(event.target.value);
                          setCustomerName(event.target.value);
                        }}
                        placeholder={t("sales.orders.manualCustomerPlaceholder")}
                      />
                    </label>
                  ) : null}

                  <div className="invoice-address-grid">
                    <div className="invoice-address-card">
                      <div className="invoice-address-card__title">{t("sales.orders.billingAddress")}</div>
                      <div className="invoice-address-card__body">{buildCustomerAddressBlock(selectedCustomerProfile, resolvedCustomerName || "-")}</div>
                    </div>
                    <div className="invoice-address-card">
                      <div className="invoice-address-card__title">{t("sales.orders.shippingAddress")}</div>
                      <div className="invoice-address-card__body">{buildCustomerShippingBlock(selectedCustomerProfile, resolvedCustomerName || "-")}</div>
                    </div>
                    <div className="invoice-company-pill">{sellerCompany || t("sales.orders.noSellerCompanySelected")}</div>
                  </div>

                  <div className="invoice-meta-grid">
                    <label className="field">
                      <span className="field__label">{t("sales.orders.salesOrderNo")}</span>
                      <input className="field__input" value={quoteNo} onChange={(event) => setQuoteNo(event.target.value)} placeholder={t("sales.orders.salesOrderNoPlaceholder")} />
                    </label>
                    <label className="field">
                      <span className="field__label">{t("sales.orders.orderNumber")}</span>
                      <input className="field__input" value={customerName} onChange={(event) => setCustomerName(event.target.value)} placeholder={t("sales.orders.orderNumberPlaceholder")} />
                    </label>
                    <label className="field field--date-compact">
                      <span className="field__label">{t("sales.orders.invoiceDate")}</span>
                      <input className="field__input" type="date" value={quoteDate} onChange={(event) => setQuoteDate(event.target.value)} />
                    </label>
                    <Select
                      label={t("sales.orders.terms")}
                      value={paymentTermsSelection}
                      options={[
                        { value: "", label: t("sales.orders.selectPaymentTerms") },
                        ...PAYMENT_TERM_OPTIONS.map((item) => ({ value: item, label: item })),
                        { value: "__manual__", label: t("common.manualEntry") },
                      ]}
                      onChange={(value) => {
                        setPaymentTermsSelection(value);
                        if (value && value !== "__manual__") setPaymentTerms(value);
                        if (!value) setPaymentTerms("");
                      }}
                    />
                    <label className="field field--date-compact">
                      <span className="field__label">{t("sales.orders.dueDate")}</span>
                      <input className="field__input" type="date" value={quoteDate} onChange={(event) => setQuoteDate(event.target.value)} />
                    </label>
                    <label className="field">
                      <span className="field__label">{t("sales.orders.contractNr")}</span>
                      <input className="field__input" value={sellerInfo} onChange={(event) => setSellerInfo(event.target.value)} placeholder={t("sales.orders.contractNrPlaceholder")} />
                    </label>
                  </div>

                  <div className="invoice-internal-panel">
                    <div className="quote-form-panel__title">{t("sales.orders.internalPurchaseControls")}</div>
                    <div className="quote-compact-grid">
                      <Select label={t("sales.orders.sellerCompany")} value={sellerCompany} options={companyOptions} onChange={setSellerCompany} />
                      <Select
                        label={t("sales.orders.purchaseMode")}
                        value={supplierMode}
                        options={[
                          { value: "Best price", label: t("sales.orders.bestPrice") },
                          { value: "Manual comparison", label: t("sales.orders.manualComparison") },
                        ]}
                        onChange={setSupplierMode}
                      />
                      <label className="field">
                        <span className="field__label">{t("sales.orders.purchaseCompany")}</span>
                        <select className="field__input" value={buyerInfo} onChange={(event) => setBuyerInfo(event.target.value)}>
                          <option value="">{t("sales.orders.selectPurchaseCompany")}</option>
                          {companyOptions.map((option) => (
                            <option key={`buyer-${option.value}`} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <Select
                        label={t("sales.orders.customerType")}
                        value={workbenchMode === "new" && hasCustomerPricingProfile ? effectiveCustomerType : customerType}
                        disabled={workbenchMode === "new" && hasCustomerPricingProfile}
                        options={[
                          { value: "A", label: t("sales.orders.aPriceList") },
                          { value: "B", label: t("sales.orders.bPriceList") },
                          ...(customerType === "C" ? [{ value: "C", label: t("sales.orders.legacyPricingProfile") }] : []),
                          { value: "Other", label: t("sales.orders.otherMargin") },
                        ]}
                        onChange={(value) => setCustomerType(value as "A" | "B" | "C" | "Other")}
                      />
                      {customerPricingIssue ? <div className="warning-text">{customerPricingIssue}</div> : null}
                      {accountMarginActive ? <div className="field"><span className="field__label">{t("sales.orders.customMargin")}</span><span className="mark-badge mark-badge--accent">{t("sales.orders.customMarginActive", { margin: customerMarginOverride ?? 0 })}</span></div> : null}
                      <Select
                        label={t("sales.orders.deliveryTerms")}
                        value={deliveryTermSelection}
                        options={[
                          { value: "", label: t("sales.orders.selectDeliveryTerms") },
                          ...DELIVERY_TERM_OPTIONS.map((item) => ({ value: item, label: item })),
                          { value: "__manual__", label: t("common.manualEntry") },
                        ]}
                        onChange={(value) => {
                          setDeliveryTermSelection(value);
                          if (value && value !== "__manual__") setDeliveryTerm(value);
                          if (!value) setDeliveryTerm("");
                        }}
                      />
                      {deliveryTermSelection === "__manual__" ? (
                        <label className="field">
                          <span className="field__label">{t("sales.orders.manualDeliveryTerms")}</span>
                          <input className="field__input" value={deliveryTerm} onChange={(event) => setDeliveryTerm(event.target.value)} placeholder={t("sales.orders.customDeliveryTermPlaceholder")} />
                        </label>
                      ) : null}
                      {paymentTermsSelection === "__manual__" ? (
                        <label className="field">
                          <span className="field__label">{t("sales.orders.manualPaymentTerms")}</span>
                          <input className="field__input" value={paymentTerms} onChange={(event) => setPaymentTerms(event.target.value)} placeholder={t("sales.orders.customPaymentTermsPlaceholder")} />
                        </label>
                      ) : null}
                      <label className="field">
                        <span className="field__label">{t("sales.orders.packing")}</span>
                        <input className="field__input" value={packingDetails} onChange={(event) => setPackingDetails(event.target.value)} placeholder={t("sales.orders.packingPlaceholder")} />
                      </label>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="meta-row">
              <span>{t("sales.orders.draftLinesCount", { count: quoteBuilderLines.length.toLocaleString("en-US") })}</span>
              {builderStatus ? <span className={builderStatus.includes("No system") || builderStatus.includes("failed") ? "error-text" : "success-text"}>{builderStatus}</span> : null}
            </div>
            {discontinuedLineCount > 0 ? (
              <div className="warning-text">
                {t("sales.orders.discontinuedDetected", { count: discontinuedLineCount.toLocaleString("en-US") })}
              </div>
            ) : null}
            {productConflictLines.length ? (
              <div className="attention-panel sales-product-review-panel">
                <div className="attention-panel__header">
                  <div>
                    <strong>
                      {t("sales.orders.productReviewSummary", {
                        affected: productConflictLines.length.toLocaleString("en-US"),
                        total: quoteBuilderLines.length.toLocaleString("en-US"),
                      })}
                    </strong>
                    <div className="info-text">{t("sales.orders.productReviewSummaryHint")}</div>
                  </div>
                  <Button
                    variant="secondary"
                    className="button--compact"
                    onClick={() => setShowProductConflictReview((current) => !current)}
                  >
                    {showProductConflictReview ? t("sales.orders.hideProductReview") : t("sales.orders.showProductReview")}
                  </Button>
                </div>
                {showProductConflictReview ? (
                  <div className="sales-product-review-list">
                    {productConflictLines.map((line, index) => (
                      <div className="sales-product-review-row" key={line.lineId}>
                        <span className="sales-product-review-row__index">{index + 1}</span>
                        <div>
                          <strong>{line.resolvedCode || line.requestedCode || "-"}</strong>
                          <span>{line.brand || t("sales.orders.noBrand")}</span>
                        </div>
                        <span className="sales-product-review-row__fields">
                          {t("sales.orders.productReviewFields")}: {(line.product_conflict_fields || []).map((field) => field.replace(/_/g, " ")).join(", ") || "-"}
                        </span>
                        <Button variant="secondary" className="button--compact" onClick={() => setQuoteLinePreview(line)}>
                          {t("sales.orders.reviewLine")}
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            {attentionLines.length ? (
              <div className="attention-panel">
                <div className="attention-panel__header">
                  <div>
                    <strong>{t("sales.orders.warningItems")}</strong>
                    <div className="info-text">
                      {t("sales.orders.warningItemsDescription", { count: attentionLines.length.toLocaleString("en-US") })}
                    </div>
                  </div>
                </div>
                <DataTable rows={attentionLines} columns={attentionColumns} emptyText={t("sales.orders.noWarningItems")} />
              </div>
            ) : null}
            {!pdfView && quoteBuilderLines.length > 1 && currentLocalSalesOrder?.status !== "confirmed" ? (
              <div className="sales-supplier-bulk">
                <label>
                  <span>{locale === "tr" ? "Tedarikçiyi toplu seç" : "Choose supplier for matching lines"}</span>
                  <select className="field__input" value={bulkSupplierId} onChange={event => setBulkSupplierId(event.target.value)}
                    aria-label={locale === "tr" ? "Toplu tedarikçi" : "Bulk supplier"}>
                    <option value="">{locale === "tr" ? "Tedarikçi seçin" : "Select supplier"}</option>
                    {bulkSupplierOptions.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                  </select>
                </label>
                <Button variant="secondary" className="button--compact" onClick={chooseBulkSupplier}
                  disabled={!bulkSupplierId || savingDraft || confirmingOrder || Object.keys(refreshingSupplierLines).length > 0}>
                  {locale === "tr" ? "Uygun satırlara uygula" : "Apply to eligible lines"}
                </Button>
                <span className="info-text">{locale === "tr" ? "Tek fiyat seçeneği olan ve adet değişikliği gerektirmeyen satırlara uygulanır; satış birim fiyatı korunur." : "Applies to single-offer lines without quantity changes; sales unit prices are kept."}</span>
              </div>
            ) : null}
            <DataTable
              rows={quoteBuilderLines}
              columns={builderColumns}
              wrapClassName="sales-lines-table"
              emptyText={t("sales.orders.noSalesOrderLines")}
              onRowClick={(row) => setQuoteLinePreview(row)}
            />
          </div>
        </div>

        <div className="section-card">
          <div className="section-card__body">
            <div className="quote-bottom-layout">
              <div className="quote-bottom-left">
                <label className="field quote-notes-block">
                  <span className="field__label">{t("sales.orders.notes")}</span>
                  <textarea
                    className="field__input quote-notes-input"
                    value={quoteNotes}
                    onChange={(event) => setQuoteNotes(event.target.value)}
                    placeholder={t("sales.orders.customerNotesPlaceholder")}
                    rows={4}
                  />
                </label>

                <div className="quote-add-row-panel">
                  <div className="quote-add-row-panel__title">{t("sales.orders.addNewRow")}</div>
                  <div className="quote-line-toolbar quote-line-toolbar--bottom">
                    <Input value={quoteCode} onChange={setQuoteCode} placeholder={t("sales.orders.partNoOrName")} />
                    <Select
                      label=""
                      value={quoteBrandSelection}
                      options={[
                        { value: "", label: t("sales.orders.selectBrand") },
                        ...brandOptions,
                        { value: "__manual__", label: t("common.manualEntry") },
                      ]}
                      onChange={(value) => {
                        setQuoteBrandSelection(value);
                        if (value && value !== "__manual__") setQuoteBrand(value);
                        if (!value) setQuoteBrand("");
                      }}
                    />
                    {quoteBrandSelection === "__manual__" ? <Input value={quoteBrand} onChange={setQuoteBrand} placeholder={t("sales.orders.manualBrand")} /> : null}
                    <Input value={quoteQty} onChange={setQuoteQty} placeholder={t("sales.orders.qty")} />
                    <Button variant="secondary" onClick={() => void handleSearchOe()} busy={searchingOe} busyLabel={locale === "tr" ? "OE aranıyor…" : "Searching OE…"}>
                      {locale === "tr" ? "OE ile ürün ara" : "Find products by OE"}
                    </Button>
                    <Button onClick={() => void handleResolveQuoteLine()} disabled={resyncingCatalog || importingLines || catalogTransferRunning} busy={resolvingLine} busyLabel={t("sales.orders.resolving")}>
                      {t("sales.orders.addNewRow")}
                    </Button>
                    <Button variant="secondary" onClick={() => {
                      if (workbenchModeRef.current !== "new" || selectedLocalSalesOrderId || externalSelectedSalesOrderId) {
                        actionFeedback.fail(locale === "tr" ? "Kaydedilmiş siparişe dosya yüklenemez. Ürünleri tek tek ekleyebilirsiniz." : "Files cannot be imported into a saved order. Add products individually.");
                        return;
                      }
                      if (resyncingCatalogRef.current || resolvingLineRef.current || importingLinesRef.current || catalogTransferInFlightRef.current) {
                        actionFeedback.fail(locale === "tr" ? "Devam eden işlem tamamlanınca dosyayı yükleyin." : "Wait for the current operation before importing a file.");
                        return;
                      }
                      importRef.current?.click();
                    }} disabled={workbenchMode !== "new" || Boolean(selectedLocalSalesOrderId) || Boolean(externalSelectedSalesOrderId) || resyncingCatalog || resolvingLine || catalogTransferRunning} busy={importingLines} busyLabel={t("sales.orders.importing")}>
                      {t("sales.orders.addItemsInBulk")}
                    </Button>
                  </div>
                  {oeSearchMessage ? <div className="info-text" role="status">{oeSearchMessage}</div> : null}
                  {oeCandidates.length ? (
                    <div style={{ maxHeight: 320, overflowY: "auto", marginTop: 12 }}>
                      {oeCandidates.map((row) => (
                        <div key={row.product_id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "8px 0", borderBottom: "1px solid #dce4ec" }}>
                          <div>
                            <strong>{row.brand} · {row.product_code}</strong>
                            <div className="info-text">{row.description || "—"}{row.vehicle ? ` · ${row.vehicle}` : ""}</div>
                            {hasAmbiguousSku(oeCandidates, row) ? <div className="error-text">{locale === "tr" ? "Aynı marka ve kodla birden fazla katalog kaydı var; önce kayıtlar incelenmeli." : "Multiple catalog records share this brand and code; review them first."}</div> : null}
                          </div>
                          <Button variant="secondary" disabled={hasAmbiguousSku(oeCandidates, row)} onClick={() => selectOeCandidate(row)}>
                            {locale === "tr" ? "Bu ürünü seç" : "Select product"}
                          </Button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="quote-bottom-right">
                <div className="quote-summary-card">
                  {hasIncompleteSalesPrices || hasIncompletePurchasePrices ? (
                    <p role="status" className="info-text">{t("sales.orders.partialPriceSummary")}</p>
                  ) : null}
                  <div className="quote-summary-row">
                    <span>{t(hasIncompleteSalesPrices ? "sales.orders.pricedSalesSubtotal" : "sales.orders.subTotal")}</span>
                    <strong>{showSalesTotals ? formatMoney(draftTotals.subtotal, currency) : "—"}</strong>
                  </div>
                  <div className="quote-summary-row">
                    <span>{t("sales.orders.discount")}</span>
                    <div className="quote-summary-input-wrap">
                      <input className="field__input quote-total-input" value={discountAmount} onChange={(event) => setDiscountAmount(event.target.value)} placeholder="0.00" />
                    </div>
                  </div>
                  <div className="quote-summary-row">
                    <span>{t("sales.orders.shipping")}</span>
                    <div className="quote-summary-input-wrap">
                      <input className="field__input quote-total-input" value={shippingCost} onChange={(event) => setShippingCost(event.target.value)} placeholder="0.00" />
                    </div>
                  </div>
                  <div className="quote-summary-row quote-summary-row--total">
                    <span>{t(hasIncompleteSalesPrices ? "sales.orders.partialSalesTotal" : "sales.orders.totalAmount")}</span>
                    <strong>{showSalesTotals ? formatMoney(draftTotals.totalAmount, currency) : "—"}</strong>
                  </div>

                  <div className="quote-summary-internal">
                    <div className="quote-summary-mini">
                      <span>{t(hasIncompletePurchasePrices ? "sales.orders.partialPurchaseTotal" : "sales.orders.purchaseTotal")}</span>
                      <strong>{showPurchaseTotal ? formatMoney(draftTotals.purchase, currency) : "—"}</strong>
                    </div>
                    <div className="quote-summary-mini">
                      <span>{t("sales.orders.profit")}</span>
                      <strong>{hasIncompleteSalesPrices || hasIncompletePurchasePrices ? "—" : formatMoney(draftTotals.profit, currency)}</strong>
                    </div>
                    <div className="quote-summary-mini">
                      <span>{t("sales.orders.marginPercent")}</span>
                      <strong>{hasIncompleteSalesPrices || hasIncompletePurchasePrices ? "—" : `${draftTotals.margin}%`}</strong>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      ) : null}

      {invoicePromptOpen && pendingConfirmedOrder ? (
        <div className="modal-backdrop">
          <DraggableSurface className="modal-card" dragHandleSelector=".draggable-surface__handle">
            <div className="modal-card__header draggable-surface__handle">
              <h3>{t("sales.orders.convertToInvoiceQuestion")}</h3>
              <p>{t("sales.orders.convertToInvoiceDescription", { salesOrderNo: pendingConfirmedOrder.sales_order_no })}</p>
            </div>
            <div className="modal-hint">
              {t("sales.orders.modalCustomerAmount", {
                customerName: pendingConfirmedOrder.customer_name || "-",
                amount: formatMoney(pendingConfirmedOrder.sales_total, pendingConfirmedOrder.currency),
              })}
            </div>
            <div className="modal-actions">
              <Button
                variant="secondary"
                onClick={() => {
                  setInvoicePromptOpen(false);
                  setPendingConfirmedOrder(null);
                  actionFeedback.succeed(t("sales.orders.invoiceConversionPostponed"));
                }}
                disabled={creatingInvoice}
              >
                {t("sales.orders.later")}
              </Button>
              <Button onClick={() => void handleConvertConfirmedToInvoice()} busy={creatingInvoice} busyLabel={t("sales.orders.creatingInvoice")}>
                {t("sales.orders.convertToInvoice")}
              </Button>
            </div>
          </DraggableSurface>
        </div>
      ) : null}

      {quoteLinePreview ? (
        <div className="modal-backdrop" onClick={() => setQuoteLinePreview(null)}>
          <DraggableSurface className="modal-card" dragHandleSelector=".draggable-surface__handle" onClick={(event) => event.stopPropagation()}>
            <div className="modal-card__header draggable-surface__handle">
              <h3>{quoteLinePreview.resolvedCode || quoteLinePreview.requestedCode || "-"}</h3>
              <p>{t("sales.orders.linePreview")}</p>
            </div>
            <div className="document-marks document-marks--compact">
              <span className="mark-badge">{quoteLinePreview.brand || t("sales.orders.noBrand")}</span>
              {getQuoteBuilderLineIssues(t, quoteLinePreview).map((issue) => (
                <span
                  key={`${quoteLinePreview.lineId}-${issue}`}
                  className={`mark-badge ${
                    issue === t("sales.warnings.discontinued") || issue.startsWith(t("sales.warnings.productDataConflict"))
                      ? "mark-badge--danger"
                      : issue === t("sales.warnings.replacement")
                        ? "mark-badge--accent"
                        : "mark-badge--info"
                  }`}
                >
                  {issue}
                </span>
              ))}
            </div>
            <div className="workbench-detail-list">
              <div><span>{t("sales.orders.description")}</span><strong>{quoteLinePreview.description || "-"}</strong></div>
              <div><span>{t("sales.orders.requestedCode")}</span><strong>{quoteLinePreview.requestedCode || "-"}</strong></div>
              <div><span>{t("sales.orders.quantity")}</span><strong>{quoteLinePreview.qty}</strong></div>
              <div><span>{t("sales.orders.origin")}</span><strong>{quoteLinePreview.origin || "-"}</strong></div>
              <div><span>{t("sales.orders.weight")}</span><strong>{quoteLinePreview.weight_kg ?? "-"}</strong></div>
              <div><span>{t("sales.orders.supplier")}</span><strong>{quoteLinePreview.supplier_name || "-"}</strong></div>
              <div><span>{t("sales.orders.buy")}</span><strong>{formatMoney(quoteLinePreview.buy_price, currency)}</strong></div>
              <div><span>{t("sales.orders.sell")}</span><strong>{formatMoney(quoteLinePreview.sell_price, currency)}</strong></div>
              <div><span>{t("sales.orders.priceDate")}</span><strong>{formatDate(quoteLinePreview.price_date)}</strong></div>
              {quoteLinePreview.has_product_conflict ? (
                <div>
                  <span>{t("sales.orders.productReviewFields")}</span>
                  <strong>{(quoteLinePreview.product_conflict_fields || []).map((field) => field.replace(/_/g, " ")).join(", ") || "-"}</strong>
                </div>
              ) : null}
            </div>
            {quoteLinePreview.codeChanged ? <div className="warning-text">{quoteLinePreview.codeChangeWarning}</div> : null}
            {quoteLinePreview.notes ? <div className="info-text">{quoteLinePreview.notes}</div> : null}
            <div className="modal-actions">
              <Button variant="secondary" onClick={() => setQuoteLinePreview(null)}>
                {t("common.close")}
              </Button>
            </div>
          </DraggableSurface>
        </div>
      ) : null}
    </PageShell>
  );
}
