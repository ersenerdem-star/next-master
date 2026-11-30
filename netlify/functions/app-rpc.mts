import type { Config, Context } from "@netlify/functions";
import { buildRestUrl, getJson, HttpRequestError, HttpTimeoutError, json, readJson, sendJson, serviceRoleHeaders } from "./_shared/http.mts";
import { getAppAuthStatus, resolveCaller } from "./_shared/app-auth.mts";
import { normalizeLifecycleStatus, sanitizeCatalogOemNumbers } from "./_shared/catalog-standardization.mts";
import { normalizeCatalogMarketSegment } from "./_shared/catalog/catalog-segments.mts";
import { canAccessCustomerOps, canAccessOperationsModules, isSuperadminRole } from "./_shared/roles.mts";
import { sanitizeUserFacingError } from "./_shared/user-message.mts";
import { cleanupCatalogStorageSource } from "./_shared/catalog-storage.mts";
import { catalogStorageImportTargetEnabled } from "./_shared/catalog-import-target.mts";

const ALLOWED_RPCS = new Set([
  "report_supplier_catalog_metadata",
  "report_supplier_comparison_offers",
  "report_supplier_comparison_note_indicators",
  "report_supplier_comparison_sorted",
  "report_supplier_comparison_cursor",
  "report_catalog_product_sort_page",
  "save_manual_supplier_price",
  "resolve_purchase_order_vendors",
  "sales_order_purchase_analysis_options",
  "sales_order_exact_oe_candidates",
  "reporting_customer_balance_by_brand_product",
  "reporting_supplier_balance_by_brand_product",
  "reporting_sales_margin_report",
  "reporting_sales_orders_brand_summary",
  "reporting_sales_orders_brand_details",
  "reporting_sales_orders_brand_customers",
  "confirm_sales_order_with_purchases_atomic",
  "confirm_sales_order_with_purchases_safe",
  "admin_list_org_users",
  "admin_list_org_users_with_access",
  "assert_legacy_supplier_price_write_allowed",
  "begin_catalog_import",
  "begin_catalog_import_storage",
  "complete_catalog_import_storage_upload",
  "fail_catalog_import_storage_upload",
  "begin_supplier_price_import",
  "begin_customer_price_list_replace",
  "bulk_import_catalog",
  "bulk_import_supplier_prices",
  "cloud_catalog_page",
  "cloud_catalog_integrity_page",
  "cloud_master_export",
  "cloud_master_page",
  "cloud_master_page_fast",
  "cloud_master_priced_export_page_fast",
  "cloud_master_priced_page_fast",
  "cloud_master_published_price_page_v3",
  "delete_bill_guarded",
  "delete_invoice_guarded",
  "delete_payment_made_guarded",
  "delete_payment_received_guarded",
  "delete_purchase_order_guarded",
  "delete_purchase_orders_guarded_batch",
  "delete_sales_order_guarded",
  "delete_sales_orders_guarded_batch",
  "get_latest_supplier_price_rollup_refresh_run",
  "get_catalog_integrity_summary",
  "get_catalog_operations_brand_status",
  "get_catalog_product_integrity",
  "get_catalog_product_details",
  "queue_supplier_price_catalog_sync",
  "queue_supplier_price_import_finalize",
  "queue_catalog_import_processing",
  "queue_supplier_price_rollups_refresh",
  "post_invoice_stock_movements",
  "search_catalog_products",
  "cloud_quote_supplier_options",
  "cloud_quote_supplier_options_v3",
  "cloud_quote_supplier_commercial_options_v3",
  "cloud_quote_supplier_quantity_options",
  "cloud_current_supplier_price_options",
  "cloud_current_supplier_price_options_batch",
  "cloud_sales_order_preserved_supplier_lines",
  "cloud_supplier_order_rules",
  "cloud_resolve_quote_line",
  "cloud_resolve_quote_line_v3",
  "cloud_supplier_brand_summary",
  "cloud_supplier_price_page",
  "cloud_supplier_price_page_with_rules",
  "cloud_supplier_price_commercial_page_v3",
  "delete_catalog_product_guarded",
  "deactivate_supplier_prices_by_filter",
  "fail_catalog_import",
  "fail_supplier_price_import",
  "fail_customer_price_list_replace",
  "finalize_catalog_import",
  "finalize_supplier_price_import_batch",
  "finalize_supplier_price_import",
  "finalize_customer_price_list_replace",
  "get_cloud_quote",
  "list_cloud_quotes",
  "list_cloud_suppliers",
  "post_purchase_receive_atomic",
  "reverse_invoice_stock_movements",
  "reassign_purchase_order_supplier_atomic",
  "apply_purchase_order_sourcing_plan_atomic",
  "save_bill_atomic",
  "save_invoice_atomic",
  "create_full_sales_invoices_atomic",
  "save_payment_made_atomic",
  "save_payment_received_atomic",
  "save_purchase_order_atomic",
  "save_sales_order_atomic",
  "cancel_catalog_import",
  "cancel_customer_price_list_replace",
  "seal_catalog_import_stage_only",
  "stage_catalog_import_chunk",
  "stage_customer_price_list_replace_chunk",
  "stage_supplier_price_import_chunk",
  "validate_catalog_import",
  "touch_user_presence",
]);

const SUPERADMIN_RPCS = new Set([
  "save_manual_supplier_price",
  "sales_order_purchase_analysis_options",
  "admin_list_org_users",
  "admin_list_org_users_with_access",
  "bulk_import_catalog",
  "cloud_catalog_page",
  "cloud_catalog_integrity_page",
  "cloud_supplier_brand_summary",
  "cloud_supplier_price_page",
  "cloud_supplier_price_page_with_rules",
  "cloud_supplier_price_commercial_page_v3",
  "delete_catalog_product_guarded",
  "deactivate_supplier_prices_by_filter",
  "get_latest_supplier_price_rollup_refresh_run",
  "get_catalog_integrity_summary",
  "get_catalog_operations_brand_status",
  "get_catalog_product_integrity",
  "get_catalog_product_details",
  "list_cloud_suppliers",
  "queue_supplier_price_rollups_refresh",
  "search_catalog_products",
]);

const OPERATIONS_RPCS = new Set([
  "report_supplier_catalog_metadata",
  "report_supplier_comparison_offers",
  "report_supplier_comparison_note_indicators",
  "report_supplier_comparison_sorted",
  "report_supplier_comparison_cursor",
  "report_catalog_product_sort_page",
  "assert_legacy_supplier_price_write_allowed",
  "begin_catalog_import",
  "begin_catalog_import_storage",
  "complete_catalog_import_storage_upload",
  "fail_catalog_import_storage_upload",
  "begin_customer_price_list_replace",
  "begin_supplier_price_import",
  "bulk_import_supplier_prices",
  "cloud_master_export",
  "cloud_master_page",
  "cloud_master_page_fast",
  "cloud_master_priced_export_page_fast",
  "cloud_master_priced_page_fast",
  "cloud_master_published_price_page_v3",
  "cancel_catalog_import",
  "cancel_customer_price_list_replace",
  "delete_bill_guarded",
  "delete_invoice_guarded",
  "fail_catalog_import",
  "fail_customer_price_list_replace",
  "fail_supplier_price_import",
  "finalize_catalog_import",
  "finalize_supplier_price_import_batch",
  "finalize_customer_price_list_replace",
  "finalize_supplier_price_import",
  "delete_payment_made_guarded",
  "delete_payment_received_guarded",
  "post_purchase_receive_atomic",
  "post_invoice_stock_movements",
  "reverse_invoice_stock_movements",
  "queue_supplier_price_catalog_sync",
  "queue_supplier_price_import_finalize",
  "queue_catalog_import_processing",
  "reassign_purchase_order_supplier_atomic",
  "apply_purchase_order_sourcing_plan_atomic",
  "save_bill_atomic",
  "save_invoice_atomic",
  "create_full_sales_invoices_atomic",
  "save_payment_made_atomic",
  "save_payment_received_atomic",
  "seal_catalog_import_stage_only",
  "stage_catalog_import_chunk",
  "validate_catalog_import",
  "stage_supplier_price_import_chunk",
  "stage_customer_price_list_replace_chunk",
]);

const CUSTOMER_STAFF_RPCS = new Set([
  "sales_order_exact_oe_candidates",
  "resolve_purchase_order_vendors",
  "confirm_sales_order_with_purchases_atomic",
  "confirm_sales_order_with_purchases_safe",
  "cloud_quote_supplier_options",
  "cloud_quote_supplier_options_v3",
  "cloud_quote_supplier_commercial_options_v3",
  "cloud_quote_supplier_quantity_options",
  "cloud_current_supplier_price_options",
  "cloud_current_supplier_price_options_batch",
  "cloud_sales_order_preserved_supplier_lines",
  "cloud_supplier_order_rules",
  "cloud_resolve_quote_line",
  "cloud_resolve_quote_line_v3",
  "delete_purchase_order_guarded",
  "delete_purchase_orders_guarded_batch",
  "delete_sales_order_guarded",
  "delete_sales_orders_guarded_batch",
  "get_cloud_quote",
  "list_cloud_quotes",
  "save_purchase_order_atomic",
  "save_sales_order_atomic",
  "touch_user_presence",
]);

type CatalogSourceRow = {
  id?: string | null;
  product_code?: string | null;
  description?: string | null;
  oem_no?: string | null;
  vehicle?: string | null;
  hs_code?: string | null;
  origin?: string | null;
  market_segment?: string | null;
  weight_kg?: number | string | null;
  image_url?: string | null;
  brand_id?: string | null;
  normalized_code?: string | null;
  normalized_oem?: string | null;
  lifecycle_status?: string | null;
  lifecycle_note?: string | null;
};

type BrandMapCacheEntry = {
  byId: Map<string, string>;
  byName: Map<string, string>;
  expiresAt: number;
};

const BRAND_MAP_CACHE_TTL_MS = 2 * 60 * 1000;
const BRAND_COUNT_CACHE_TTL_MS = 5 * 60 * 1000;
const BRAND_COUNT_SOFT_TIMEOUT_MS = 1500;
const CODE_SEARCH_EXPANSION_THRESHOLD = 8;
const brandMapCache = new Map<string, BrandMapCacheEntry>();
const brandCountCache = new Map<string, { count: number; expiresAt: number }>();
const DESCRIPTION_FAMILY_STOPWORDS = new Set([
  "and",
  "the",
  "with",
  "without",
  "for",
  "kit",
  "set",
  "repair",
  "service",
  "assy",
  "assembly",
  "complete",
  "rear",
  "front",
  "left",
  "right",
  "upper",
  "lower",
  "inner",
  "outer",
  "heavy",
  "duty",
  "truck",
  "vehicle",
  "part",
]);

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function syncSupplierCatalogInBatches(
  supabaseUrl: string,
  headers: Record<string, string>,
  runId: string,
  organizationId: string,
  actorId: string,
) {
  let latest: { status?: string; has_more?: boolean; catalog_sync_status?: string } | null = null;
  for (let batch = 0; batch < 4; batch += 1) {
    latest = await sendJson<{ status?: string; has_more?: boolean; catalog_sync_status?: string }>(
      `${supabaseUrl}/rest/v1/rpc/sync_supplier_price_catalog_batch_system`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          input_run_id: runId,
          input_organization_id: organizationId,
          input_actor_id: actorId,
          input_batch_size: 1000,
        }),
        timeoutMs: 55_000,
      },
    );
    const status = String(latest?.catalog_sync_status || latest?.status || "");
    if (status === "succeeded" || latest?.has_more === false) break;
  }
  return latest;
}

function normalizePartCode(value: string) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function isStatementTimeoutLike(error: unknown) {
  const normalized = String(error || "").toLowerCase();
  return (
    normalized.includes("statement timeout") ||
    normalized.includes("canceling statement due to statement timeout") ||
    normalized.includes("the request took too long")
  );
}

function sortCatalogRowsByProductCode<T extends CatalogSourceRow>(rows: T[]) {
  return [...rows].sort((left, right) =>
    String(left.product_code || "").localeCompare(String(right.product_code || ""), undefined, {
      numeric: true,
      sensitivity: "base",
    }),
  );
}

function normalizeOriginalNumberSearch(value: string) {
  const normalized = normalizePartCode(value);
  if (!normalized) return "";
  const stripped = normalized.replace(/^[A-Z]{1,3}(?=\d{6,}$)/, "");
  return stripped || normalized;
}

function buildLooseOriginalNumberPattern(value: string, wildcard = "*") {
  const normalized = normalizeOriginalNumberSearch(value);
  if (!normalized) return "";
  return normalized.split("").join(wildcard);
}

function buildSeparatorInsensitivePattern(value: string, wildcard = "*") {
  const tokens = String(value || "")
    .toUpperCase()
    .match(/[A-Z0-9]+/g);
  if (!tokens?.length) return "";
  return tokens.join(wildcard);
}

function buildOriginalNumberVariants(value: string) {
  const variants = new Set<string>();
  const normalized = normalizePartCode(value);
  if (normalized) variants.add(normalized);
  const normalizedOriginal = normalizeOriginalNumberSearch(value);
  if (normalizedOriginal) variants.add(normalizedOriginal);
  const edgeStripped = normalized
    .replace(/^[A-Z]{1,4}(?=\d{6,}[A-Z]{0,4}$)/, "")
    .replace(/[A-Z]{1,4}$/, "");
  if (edgeStripped) variants.add(edgeStripped);
  for (const digitRun of normalized.match(/\d{6,}/g) || []) {
    variants.add(digitRun);
  }
  return [...variants];
}

function buildComparableOriginalNumberTokens(value: string) {
  const tokens = new Set<string>();
  for (const variant of buildOriginalNumberVariants(value)) {
    const normalized = normalizePartCode(variant);
    if (normalized.length >= 6) tokens.add(normalized);
    const stripped = normalized.replace(/^[A-Z]{1,4}(?=\d{6,}[A-Z]{0,4}$)/, "").replace(/[A-Z]{1,4}$/, "");
    if (stripped.length >= 6) tokens.add(stripped);
    for (const digitRun of normalized.match(/\d{6,}/g) || []) {
      if (digitRun.length >= 6) tokens.add(digitRun);
    }
  }
  return [...tokens];
}

function splitOriginalNumberCandidates(value: string) {
  const raw = String(value || "").replace(/\r/g, "\n").trim();
  if (!raw) return [];
  const pieces = raw
    .split(/[,;\n|]+/g)
    .map((part) => part.trim())
    .filter(Boolean);
  return pieces.length ? pieces : [raw];
}

function matchesOriginalNumberSearch(haystack: string, needle: string) {
  const needleTokens = buildComparableOriginalNumberTokens(needle);
  if (!needleTokens.length) return false;
  const candidates = splitOriginalNumberCandidates(haystack);
  if (candidates.some((candidate) => buildComparableOriginalNumberTokens(candidate).some((token) => needleTokens.includes(token)))) {
    return true;
  }
  return buildComparableOriginalNumberTokens(haystack).some((token) => needleTokens.includes(token));
}

function shouldRunLooseOriginalNumberSearch(search: string) {
  return normalizeOriginalNumberSearch(search).length >= 6;
}

function isLikelyCatalogCodeSearch(search: string) {
  const value = String(search || "").trim();
  if (!value) return false;
  return /\d/.test(value) || /[-/+.()]/.test(value);
}

function shouldStrictlyFilterCodeSearch(search: string) {
  const normalizedOriginal = normalizeOriginalNumberSearch(search);
  return isLikelyCatalogCodeSearch(search) && normalizedOriginal.length >= 6;
}

function buildCatalogSearchOr(search: string, normalizedSearch: string, mode: "strict" | "loose") {
  const escaped = search.replace(/[%*(),]/g, " ").trim();
  const normalizedOriginalSearch = normalizeOriginalNumberSearch(search);
  const normalizedSearchVariants = buildOriginalNumberVariants(search).filter((variant) => variant.length >= 6);
  const clauses = new Set<string>();
  const isCodeSearch = isLikelyCatalogCodeSearch(search);

  if (isCodeSearch) {
    const strictVariants = [...new Set(
      [normalizedSearch, ...normalizedSearchVariants]
        .map((variant) => String(variant || "").trim())
        .filter((variant) => variant.length >= 3),
    )];
    for (const variant of strictVariants) {
      clauses.add(`normalized_code.eq.${variant}`);
      clauses.add(`normalized_oem.eq.${variant}`);
      clauses.add(`normalized_code.like.${variant}*`);
      clauses.add(`normalized_oem.like.${variant}*`);
      if (mode === "loose" && variant.length >= 8) {
        clauses.add(`normalized_oem.like.*${variant}*`);
      }
      if (variant.length <= 24) {
        clauses.add(`product_code.ilike.${variant}*`);
      }
    }
    if (mode === "loose" && normalizedOriginalSearch.length >= 6) {
      clauses.add(`normalized_oem.like.*${normalizedOriginalSearch}*`);
    }
    return `(${[...clauses].join(",")})`;
  }

  const looseOriginalPattern = buildLooseOriginalNumberPattern(search);
  const separatorInsensitivePattern = buildSeparatorInsensitivePattern(search);
  if (escaped) {
    clauses.add(`product_code.ilike.*${escaped}*`);
    clauses.add(`oem_no.ilike.*${escaped}*`);
    clauses.add(`description.ilike.*${escaped}*`);
    clauses.add(`vehicle.ilike.*${escaped}*`);
  }
  if (separatorInsensitivePattern && separatorInsensitivePattern !== escaped.toUpperCase()) {
    clauses.add(`product_code.ilike.*${separatorInsensitivePattern}*`);
    clauses.add(`oem_no.ilike.*${separatorInsensitivePattern}*`);
  }
  if (normalizedSearch.length >= 3) {
    clauses.add(`normalized_code.eq.${normalizedSearch}`);
    clauses.add(`normalized_oem.eq.${normalizedSearch}`);
    clauses.add(`normalized_code.like.${normalizedSearch}*`);
    clauses.add(`normalized_oem.like.${normalizedSearch}*`);
    if (normalizedSearch.length <= 8) {
      clauses.add(`product_code.ilike.*${normalizedSearch}*`);
      clauses.add(`oem_no.ilike.*${normalizedSearch}*`);
    }
  }
  if (mode === "loose" && looseOriginalPattern.length >= 6) {
    clauses.add(`oem_no.ilike.*${looseOriginalPattern}*`);
  }
  if (mode === "loose" && normalizedOriginalSearch.length >= 6) {
    clauses.add(`normalized_oem.like.*${normalizedOriginalSearch}*`);
  }
  return `(${[...clauses].join(",")})`;
}

function buildCatalogRowDedupKey(row: CatalogSourceRow) {
  const brandId = String(row.brand_id || "").trim();
  const normalizedCode = String(row.normalized_code || normalizePartCode(String(row.product_code || ""))).trim();
  const marketSegment = normalizeCatalogMarketSegment(String(row.market_segment || "")) || "";
  if (brandId && normalizedCode) return `${brandId}::${marketSegment}::${normalizedCode}`;
  return String(row.id || row.product_code || "").trim();
}

function scoreCatalogRowCompleteness(row: CatalogSourceRow) {
  let score = 0;
  if (String(row.image_url || "").trim()) score += 4;
  if (String(row.oem_no || "").trim()) score += 3;
  if (String(row.vehicle || "").trim()) score += 3;
  if (String(row.description || "").trim()) score += 2;
  if (String(row.hs_code || "").trim()) score += 1;
  if (String(row.origin || "").trim()) score += 1;
  if (normalizeCatalogMarketSegment(String(row.market_segment || ""))) score += 1;
  if (row.weight_kg != null && String(row.weight_kg).trim() !== "") score += 1;
  if (normalizeLifecycleStatus(`${String(row.lifecycle_status || "")} ${String(row.lifecycle_note || "")}`) !== "discontinued") score += 1;
  return score;
}

function dedupeCatalogRows(rows: CatalogSourceRow[]) {
  const bestByKey = new Map<string, CatalogSourceRow>();
  for (const row of rows) {
    const key = buildCatalogRowDedupKey(row);
    if (!key) continue;
    const current = bestByKey.get(key);
    if (!current || scoreCatalogRowCompleteness(row) > scoreCatalogRowCompleteness(current)) {
      bestByKey.set(key, row);
    }
  }
  return [...bestByKey.values()];
}

function supplementalSearchVariants(search: string) {
  const normalized = normalizePartCode(search);
  return buildOriginalNumberVariants(search).filter((variant) => variant.length >= 6 && variant !== normalized);
}

function buildOriginalNumberFamilyCore(search: string) {
  return normalizeOriginalNumberSearch(search);
}

function buildOriginalNumberFamilyTokens(search: string) {
  const tokens = new Set<string>();
  for (const variant of buildOriginalNumberVariants(search)) {
    const cleaned = variant.replace(/^[A-Z]{1,4}(?=\d{6,}[A-Z]{0,4}$)/, "").replace(/[A-Z]{1,4}$/, "");
    if (cleaned.length >= 6) tokens.add(cleaned);
    if (variant.length >= 6) tokens.add(variant);
    for (const digitRun of variant.match(/\d{6,}/g) || []) {
      tokens.add(digitRun);
    }
  }
  return [...tokens].filter((token) => token.length >= 6);
}

function buildOriginalNumberFamilyClauses(search: string) {
  const clauses = new Set<string>();
  for (const token of buildOriginalNumberFamilyTokens(search)) {
    clauses.add(`normalized_oem.eq.${token}`);
    clauses.add(`normalized_code.eq.${token}`);
    clauses.add(`normalized_code.like.${token}*`);
    clauses.add(`normalized_oem.like.${token}*`);
    if (token.length >= 8) {
      clauses.add(`normalized_oem.like.*${token}*`);
    }
    if (!/^\d+$/.test(token) || token.length >= 8) {
      clauses.add(`product_code.ilike.${token}*`);
    }
  }
  return [...clauses];
}

function collectCatalogComparableTokensFromRows(rows: CatalogSourceRow[]) {
  const tokens = new Set<string>();
  for (const row of rows) {
    for (const candidate of [
      String(row.product_code || ""),
      String(row.normalized_code || ""),
      String(row.oem_no || ""),
      String(row.normalized_oem || ""),
    ]) {
      for (const token of buildComparableOriginalNumberTokens(candidate)) {
        if (token.length >= 6) tokens.add(token);
      }
    }
  }
  return [...tokens].slice(0, 12);
}

function buildCatalogSeedExpansionClauses(tokens: string[]) {
  const clauses = new Set<string>();
  for (const token of tokens) {
    clauses.add(`normalized_code.eq.${token}`);
    clauses.add(`normalized_oem.eq.${token}`);
    clauses.add(`normalized_code.like.${token}*`);
    clauses.add(`normalized_oem.like.${token}*`);
    if (token.length >= 8) {
      clauses.add(`normalized_oem.like.*${token}*`);
    }
    if (!/^\d+$/.test(token) || token.length >= 8) {
      clauses.add(`product_code.ilike.${token}*`);
    }
  }
  return [...clauses];
}

function matchesCatalogSeedTokenRow(row: CatalogSourceRow, seedTokens: Set<string>) {
  if (!seedTokens.size) return false;
  return [
    String(row.product_code || ""),
    String(row.normalized_code || ""),
    String(row.oem_no || ""),
    String(row.normalized_oem || ""),
  ].some((candidate) => buildComparableOriginalNumberTokens(candidate).some((token) => seedTokens.has(token)));
}

function matchesCatalogFamilyRow(row: CatalogSourceRow, search: string) {
  const familyVariants = buildOriginalNumberFamilyTokens(search);
  if (!familyVariants.length) return false;
  const normalizedProductCode = normalizePartCode(String(row.product_code || ""));
  const normalizedCode = normalizePartCode(String(row.normalized_code || ""));
  const normalizedOem = normalizePartCode(String(row.normalized_oem || ""));
  return (
    matchesOriginalNumberSearch(String(row.oem_no || row.normalized_oem || ""), search) ||
    familyVariants.some(
      (variant) =>
        normalizedProductCode === variant ||
        normalizedCode === variant ||
        normalizedOem === variant ||
        buildComparableOriginalNumberTokens(String(row.product_code || "")).includes(variant) ||
        buildComparableOriginalNumberTokens(String(row.normalized_oem || row.oem_no || "")).includes(variant),
    )
  );
}

function matchesCatalogExactFamilyRow(row: CatalogSourceRow, search: string) {
  const familyVariants = new Set(buildOriginalNumberFamilyTokens(search));
  if (!familyVariants.size) return false;
  const normalizedProductCode = normalizePartCode(String(row.product_code || ""));
  const normalizedCode = normalizePartCode(String(row.normalized_code || ""));
  const normalizedOem = normalizePartCode(String(row.normalized_oem || ""));
  if (familyVariants.has(normalizedProductCode) || familyVariants.has(normalizedCode) || familyVariants.has(normalizedOem)) {
    return true;
  }
  return splitOriginalNumberCandidates(String(row.oem_no || "")).some((candidate) =>
    buildOriginalNumberVariants(candidate).some((variant) => familyVariants.has(variant)),
  );
}

function extractDescriptionFamilyTokens(value: string) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/g)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3 && !/\d/.test(token) && !DESCRIPTION_FAMILY_STOPWORDS.has(token))
    .slice(0, 6);
}

function resolveCatalogFamilyAnchor(rows: CatalogSourceRow[]) {
  const tokenLists = rows
    .map((row) => extractDescriptionFamilyTokens(String(row.description || "")))
    .filter((tokens) => tokens.length);
  if (!tokenLists.length) return [] as string[];
  const intersection = tokenLists.reduce<string[]>((current, tokens) => current.filter((token) => tokens.includes(token)), [...tokenLists[0]]);
  if (intersection.length) return intersection.slice(0, 3);
  return tokenLists[0].slice(0, 3);
}

function matchesCatalogDescriptionFamily(row: CatalogSourceRow, anchorTokens: string[]) {
  if (!anchorTokens.length) return true;
  const rowTokens = extractDescriptionFamilyTokens(String(row.description || ""));
  return rowTokens.some((token) => anchorTokens.includes(token));
}

function hasCatalogReplacementMatch(
  row: CatalogSourceRow,
  replacementRowsByKey: Map<string, { old_code: string; new_code: string; reason: string | null }>,
) {
  const brandId = String(row.brand_id || "");
  const normalizedCode = String(row.normalized_code || normalizePartCode(String(row.product_code || "")));
  return replacementRowsByKey.has(`${brandId}::${normalizedCode}`);
}

function filterCatalogRowsBySearchRelevance(
  rows: CatalogSourceRow[],
  search: string,
  replacementRowsByKey: Map<string, { old_code: string; new_code: string; reason: string | null }> = new Map(),
) {
  const deduped = dedupeCatalogRows(rows);
  if (!search || !shouldStrictlyFilterCodeSearch(search)) return deduped;
  const exactRows = deduped.filter((row) => matchesCatalogExactFamilyRow(row, search) || hasCatalogReplacementMatch(row, replacementRowsByKey));
  if (!exactRows.length) {
    return deduped.filter((row) => matchesCatalogExactFamilyRow(row, search) || hasCatalogReplacementMatch(row, replacementRowsByKey));
  }
  const seedTokens = new Set(collectCatalogComparableTokensFromRows(exactRows));
  const anchorTokens = resolveCatalogFamilyAnchor(exactRows);
  return deduped.filter((row) => {
    if (exactRows.includes(row)) return true;
    if (hasCatalogReplacementMatch(row, replacementRowsByKey)) return true;
    if (!matchesCatalogFamilyRow(row, search) && !matchesCatalogSeedTokenRow(row, seedTokens)) return false;
    return matchesCatalogDescriptionFamily(row, anchorTokens);
  });
}

function parseContentRangeTotal(value: string | null, fallback: number) {
  if (!value) return fallback;
  const match = value.match(/\/(\d+|\*)$/);
  if (!match || match[1] === "*") return fallback;
  const total = Number(match[1]);
  return Number.isFinite(total) ? total : fallback;
}

function buildReplacementWarning(oldCode: string, newCode: string, reason?: string | null) {
  const previousCode = String(oldCode || "").trim();
  const replacementCode = String(newCode || "").trim();
  const detail = String(reason || "").trim();
  const base =
    previousCode && replacementCode
      ? `Old Code ${previousCode} => New Code ${replacementCode}.`
      : replacementCode
        ? `Use New Code ${replacementCode}.`
        : "Replacement code available.";
  return detail ? `${base} ${detail}` : base;
}

function brandCountCacheKey(organizationId: string, brandId: string) {
  return `${organizationId}::${brandId}`;
}

async function fetchRestRowsWithCount<T>(
  supabaseUrl: string,
  serviceRoleKey: string,
  table: string,
  params: Record<string, string>,
) {
  const response = await fetch(buildRestUrl(supabaseUrl, table, params), {
    headers: {
      ...serviceRoleHeaders(serviceRoleKey),
      Prefer: "count=planned",
    },
  });
  const data = await readJson<Array<T> & { message?: string; error?: string; msg?: string }>(response);
  if (!response.ok) {
    throw new Error(sanitizeUserFacingError(data?.msg || data?.message || data?.error || "Catalog request failed"));
  }
  return {
    rows: (data ?? []) as T[],
    totalCount: parseContentRangeTotal(response.headers.get("content-range"), Array.isArray(data) ? data.length : 0),
  };
}

async function fetchRestRows<T>(
  supabaseUrl: string,
  serviceRoleKey: string,
  table: string,
  params: Record<string, string>,
) {
  const response = await fetch(buildRestUrl(supabaseUrl, table, params), {
    headers: serviceRoleHeaders(serviceRoleKey),
  });
  const data = await readJson<Array<T> & { message?: string; error?: string; msg?: string }>(response);
  if (!response.ok) {
    const rawError = data?.msg || data?.message || data?.error || "Catalog request failed";
    if (isStatementTimeoutLike(rawError)) {
      throw new Error(String(rawError));
    }
    throw new Error(sanitizeUserFacingError(rawError));
  }
  return (data ?? []) as T[];
}

async function fetchRestRowsPaged<T>(
  supabaseUrl: string,
  serviceRoleKey: string,
  table: string,
  params: Record<string, string>,
  pageSize = 1000,
  maxPages = 5,
) {
  const rows: T[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const nextRows = await fetchRestRows<T>(supabaseUrl, serviceRoleKey, table, {
      ...params,
      limit: String(pageSize),
      offset: String(page * pageSize),
    });
    rows.push(...nextRows);
    if (nextRows.length < pageSize) break;
  }
  return rows;
}

async function fetchRestCountOnly(
  supabaseUrl: string,
  serviceRoleKey: string,
  table: string,
  params: Record<string, string>,
) {
  const response = await fetch(buildRestUrl(supabaseUrl, table, { ...params, select: "id", limit: "1", offset: "0" }), {
    headers: {
      ...serviceRoleHeaders(serviceRoleKey),
      Prefer: "count=planned",
    },
  });
  if (!response.ok) {
    const data = await readJson<{ message?: string; error?: string; msg?: string }>(response).catch(() => ({}));
    throw new Error(sanitizeUserFacingError(data?.msg || data?.message || data?.error || "Catalog count request failed"));
  }
  return parseContentRangeTotal(response.headers.get("content-range"), 0);
}

async function fetchRestCountOnlySoft(
  supabaseUrl: string,
  serviceRoleKey: string,
  table: string,
  params: Record<string, string>,
  countMode: "planned" | "exact" = "planned",
  timeoutMs = BRAND_COUNT_SOFT_TIMEOUT_MS,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(buildRestUrl(supabaseUrl, table, { ...params, select: "id", limit: "1", offset: "0" }), {
      headers: {
        ...serviceRoleHeaders(serviceRoleKey),
        Prefer: `count=${countMode}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return parseContentRangeTotal(response.headers.get("content-range"), 0);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCachedBrandCount(
  supabaseUrl: string,
  serviceRoleKey: string,
  organizationId: string,
  brandId: string,
) {
  const key = brandCountCacheKey(organizationId, brandId);
  const cached = brandCountCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.count;
  const count = await fetchRestCountOnlySoft(supabaseUrl, serviceRoleKey, "catalog_products", {
    organization_id: `eq.${organizationId}`,
    brand_id: `eq.${brandId}`,
  });
  if (count != null) {
    brandCountCache.set(key, {
      count,
      expiresAt: Date.now() + BRAND_COUNT_CACHE_TTL_MS,
    });
  }
  return count;
}

async function fetchBrandMaps(
  supabaseUrl: string,
  serviceRoleKey: string,
  organizationId: string,
  forceRefresh = false,
) {
  const cached = brandMapCache.get(organizationId);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return { byId: cached.byId, byName: cached.byName };
  }
  const { rows } = await fetchRestRowsWithCount<{ id?: string | null; name?: string | null }>(
    supabaseUrl,
    serviceRoleKey,
    "brands",
    {
      select: "id,name",
      organization_id: `eq.${organizationId}`,
      order: "name.asc",
      limit: "1000",
    },
  );
  const byId = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const row of rows) {
    const id = String(row.id || "").trim();
    const name = String(row.name || "").trim();
    if (!id || !name) continue;
    byId.set(id, name);
    byName.set(normalizePartCode(name), id);
  }
  brandMapCache.set(organizationId, {
    byId,
    byName,
    expiresAt: Date.now() + BRAND_MAP_CACHE_TTL_MS,
  });
  return { byId, byName };
}

async function fetchCatalogPageViaRpc(
  supabaseUrl: string,
  supabaseAnonKey: string,
  authorizationHeader: string,
  rpcName: "cloud_catalog_page" | "search_catalog_products",
  args: Record<string, unknown>,
) {
  return sendJson<Array<Record<string, unknown>>>(`${supabaseUrl}/rest/v1/rpc/${rpcName}`, {
    method: "POST",
    headers: {
      apikey: supabaseAnonKey,
      Authorization: authorizationHeader,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
}

async function fetchCloudCatalogPageViaRest(
  supabaseUrl: string,
  serviceRoleKey: string,
  caller: { organizationId: string },
  args: Record<string, unknown>,
) {
  const search = String(args.input_search || "").trim();
  const brand = String(args.input_brand || "").trim();
  const marketSegment = normalizeCatalogMarketSegment(String(args.input_market_segment || ""));
  const page = Math.max(1, Number(args.input_page || 1) || 1);
  const pageSize = Math.min(250, Math.max(1, Number(args.input_page_size || 50) || 50));
  const offset = (page - 1) * pageSize;
  const normalizedSearch = normalizePartCode(search);
  let brandMaps = await fetchBrandMaps(supabaseUrl, serviceRoleKey, caller.organizationId);
  let selectedBrandId = brand ? brandMaps.byName.get(normalizePartCode(brand)) || "" : "";

  /*
   * A newly imported brand can arrive after this function's in-memory map was
   * populated. Refresh once on a miss so a valid brand does not silently turn
   * into an unscoped catalog query (which makes the brand appear empty).
   */
  if (brand && !selectedBrandId) {
    brandMaps = await fetchBrandMaps(supabaseUrl, serviceRoleKey, caller.organizationId, true);
    selectedBrandId = brandMaps.byName.get(normalizePartCode(brand)) || "";
    if (!selectedBrandId) {
      throw new Error(`Catalog brand not found: ${brand}`);
    }
  }
  const strictCodeSearch = shouldStrictlyFilterCodeSearch(search);
  const searchBrandId = strictCodeSearch ? "" : selectedBrandId;
  const fetchLimit = search && strictCodeSearch ? Math.min(1000, Math.max((page + 1) * pageSize, 80)) : pageSize;
  const shouldConstrainCodeExpansion = strictCodeSearch;
  const select =
    "id,product_code,description,oem_no,vehicle,hs_code,origin,market_segment,weight_kg,image_url,brand_id,normalized_code,normalized_oem,lifecycle_status,lifecycle_note";
  const baseParams: Record<string, string> = {
    select,
    organization_id: `eq.${caller.organizationId}`,
    order: "product_code.asc",
    limit: String(fetchLimit),
    // Search results are merged and paginated after relevance filtering below.
    offset: String(search ? 0 : offset),
  };
  if (searchBrandId) baseParams.brand_id = `eq.${searchBrandId}`;
  if (marketSegment) baseParams.market_segment = `eq.${marketSegment}`;
  if (search) {
    baseParams.or = buildCatalogSearchOr(search, normalizedSearch, "strict");
  }

  if (!search && selectedBrandId) {
    let brandRows: CatalogSourceRow[];
    try {
      brandRows = await fetchRestRows<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", baseParams);
    } catch (error) {
      if (!isStatementTimeoutLike(error)) throw error;
      const fallbackParams = { ...baseParams };
      delete fallbackParams.order;
      brandRows = sortCatalogRowsByProductCode(
        await fetchRestRows<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", fallbackParams),
      );
    }
    let brandTotalCount = marketSegment
      ? await fetchRestCountOnlySoft(supabaseUrl, serviceRoleKey, "catalog_products", {
          organization_id: `eq.${caller.organizationId}`,
          brand_id: `eq.${selectedBrandId}`,
          market_segment: `eq.${marketSegment}`,
        })
      : await fetchCachedBrandCount(supabaseUrl, serviceRoleKey, caller.organizationId, selectedBrandId);
    const observedVisibleCount = offset + brandRows.length;
    if ((brandTotalCount ?? 0) < observedVisibleCount) {
      const exactCount = await fetchRestCountOnlySoft(
        supabaseUrl,
        serviceRoleKey,
        "catalog_products",
        {
          organization_id: `eq.${caller.organizationId}`,
          brand_id: `eq.${selectedBrandId}`,
          ...(marketSegment ? { market_segment: `eq.${marketSegment}` } : {}),
        },
        "exact",
      );
      brandTotalCount = exactCount != null && exactCount >= observedVisibleCount ? exactCount : null;
    }
    const fallbackTotalCount =
      brandTotalCount != null
        ? brandTotalCount
        : brandRows.length >= fetchLimit
          ? -(offset + brandRows.length)
          : brandRows.length;
    return brandRows.map((row) => ({
      total_count: fallbackTotalCount,
      product_id: String(row.id || ""),
      product_code: String(row.product_code || ""),
      brand: brandMaps.byId.get(String(row.brand_id || "")) || "",
      image_url: String(row.image_url || ""),
      description: String(row.description || ""),
      oem_no: sanitizeCatalogOemNumbers(row.oem_no),
      vehicle: String(row.vehicle || ""),
      hs_code: String(row.hs_code || ""),
      origin: String(row.origin || ""),
      market_segment: normalizeCatalogMarketSegment(row.market_segment),
      weight_kg: row.weight_kg == null ? null : Number(row.weight_kg),
      lifecycle_status: normalizeLifecycleStatus(`${String(row.lifecycle_status || "")} ${String(row.lifecycle_note || "")}`),
      lifecycle_note: String(row.lifecycle_note || ""),
      replacement_old_code: "",
      replacement_code: "",
      replacement_reason: "",
      replacement_warning: "",
    }));
  }

  let { rows, totalCount } = await fetchRestRowsWithCount<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", baseParams);
  const replacementRowsByKey = new Map<
    string,
    {
      old_code: string;
      new_code: string;
      reason: string | null;
    }
  >();
  if (search && normalizedSearch.length >= 3) {
    const referenceRows = await fetchRestRowsWithCount<Record<string, unknown>>(supabaseUrl, serviceRoleKey, "item_code_references", {
      select: "brand_id,old_code,new_code,reason,normalized_new_code",
      organization_id: `eq.${caller.organizationId}`,
      is_active: "eq.true",
      normalized_old_code: `eq.${normalizedSearch}`,
      ...(searchBrandId ? { brand_id: `eq.${searchBrandId}` } : {}),
      limit: "200",
    }).catch(() => ({ rows: [] as Record<string, unknown>[], totalCount: 0 }));
    if (referenceRows.rows.length) {
      const brandIds = [...new Set(referenceRows.rows.map((row) => String(row.brand_id || "")).filter(Boolean))];
      const newCodes = [...new Set(referenceRows.rows.map((row) => String(row.normalized_new_code || normalizePartCode(String(row.new_code || "")))).filter(Boolean))];
      for (const row of referenceRows.rows) {
        const brandId = String(row.brand_id || "");
        const normalizedNewCode = String(row.normalized_new_code || normalizePartCode(String(row.new_code || "")));
        if (!brandId || !normalizedNewCode) continue;
        replacementRowsByKey.set(`${brandId}::${normalizedNewCode}`, {
          old_code: String(row.old_code || ""),
          new_code: String(row.new_code || ""),
          reason: String(row.reason || "").trim() || null,
        });
      }
      if (brandIds.length && newCodes.length) {
        const replacementCatalogRows = await fetchRestRowsWithCount<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", {
          select,
          organization_id: `eq.${caller.organizationId}`,
          brand_id: `in.(${brandIds.join(",")})`,
          normalized_code: `in.(${newCodes.join(",")})`,
          order: "product_code.asc",
          limit: String(Math.max(120, newCodes.length * 4)),
        }).catch(() => ({ rows: [] as CatalogSourceRow[], totalCount: 0 }));
        if (replacementCatalogRows.rows.length) {
          rows = dedupeCatalogRows([
            ...rows,
            ...replacementCatalogRows.rows.filter((row) => {
              const brandId = String(row.brand_id || "");
              const normalizedCode = String(row.normalized_code || normalizePartCode(String(row.product_code || "")));
              return replacementRowsByKey.has(`${brandId}::${normalizedCode}`);
            }),
          ]);
          totalCount = Math.max(totalCount, rows.length);
        }
      }
    }
  }
  if (
    search &&
    shouldRunLooseOriginalNumberSearch(search) &&
    rows.length < (shouldConstrainCodeExpansion ? CODE_SEARCH_EXPANSION_THRESHOLD : pageSize)
  ) {
    const familyClauses = buildOriginalNumberFamilyClauses(search);
    if (familyClauses.length) {
    const familySweepRows = await fetchRestRowsWithCount<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", {
        select,
        organization_id: `eq.${caller.organizationId}`,
        ...(searchBrandId ? { brand_id: `eq.${searchBrandId}` } : {}),
        or: `(${familyClauses.join(",")})`,
        order: "product_code.asc",
        limit: String(Math.min(160, Math.max(pageSize * 3, 80))),
      }).catch(() => ({ rows: [] as CatalogSourceRow[], totalCount: 0 }));
      if (familySweepRows.rows.length) {
        const merged = dedupeCatalogRows([...rows, ...familySweepRows.rows]).filter((row) => matchesCatalogFamilyRow(row, search));
        totalCount = merged.length;
        rows = merged.slice(offset, offset + pageSize);
      }
    }
  }
  if (!rows.length && search && shouldRunLooseOriginalNumberSearch(search)) {
    ({ rows, totalCount } = await fetchRestRowsWithCount<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", {
      ...baseParams,
      or: buildCatalogSearchOr(search, normalizedSearch, "loose"),
    }));
  }

  if (!rows.length && search && shouldRunLooseOriginalNumberSearch(search)) {
    const normalizedOriginalSearch = normalizeOriginalNumberSearch(search);
    const fallbackBase: Record<string, string> = {
      select,
      organization_id: `eq.${caller.organizationId}`,
      order: "product_code.asc",
      limit: "120",
    };
    if (searchBrandId) fallbackBase.brand_id = `eq.${searchBrandId}`;
    const fallbackByNormalized = await fetchRestRowsWithCount<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", {
      ...fallbackBase,
      normalized_oem: `like.*${normalizedOriginalSearch}*`,
    }).catch(() => ({ rows: [] as CatalogSourceRow[], totalCount: 0 }));

    const filtered = dedupeCatalogRows(fallbackByNormalized.rows).filter(
      (row) => matchesCatalogFamilyRow(row, search) || normalizePartCode(String(row.product_code || "")).includes(normalizedSearch),
    );
    totalCount = filtered.length;
    rows = filtered.slice(offset, offset + pageSize);
  }

  if (search && shouldStrictlyFilterCodeSearch(search) && rows.length > 0 && rows.length < CODE_SEARCH_EXPANSION_THRESHOLD) {
    const exactSeedRows = dedupeCatalogRows(rows).filter(
      (row) => matchesCatalogExactFamilyRow(row, search) || hasCatalogReplacementMatch(row, replacementRowsByKey),
    );
    const seedClauses = buildCatalogSeedExpansionClauses(collectCatalogComparableTokensFromRows(exactSeedRows));
    if (seedClauses.length) {
      const seedExpansionRows = await fetchRestRowsWithCount<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", {
        select,
        organization_id: `eq.${caller.organizationId}`,
        ...(searchBrandId ? { brand_id: `eq.${searchBrandId}` } : {}),
        or: `(${seedClauses.join(",")})`,
        order: "product_code.asc",
        limit: "120",
      }).catch(() => ({ rows: [] as CatalogSourceRow[], totalCount: 0 }));
      if (seedExpansionRows.rows.length) {
        rows = dedupeCatalogRows([...rows, ...seedExpansionRows.rows]);
      }
    }
  }

  const filteredByRelevance = filterCatalogRowsBySearchRelevance(rows, search, replacementRowsByKey);
  // The REST recovery path must also find individual OE identifiers. Query
  // exact normalized identifiers first, then fetch products within the same
  // tenant; never combine multiple source identifiers into a searchable code.
  if (search && normalizedSearch.length >= 3) {
    const identifiers = await fetchRestRows<{ catalog_product_id: string; value: string }>(
      supabaseUrl, serviceRoleKey, "catalog_product_identifiers", {
        select: "catalog_product_id,value",
        organization_id: `eq.${caller.organizationId}`,
        identifier_type: "eq.oem",
        normalized_value: `eq.${normalizedSearch}`,
        limit: "1000",
      },
    );
    const oemByProduct = new Map<string, string>();
    for (const identifier of identifiers) {
      if (/^[0-9a-f-]{36}$/i.test(identifier.catalog_product_id)) {
        oemByProduct.set(identifier.catalog_product_id, identifier.value);
      }
    }
    const ids = [...oemByProduct.keys()];
    const exactOemRows: CatalogSourceRow[] = [];
    for (let start = 0; start < ids.length; start += 200) {
      const batch = ids.slice(start, start + 200);
      const matchedProducts = await fetchRestRows<CatalogSourceRow>(supabaseUrl, serviceRoleKey, "catalog_products", {
        select,
        organization_id: `eq.${caller.organizationId}`,
        id: `in.(${batch.join(",")})`,
        ...(selectedBrandId ? { brand_id: `eq.${selectedBrandId}` } : {}),
        ...(marketSegment ? { market_segment: `eq.${marketSegment}` } : {}),
        limit: String(batch.length),
      });
      exactOemRows.push(...matchedProducts.map((row) => ({
        ...row,
        oem_no: sanitizeCatalogOemNumbers([row.oem_no, oemByProduct.get(String(row.id || ""))].filter(Boolean).join(", ")),
      })));
    }
    const exactSkuRows = filteredByRelevance.filter((row) => String(row.normalized_code || normalizePartCode(String(row.product_code || ""))) === normalizedSearch);
    const exactSkuIds = new Set(exactSkuRows.map((row) => row.id));
    filteredByRelevance.unshift(...exactSkuRows, ...sortCatalogRowsByProductCode(exactOemRows.filter((row) => !exactSkuIds.has(row.id))));
    // Prefer the hydrated exact rows and keep each catalog product only once.
    const seen = new Set<string>();
    for (let index = 0; index < filteredByRelevance.length;) {
      const id = String(filteredByRelevance[index].id || "");
      if (id && seen.has(id)) filteredByRelevance.splice(index, 1);
      else { if (id) seen.add(id); index++; }
    }
  }
  totalCount = filteredByRelevance.length;
  rows = filteredByRelevance.slice(offset, offset + pageSize);

  return rows.map((row) => ({
    total_count: totalCount,
    product_id: String(row.id || ""),
    product_code: String(row.product_code || ""),
    brand: brandMaps.byId.get(String(row.brand_id || "")) || "",
    image_url: String(row.image_url || ""),
    description: String(row.description || ""),
    oem_no: sanitizeCatalogOemNumbers(row.oem_no),
    vehicle: String(row.vehicle || ""),
    hs_code: String(row.hs_code || ""),
    origin: String(row.origin || ""),
    market_segment: normalizeCatalogMarketSegment(row.market_segment),
    weight_kg: row.weight_kg == null ? null : Number(row.weight_kg),
    lifecycle_status: normalizeLifecycleStatus(`${String(row.lifecycle_status || "")} ${String(row.lifecycle_note || "")}`),
    lifecycle_note: String(row.lifecycle_note || ""),
    replacement_old_code:
      replacementRowsByKey.get(`${String(row.brand_id || "")}::${String(row.normalized_code || normalizePartCode(String(row.product_code || "")))}`)?.old_code || "",
    replacement_code:
      replacementRowsByKey.get(`${String(row.brand_id || "")}::${String(row.normalized_code || normalizePartCode(String(row.product_code || "")))}`)?.new_code || "",
    replacement_reason:
      replacementRowsByKey.get(`${String(row.brand_id || "")}::${String(row.normalized_code || normalizePartCode(String(row.product_code || "")))}`)?.reason || "",
    replacement_warning: (() => {
      const reference = replacementRowsByKey.get(
        `${String(row.brand_id || "")}::${String(row.normalized_code || normalizePartCode(String(row.product_code || "")))}`
      );
      return reference ? buildReplacementWarning(reference.old_code, reference.new_code || String(row.product_code || ""), reference.reason) : "";
    })(),
  }));
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const supabaseUrl = Netlify.env.get("SUPABASE_URL");
  const supabaseAnonKey = Netlify.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Netlify.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
    return json({ error: "System configuration is incomplete." }, 500);
  }

  const startedAt = performance.now();
  let phase = "auth";
  let operation = "unknown";
  let boundedPurchaseSave = false;
  let rpcDispatched = false;
  try {
    const body = await req.json().catch(() => ({}));
    const name = String(body?.name || "").trim();
    operation = ALLOWED_RPCS.has(name) ? name : "denied";
    boundedPurchaseSave = name === "save_purchase_order_atomic";
    const caller = await resolveCaller(req, supabaseUrl, supabaseAnonKey, serviceRoleKey);
    phase = "authorization";
    const args = body?.args && typeof body.args === "object" ? body.args : {};
    const authorizationHeader = String(req.headers.get("authorization") || "");

    if (!ALLOWED_RPCS.has(name)) {
      return json({ error: "RPC is not allowed through app gateway" }, 403);
    }

    if (name === "begin_catalog_import_storage" || name === "complete_catalog_import_storage_upload" || name === "fail_catalog_import_storage_upload") {
      const storageGateEnabled = catalogStorageImportTargetEnabled({
        supabaseUrl,
        storageImportEnabled: Netlify.env.get("CATALOG_STORAGE_IMPORT_ENABLED"),
        stagingTarget: Netlify.env.get("NM_FULL_STAGING_TARGET"),
        productionTarget: Netlify.env.get("NM_PRODUCTION_TARGET"),
        productionPortalOrigin: Netlify.env.get("NM_PRODUCTION_PORTAL_ORIGIN"),
        productionImportEnabled: Netlify.env.get("CATALOG_STORAGE_IMPORT_PRODUCTION_ENABLED"),
        requestUrl: req.url,
      });
      if (!storageGateEnabled) {
        return json({ error: "Catalog Storage import is not enabled for this environment." }, 409);
      }
    }

    if (name === "confirm_sales_order_with_purchases_atomic" && Netlify.env.get("NM_COMMERCIAL_DOCUMENT_UPGRADE_ENABLED") !== "true") {
      return json({ error: "Atomic order confirmation is not enabled for this environment.", code: "COMMERCIAL_UPGRADE_NOT_ENABLED" }, 409);
    }

    if (["reporting_customer_balance_by_brand_product", "reporting_supplier_balance_by_brand_product", "reporting_sales_margin_report"].includes(name)) {
      if (args.p_organization_id && String(args.p_organization_id) !== caller.organizationId) {
        return json({ error: "Report organization is not authorized." }, 403);
      }
      // Forward the real caller JWT, NEVER service-role authority. DB rechecks
      // live profile, session, department/permissions and assigned customers.
      args.p_organization_id = caller.organizationId;
    }

    if (["reporting_sales_orders_brand_summary", "reporting_sales_orders_brand_details", "reporting_sales_orders_brand_customers"].includes(name)) {
      if (args.input_org && String(args.input_org) !== caller.organizationId) {
        return json({ error: "Report organization is not authorized." }, 403);
      }
      args.input_org = caller.organizationId;
    }

    if (SUPERADMIN_RPCS.has(name) && !isSuperadminRole(caller.role)) {
      return json({ error: "Superadmin access required", code: "SUPERADMIN_ACCESS_REQUIRED" }, 403);
    }

    // Separate export capability: keep existing operations price lookups
    // available while restricting this analysis route to live superadmins.
    if (name === "sales_order_purchase_analysis_options") {
      const requests = args.input_requests;
      if (!Array.isArray(requests) || requests.length < 1 || requests.length > 25 || requests.some(r =>
        !r || typeof r.code !== "string" || typeof r.brand !== "string" || !r.code.trim() || !r.brand.trim() || r.code.length > 100 || r.brand.length > 100)) {
        return json({ error: "Invalid purchase analysis batch." }, 400);
      }
      const data = await sendJson<unknown>(`${supabaseUrl}/rest/v1/rpc/cloud_current_supplier_price_options_batch`, {
        method: "POST",
        headers: { apikey: supabaseAnonKey, Authorization: authorizationHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ input_requests: requests.map(r => ({code:r.code,brand:r.brand,...(typeof r.quantity === "number" ? {quantity:r.quantity} : {})})) }),
      });
      return json({ ok:true,data });
    }

    if (OPERATIONS_RPCS.has(name) && !canAccessOperationsModules(caller.role, caller.department, caller.permissions)) {
      return json({ error: "This area is not enabled for your user. Ask superadmin to open the required permission." }, 403);
    }

    if (CUSTOMER_STAFF_RPCS.has(name) && !canAccessCustomerOps(caller.role, caller.department, caller.permissions)) {
      return json({ error: "Staff access required" }, 403);
    }

    if (name === "resolve_purchase_order_vendors") {
      const names = args.input_suppliers;
      if (!Array.isArray(names) || names.length < 1 || names.length > 100 || names.some((value) =>
        typeof value !== "string" || !value.trim() || value.trim().length > 180) ||
        new Set(names.map((value) => value.trim().toLowerCase())).size !== names.length) {
        return json({ error: "Invalid purchase order supplier batch." }, 400);
      }
    }

    if (name === "queue_supplier_price_rollups_refresh") {
      const task = (async () => {
        await sendJson<unknown>(`${supabaseUrl}/rest/v1/rpc/refresh_supplier_price_rollups_logged`, {
          method: "POST",
          headers: {
            apikey: supabaseAnonKey,
            Authorization: authorizationHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            p_organization_id: caller.organizationId,
          }),
        });
      })().catch((error) => {
        console.error("supplier price rollups refresh failed", error);
      });

      context.waitUntil(task);
      return json({ ok: true, data: { queued: true, status: "queued", organization_id: caller.organizationId } });
    }

    if (name === "queue_supplier_price_import_finalize") {
      const runId = String(args.input_run_id || "").trim();
      if (!runId) return json({ error: "input_run_id is required" }, 400);

      // Persist the queue marker before starting background work.  If the
      // function is reclaimed, the scheduled worker can resume this run.
      await sendJson<unknown>(`${supabaseUrl}/rest/v1/rpc/mark_supplier_price_import_processing_queued`, {
        method: "POST",
        headers: {
          apikey: supabaseAnonKey,
          Authorization: authorizationHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ input_run_id: runId }),
        timeoutMs: 8_000,
      });

      // Finalization is owned exclusively by import-processing-worker. Starting
      // a second long-running finalize task here races the scheduled worker on
      // the same run and turns a recoverable lock wait into a 55s timeout.
      // The persisted queue marker is the hand-off; the worker resumes it
      // idempotently on its next tick.
      return json({
        ok: true,
        data: {
          queued: true,
          status: "queued",
          run_id: runId,
          organization_id: caller.organizationId,
        },
      });
    }

    if (name === "queue_catalog_import_processing") {
      const runId = String(args.input_run_id || "").trim();
      if (!runId) return json({ error: "input_run_id is required" }, 400);

      // Queue first. This is intentionally a fast, idempotent write; all
      // expensive validation/publication work runs outside the browser request.
      await sendJson<unknown>(`${supabaseUrl}/rest/v1/rpc/mark_catalog_import_processing_queued`, {
        method: "POST",
        headers: {
          apikey: supabaseAnonKey,
          Authorization: authorizationHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ input_run_id: runId }),
        timeoutMs: 8_000,
      });

      // The scheduled import-processing-worker is the sole owner of catalog
      // validation and finalization. Do not start a second in-process task
      // here: a slow Netlify invocation can overlap the worker and race on the
      // same run lock, turning a recoverable queue hand-off into a timeout.
      return json({ ok: true, data: { queued: true, status: "queued", run_id: runId, organization_id: caller.organizationId } });
    }

    if (name === "queue_supplier_price_catalog_sync") {
      const runId = String(args.input_run_id || "").trim();
      const task = (async () => {
        const result = await syncSupplierCatalogInBatches(
          supabaseUrl,
          {
            apikey: supabaseAnonKey,
            Authorization: authorizationHeader,
            "Content-Type": "application/json",
          },
          runId,
          caller.organizationId,
          caller.id,
        );
        if (String(result?.catalog_sync_status || result?.status || "") !== "succeeded") {
          console.error("supplier price catalog sync deferred", runId, result);
        }
      })().catch((error) => {
        console.error("supplier price catalog sync failed", error);
      });

      context.waitUntil(task);
      return json({
        ok: true,
        data: {
          queued: true,
          status: "queued",
          catalog_sync_status: "pending",
          run_id: runId || null,
          organization_id: caller.organizationId,
        },
      });
    }

    if (name === "fail_catalog_import_storage_upload") {
      const data = await sendJson<unknown>(`${supabaseUrl}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: {
          apikey: supabaseAnonKey,
          Authorization: authorizationHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(args),
      });
      const runId = String(args.input_run_id || "").trim();
      let cleanupRequired = false;
      if (runId) {
        const sources = await getJson<Array<{
          id: string;
          storage_bucket: string;
          storage_object_path: string;
          storage_object_id: string | null;
        }>>(buildRestUrl(supabaseUrl, "catalog_import_sources", {
          select: "id,storage_bucket,storage_object_path,storage_object_id",
          run_id: `eq.${runId}`,
          organization_id: `eq.${caller.organizationId}`,
          limit: "1",
        }), { headers: serviceRoleHeaders(serviceRoleKey), timeoutMs: 12_000 });
        const source = sources[0];
        if (source?.storage_object_id) {
          try {
            await cleanupCatalogStorageSource(supabaseUrl, serviceRoleKey, source);
          } catch (error) {
            cleanupRequired = true;
            console.error("catalog storage upload cleanup deferred", runId, error);
          }
        }
      }
      return json({ ok: true, data: { ...(data && typeof data === "object" ? data : {}), cleanup_required: cleanupRequired } });
    }

    if (name === "get_catalog_product_details") {
      const productId = String(args.product_id || "").trim();
      if (!productId) return json({ error: "product_id is required" }, 400);

      const products = await fetchRestRows<{
        id: string;
        organization_id: string;
        product_code: string | null;
        brand_id: string | null;
      }>(supabaseUrl, serviceRoleKey, "catalog_products", {
        select: "id,organization_id,product_code,brand_id",
        id: `eq.${productId}`,
        organization_id: `eq.${caller.organizationId}`,
        limit: "1",
      });
      const product = products[0];
      if (!product) return json({ error: "Catalog product not found" }, 404);

      const [sourceRecords, identifiers, attributes, relations, fitments] = await Promise.all([
        fetchRestRows<Record<string, unknown>>(supabaseUrl, serviceRoleKey, "catalog_product_source_records", {
          select: "id,source_key,source_url,source_product_id,source_version,source_product_type,source_as_of,retrieved_at,payload_fingerprint",
          organization_id: `eq.${caller.organizationId}`,
          catalog_product_id: `eq.${productId}`,
          order: "retrieved_at.desc",
          limit: "1000",
        }),
        fetchRestRows<Record<string, unknown>>(supabaseUrl, serviceRoleKey, "catalog_product_identifiers", {
          select: "id,identifier_type,authority,value,source_record_id,created_at",
          organization_id: `eq.${caller.organizationId}`,
          catalog_product_id: `eq.${productId}`,
          order: "identifier_type.asc,created_at.asc",
          limit: "1000",
        }),
        fetchRestRows<Record<string, unknown>>(supabaseUrl, serviceRoleKey, "catalog_product_attributes", {
          select: "id,attribute_key,label,value_text,value_numeric,unit,ordinal,source_record_id",
          organization_id: `eq.${caller.organizationId}`,
          catalog_product_id: `eq.${productId}`,
          order: "attribute_key.asc,ordinal.asc",
          limit: "1000",
        }),
        fetchRestRows<Record<string, unknown>>(supabaseUrl, serviceRoleKey, "catalog_product_relations", {
          select: "id,relation_type,related_brand,related_product_code,related_oem_no,related_description,source_record_id,relation_fingerprint,created_at",
          organization_id: `eq.${caller.organizationId}`,
          catalog_product_id: `eq.${productId}`,
          order: "created_at.asc",
          limit: "1000",
        }),
        fetchRestRowsPaged<Record<string, unknown>>(supabaseUrl, serviceRoleKey, "catalog_product_fitments", {
          select: "id,fitment_type,manufacturer,model_series,vehicle,model_year_from,model_year_to,engine_code,fuel_type,power_kw_min,power_kw_max,power_ps_min,power_ps_max,charging_type,cylinder_count,valve_count,bore_mm,stroke_mm,displacement_cc,compression_ratio,source_record_id,fitment_fingerprint",
          organization_id: `eq.${caller.organizationId}`,
          catalog_product_id: `eq.${productId}`,
          order: "fitment_type.asc,manufacturer.asc,model_series.asc,vehicle.asc,engine_code.asc",
        }),
      ]);

      return json({
        ok: true,
        data: {
          product_id: productId,
          product_code: product.product_code,
          source_records: sourceRecords,
          identifiers,
          attributes,
          relations,
          fitments,
          counts: {
            source_records: sourceRecords.length,
            identifiers: identifiers.length,
            attributes: attributes.length,
            relations: relations.length,
            vehicle_fitments: fitments.filter((row) => row.fitment_type === "vehicle").length,
            engine_fitments: fitments.filter((row) => row.fitment_type === "engine").length,
          },
        },
      });
    }

    if (name === "get_latest_supplier_price_rollup_refresh_run") {
      const startedAfter = String(args.started_after || "").trim();
      let latestRuns: Array<Record<string, unknown>>;
      try {
        latestRuns = await getJson<Array<Record<string, unknown>>>(
          buildRestUrl(supabaseUrl, "supplier_price_rollup_refresh_runs", {
            select: "id,organization_id,started_at,finished_at,duration_ms,status,error_message,supplier_price_rollups_count",
            organization_id: `eq.${caller.organizationId}`,
            ...(startedAfter ? { started_at: `gte.${startedAfter}` } : {}),
            order: "started_at.desc",
            limit: "1",
          }),
          {
            headers: serviceRoleHeaders(serviceRoleKey),
          },
        );
      } catch (error) {
        // This optional telemetry table is unavailable under some preserved
        // staging ACLs. Keep the denial explicit; never retry with more rights
        // or classify authentication/other RPC failures as optional telemetry.
        if (error instanceof HttpRequestError && error.status === 403 && error.code === "42501") {
          return json({ error: error.message, code: "ROLLUP_STATUS_ACCESS_DENIED" }, 403);
        }
        throw error;
      }

      return json({ ok: true, data: latestRuns[0] || null });
    }

    if (name === "cloud_catalog_page" || name === "search_catalog_products") {
      try {
        const data = await fetchCatalogPageViaRpc(supabaseUrl, supabaseAnonKey, authorizationHeader, "search_catalog_products", args);
        return json({ ok: true, data });
      } catch (error) {
        if (name === "search_catalog_products") {
          const data = await fetchCloudCatalogPageViaRest(supabaseUrl, serviceRoleKey, caller, args);
          return json({ ok: true, data });
        }
        const data = await fetchCloudCatalogPageViaRest(supabaseUrl, serviceRoleKey, caller, args);
        return json({ ok: true, data });
      }
    }

    // Complete server handling before the browser's 25s deadline. Never
    // automatically retry a mutation: loss of response is not rollback proof.
    const remainingMs = 22_000 - (performance.now() - startedAt);
    if (boundedPurchaseSave && remainingMs <= 0) throw new HttpTimeoutError();
    phase = "rpc";
    rpcDispatched = true;
    const data = await sendJson<unknown>(`${supabaseUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: {
        apikey: supabaseAnonKey,
        Authorization: String(req.headers.get("authorization") || ""),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      ...(boundedPurchaseSave ? { timeoutMs: Math.max(1, remainingMs) } : {}),
    });

    return json({ ok: true, data });
  } catch (error) {
    if (boundedPurchaseSave && error instanceof HttpTimeoutError) {
      return json({ ok: false, code: rpcDispatched ? "RPC_OUTCOME_UNKNOWN" : "RPC_NOT_DISPATCHED",
        error: rpcDispatched
          ? "Save result could not be confirmed. Check the order status before saving again."
          : "Save was not sent. The session check is unavailable; please try again shortly." }, 504);
    }
    return json({ error: sanitizeUserFacingError(error, "The request could not be completed right now.") }, getAppAuthStatus(error) || 400);
  } finally {
    if (boundedPurchaseSave) console.info(JSON.stringify({ event: "purchase-save-gateway", operation,
      phase, rpcDispatched, durationMs: Math.round(performance.now() - startedAt) }));
  }
};

export const config: Config = {
  path: "/api/app-rpc",
  method: "POST",
};
