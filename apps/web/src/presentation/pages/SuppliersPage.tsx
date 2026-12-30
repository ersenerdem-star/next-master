import {InterfaceText,useInterfaceText} from "../../i18n/InterfaceText";
import {inspectSupplierCsv,supplierCsvIssueCsv,type SupplierCsvReport,type SupplierQuantityCsvReport} from "../../shared/supplierCsvPreflight";
import {downloadCsv} from "../../shared/csv";
import { SupplierReleaseReviewPanel } from "../../modules/admin/SupplierReleaseReviewPanel";
import { useEffect, useMemo, useRef, useState } from "react";
import { canonicalizeBrandName, normalizeBrandName, normalizePartCode } from "../../domain/shared/normalize";
import { callAppRpc } from "../../infrastructure/api/appRpcApi";
import { createCloudBrand, fetchCloudBrands } from "../../infrastructure/api/brandsApi";
import { fetchCloudCatalog } from "../../infrastructure/api/catalogApi";
import { assertLegacySupplierPriceWriteAllowed, bulkImportSupplierPrices } from "../../infrastructure/api/importApi";
import {
  fetchCloudSupplierPrices,
  fetchCloudSupplierPricesAcrossSuppliers,
  fetchCloudSuppliers,
} from "../../infrastructure/api/suppliersApi";
import { downloadExportJob, startSupplierPriceListExport, waitForExportJob } from "../../infrastructure/api/exportJobsApi";
import type { BrandOption } from "../../types/brand";
import type { CatalogRow } from "../../types/catalog";
import type { SupplierPriceRow, SupplierSummary } from "../../types/suppliers";
import { Button } from "../components/common/Button";
import { DraggableSurface } from "../components/common/DraggableSurface";
import { useActionFeedback } from "../components/common/ActionFeedback";
import { DataTable } from "../components/common/DataTable";
import { Input } from "../components/common/Input";
import { Select } from "../components/common/Select";
import { BrandPill } from "../components/common/BrandPill";
import {
  normalizeImportDate,
  normalizeInteger,
  normalizeNumber,
  normalizeStockQuantity,
  normalizeText,
  parseCsv,
} from "../../shared/csv";
import { formatBrandAwareProductCode } from "../../shared/productCodeDisplay";
import { downloadSupplierTemplate, VERIFIED_SUPPLIER_IMPORT_COLUMNS } from "../../shared/importTemplates";
import { useI18n } from "../../i18n/I18nProvider";
import {uploadVerifiedSupplierFile,fetchVerifiedUploadStatus,fetchVerifiedSupplierUploadOptions,isVerifiedSupplierUploadEnabled,isVerifiedSupplierDeltaUploadEnabled,verifiedSupplierUploadRequested,
  type HistoricalUploadNotice, type HistoricalUploadConfirmation} from "../../infrastructure/api/supplierVerifiedUploadApi";
import {supplierUploadStatusView,type UploadProgress} from "../../shared/supplierUploadProtocol";
import { fetchSupplierPriceUsage, setSupplierPriceUsage, type SupplierPriceUsage } from "../../infrastructure/api/supplierPriceUsageApi";
import { useSupplierUploadRefresh } from "../../shared/useSupplierUploadRefresh";

const freshnessValues = ["all", "fresh", "aging", "stale", "unknown"] as const;

const SUPPLIER_IMPORT_COLUMNS = [
  "Product_Code",
  "Brand",
  "Product_Name",
  "OEM_No",
  "Buy_Price_EUR",
  "Price_Date",
  "MOQ",
  "Order_Multiple",
  "Lead_Time_Days",
  "Notes",
] as const;

const SUPPLIER_IMPORT_HEADER_ALIASES: Record<(typeof SUPPLIER_IMPORT_COLUMNS)[number], string[]> = {
  Product_Code: ["Product_Code", "Product Code", "Part_No", "Part No", "PartNo", "Code"],
  Brand: ["Brand", "Brand_Name", "Brand Name"],
  Product_Name: ["Product_Name", "Product Name", "Description", "Name"],
  OEM_No: ["OEM_No", "OEM No", "OEM", "Original_Number", "Original Number"],
  Buy_Price_EUR: ["Buy_Price_EUR", "Buy Price EUR", "Buy_Price", "Buy Price", "Price_EUR", "Price"],
  Price_Date: ["Price_Date", "Price Date", "Valid_From", "Date"],
  MOQ: ["MOQ", "Min_Qty", "Minimum Order Quantity"],
  Order_Multiple: ["Order_Multiple", "Order Multiple", "Pack_Multiple", "Pack Multiple", "Case_Qty", "Case Quantity"],
  Lead_Time_Days: ["Lead_Time_Days", "Lead Time Days", "Lead_Time", "Lead Time"],
  Notes: ["Notes", "Note", "Comment", "Comments"],
};

const SUPPLIER_IMPORT_REQUIRED_COLUMNS = ["Product_Code", "Buy_Price_EUR"] as const;

export function SuppliersPage() {
  const ui=useInterfaceText();
  const { t, locale } = useI18n();
  const p = (key: string, params?: Record<string, string | number>) => t(`purchases.${key}`, params);
  const actionFeedback = useActionFeedback();
  const [brands, setBrands] = useState<BrandOption[]>([]);
  const [importBrand, setImportBrand] = useState("");
  const [importBrandName, setImportBrandName] = useState("");
  const [showNewBrand,setShowNewBrand]=useState(false);
  const [newBrandName,setNewBrandName]=useState('');
  const [creatingBrand,setCreatingBrand]=useState(false);
  const [newBrandError,setNewBrandError]=useState('');
  const [newBrandStatus,setNewBrandStatus]=useState('');
  const [exportBrand, setExportBrand] = useState("");
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [showManualPriceDialog, setShowManualPriceDialog] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [quantityPreview, setQuantityPreview] = useState<{file:File; result:SupplierQuantityCsvReport} | null>(null);
  const [previewingQuantity, setPreviewingQuantity] = useState(false);
  const [importMode, setImportMode] = useState("replace");
  const [importSupplierId, setImportSupplierId] = useState("");
  const [importSupplierName, setImportSupplierName] = useState("");
  const [suppliers, setSuppliers] = useState<SupplierSummary[]>([]);
  const supplierLoadVersion = useRef(0);
  const [supplierUsage, setSupplierUsage] = useState<SupplierPriceUsage[] | null>(null);
  const [usageError, setUsageError] = useState('');
  const [showDisabledSuppliers, setShowDisabledSuppliers] = useState(false);
  const [usageChange, setUsageChange] = useState<SupplierPriceUsage | null>(null);
  const [usageReason, setUsageReason] = useState('');
  const [savingUsage, setSavingUsage] = useState(false);
  const [selectedSupplierId, setSelectedSupplierId] = useState("");
  const [search, setSearch] = useState("");
  const [submittedSearch, setSubmittedSearch] = useState("");
  const [freshness, setFreshness] = useState("all");
  const [rows, setRows] = useState<SupplierPriceRow[]>([]);
  const [loadingSuppliers, setLoadingSuppliers] = useState(false);
  const [loadingRows, setLoadingRows] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [warning, setWarning] = useState("");
  const [importingSupplier, setImportingSupplier] = useState(false);
  const verifiedUploadEnabled = isVerifiedSupplierUploadEnabled();
  const uploadSupplierRefresh = useSupplierUploadRefresh(showImportDialog, async () => {
    // Invalidate an older initial page load so it cannot replace a newer list.
    supplierLoadVersion.current += 1;
    return verifiedUploadEnabled
      ? (await fetchVerifiedSupplierUploadOptions<{ suppliers: SupplierSummary[] }>()).suppliers
      : await fetchCloudSuppliers();
  }, setSuppliers);
  const uploadController = useRef<AbortController | null>(null);
  const [verifiedProgress, setVerifiedProgress] = useState<UploadProgress | null>(null);
  const [uploadSourceDate, setUploadSourceDate] = useState("");
  const [historicalUpload, setHistoricalUpload] = useState<{
    notice:HistoricalUploadNotice; confirmation:HistoricalUploadConfirmation;
    file:File; supplierId:string; brand:string; sourceDate:string;
  } | null>(null);
  const historicalUploadForSelection = historicalUpload && historicalUpload.file === importFile
    && historicalUpload.supplierId === importSupplierId && historicalUpload.brand === importBrand
    && historicalUpload.sourceDate === uploadSourceDate ? historicalUpload : null;
  const [csvReport,setCsvReport]=useState<SupplierCsvReport|null>(null);
  const verifiedUploadComplete = verifiedUploadEnabled && (verifiedProgress?.phase === "verified" || verifiedProgress?.phase === "cancelled");
  useEffect(() => () => uploadController.current?.abort(), []);
  const [savingManualPrice, setSavingManualPrice] = useState(false);
  const [resolvingCatalogMatch, setResolvingCatalogMatch] = useState(false);
  const [searchingSuppliers, setSearchingSuppliers] = useState(false);
  const [exportingSuppliers, setExportingSuppliers] = useState(false);
  const [catalogMatch, setCatalogMatch] = useState<CatalogRow | null>(null);
  const [manualPriceDraft, setManualPriceDraft] = useState({
    supplier_id: "",
    brand: "",
    product_code: "",
    description: "",
    oem_no: "",
    buy_price: "",
    price_date: "",
    moq: "",
    order_multiple: "",
    lead_time_days: "",
    notes: "",
  });

  async function refreshSupplierUsage() {
    try {
      const result = await fetchSupplierPriceUsage();
      setSupplierUsage(result);
      setUsageError('');
    } catch {
      setSupplierUsage(null);
      setUsageError(p('suppliers.usage.unavailable'));
    }
  }

  useEffect(() => { void refreshSupplierUsage(); }, []);

  useEffect(() => {
    if (!showDisabledSuppliers && supplierUsage?.some(row => row.id === selectedSupplierId && !row.price_usage_enabled)) {
      setSelectedSupplierId('');
      setRows([]);
    }
  }, [supplierUsage, showDisabledSuppliers, selectedSupplierId]);

  async function handlePriceUsageChange() {
    if (!usageChange || savingUsage || usageReason.trim().length < 3) return;
    const target = usageChange;
    setSavingUsage(true);
    setUsageError('');
    actionFeedback.begin(p('suppliers.usage.saving'));
    try {
      const receipt = await setSupplierPriceUsage({ supplierId: target.id, enabled: !target.price_usage_enabled,
        expectedEnabled: target.price_usage_enabled, reason: usageReason.trim() });
      setSupplierUsage(current => current?.map(row => row.id === receipt.supplier_id
        ? { ...row, price_usage_enabled: receipt.price_usage_enabled } : row) || null);
      setShowDisabledSuppliers(true);
      setUsageChange(null);
      setUsageReason('');
      const message = p(receipt.price_usage_enabled ? 'suppliers.usage.enabledFeedback' : 'suppliers.usage.disabledFeedback', { supplier: target.name });
      setStatus(message);
      actionFeedback.succeed(message);
    } catch (caught) {
      const stale = caught instanceof Error && caught.message === 'SUPPLIER_PRICE_USAGE_STALE';
      const message = p(stale ? 'suppliers.usage.stale' : 'suppliers.usage.failed');
      setUsageChange(null);
      setUsageError(message);
      actionFeedback.fail(message);
      // A timeout can happen after commit. Re-read the state rather than assume
      // the old value or automatically send a second mutation.
      try { setSupplierUsage(await fetchSupplierPriceUsage()); } catch { setSupplierUsage(null); }
    } finally { setSavingUsage(false); }
  }

  useEffect(() => {
    let cancelled = false;

    async function run() {
      try {
        const result = verifiedUploadEnabled
          ? (await fetchVerifiedSupplierUploadOptions<{brands: BrandOption[]}>()).brands
          : await fetchCloudBrands();
        if (!cancelled) setBrands(result);
      } catch {
        if (!cancelled) setBrands([]);
      }
    }

    run();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const requestVersion = ++supplierLoadVersion.current;

    async function run() {
      setLoadingSuppliers(true);
      setError("");
      try {
        const result = verifiedUploadEnabled
          ? (await fetchVerifiedSupplierUploadOptions<{suppliers: SupplierSummary[]}>()).suppliers
          : await fetchCloudSuppliers();
        if (cancelled || requestVersion !== supplierLoadVersion.current) return;
        setSuppliers(result);
        const defaultSupplierId = result[0]?.supplier_id || "";
        setImportSupplierId((current) => current || defaultSupplierId);
        setImportSupplierName((current) => current || result[0]?.name || "");
      } catch (caught) {
        if (!cancelled && requestVersion === supplierLoadVersion.current) {
          setError(caught instanceof Error ? caught.message : p("suppliers.errors.requestFailed"));
        }
      } finally {
        if (!cancelled) setLoadingSuppliers(false);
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
      if (!selectedSupplierId && !submittedSearch.trim()) {
        setRows([]);
        return;
      }

      setLoadingRows(true);
      setError("");
      try {
        const eligibleSuppliers = suppliers.filter(supplier => showDisabledSuppliers || supplierUsage?.find(row => row.id === supplier.supplier_id)?.price_usage_enabled !== false);
        const result = selectedSupplierId
          ? await fetchCloudSupplierPrices({
              supplierId: selectedSupplierId,
              search: submittedSearch,
              freshness,
              page: 1,
              pageSize: 50,
            })
          : eligibleSuppliers.length ? await fetchCloudSupplierPricesAcrossSuppliers({
              suppliers: eligibleSuppliers,
              search: submittedSearch,
              freshness,
              pageSizePerSupplier: 10,
            }) : [];
        if (!cancelled) setRows(result);
      } catch (caught) {
        if (!cancelled) {
          setRows([]);
          setError(caught instanceof Error ? caught.message : p("suppliers.errors.linesRequestFailed"));
        }
      } finally {
        if (!cancelled) setLoadingRows(false);
      }
    }

    run();
    return () => {
      cancelled = true;
    };
  }, [selectedSupplierId, submittedSearch, freshness, suppliers, supplierUsage, showDisabledSuppliers]);

  useEffect(() => {
    if (!searchingSuppliers || loadingRows) return;
    const nextTotal = rows.length;
    if (error) {
      actionFeedback.fail(error);
    } else {
      actionFeedback.succeed(p("suppliers.feedback.rowsLoaded", { count: nextTotal.toLocaleString("en-US") }));
    }
    setSearchingSuppliers(false);
  }, [searchingSuppliers, loadingRows, error, rows, actionFeedback, selectedSupplierId]);

  const total = selectedSupplierId && rows.length ? rows[0].total_count : rows.length;

  const usageById = new Map((supplierUsage || []).map(row => [row.id, row]));
  const browsingSuppliers = suppliers.filter(supplier => showDisabledSuppliers || usageById.get(supplier.supplier_id)?.price_usage_enabled !== false);
  const selectedSupplierUsage = usageById.get(selectedSupplierId);
  const supplierOptions = [
    { value: "", label: p("suppliers.filters.allSuppliers") },
    ...browsingSuppliers.map((supplier) => ({
      value: supplier.supplier_id,
      label: supplier.name + (usageById.get(supplier.supplier_id)?.price_usage_enabled === false ? ` — ${p('suppliers.usage.disabled')}` : ''),
    })),
  ];
  const brandOptions = [
    ...brands.map((item) => ({ value: item.name, label: item.name })),
    ...(verifiedUploadEnabled ? [] : [{ value: "__new__", label: p("suppliers.filters.newBrand") }]),
  ];
  const exportBrandOptions = [
    { value: "", label: p("suppliers.filters.selectBrand") },
    ...brands.map((item) => ({ value: item.name, label: item.name })),
  ];
  const freshnessOptions = freshnessValues.map((value) => ({ value, label: p(`suppliers.freshness.${value}`) }));
  const importModeOptions = [
    { value: "replace", label: p("suppliers.importModes.replace") },
    ...(verifiedSupplierUploadRequested && !isVerifiedSupplierDeltaUploadEnabled() ? [] : [{ value: "merge", label: p("suppliers.importModes.merge") }]),
  ];
  const selectableSupplierOptions = suppliers.map((supplier) => ({
    value: supplier.supplier_id,
    label: supplier.name,
  }));
  const importSupplierAvailable = importSupplierId === "__new__" ? !verifiedUploadEnabled : suppliers.some((supplier) => supplier.supplier_id === importSupplierId);
  const importSupplierOptions = [
    ...(importSupplierId ? [] : [{ value: "", label: locale === "tr" ? "Tedarikçi seçin" : "Select a supplier" }]),
    ...(!importSupplierAvailable && importSupplierId && importSupplierId !== "__new__" ? [{ value: importSupplierId, label: `${importSupplierName || importSupplierId} — ${locale === "tr" ? "kullanılamıyor" : "unavailable"}` }] : []),
    ...selectableSupplierOptions,
    ...(verifiedUploadEnabled ? [] : [{ value: "__new__", label: p("suppliers.filters.newSupplier") }]),
  ];

  const columns = useMemo(
    () => [
      {
        key: "supplier",
        header: p("columns.supplier"),
        render: (row: SupplierPriceRow) =>
          row.supplier_name || suppliers.find((item) => item.supplier_id === selectedSupplierId)?.name || "-",
      },
      { key: "code", header: p("columns.code"), render: (row: SupplierPriceRow) => formatBrandAwareProductCode(row.product_code, row.brand || row.supplier_name || "") },
      { key: "brand", header: p("columns.brand"), render: (row: SupplierPriceRow) => <BrandPill brand={row.brand} compact /> },
      {
        key: "name",
        header: p("columns.name"),
        render: (row: SupplierPriceRow) => (row.is_placeholder ? p("suppliers.empty.noPriceForSupplier") : row.description || "-"),
      },
      { key: "oem", header: "OEM", render: (row: SupplierPriceRow) => row.oem_no || "-" },
      { key: "price", header: p("columns.buy"), render: (row: SupplierPriceRow) => row.buy_price ?? "-" },
      { key: "currency", header: p("columns.currency"), render: (row: SupplierPriceRow) => row.currency || "-" },
      { key: "moq", header: p("fields.moq"), render: (row: SupplierPriceRow) => row.moq ?? "-" },
      { key: "orderMultiple", header: p("fields.orderMultiple"), render: (row: SupplierPriceRow) => row.order_multiple ?? "-" },
      { key: "supplierStock", header: p("fields.supplierStockQty"), render: (row: SupplierPriceRow) => row.stock_qty ?? "-" },
      { key: "validTo", header: p("fields.priceValidTo"), render: (row: SupplierPriceRow) => row.valid_to || "-" },
      { key: "date", header: p("columns.priceDate"), render: (row: SupplierPriceRow) => row.price_date || "-" },
      { key: "freshness", header: p("columns.freshness"), render: (row: SupplierPriceRow) => (row.freshness ? p(`suppliers.freshness.${row.freshness}`) : "-") },
    ],
    [selectedSupplierId, suppliers, t],
  );

  useEffect(() => {
    if (!showManualPriceDialog) return;

    const brand = manualPriceDraft.brand.trim();
    const productCode = manualPriceDraft.product_code.trim();
    const normalizedCode = normalizePartCode(productCode);

    if (!brand || normalizedCode.length < 3) {
      setCatalogMatch(null);
      setResolvingCatalogMatch(false);
      return;
    }

    let cancelled = false;
    const timeoutId = window.setTimeout(async () => {
      try {
        setResolvingCatalogMatch(true);
        const rows = await fetchCloudCatalog({
          brandName: brand,
          search: productCode,
          page: 1,
          pageSize: 20,
        });
        if (cancelled) return;
        const match =
          rows.find((row) => normalizePartCode(row.product_code) === normalizedCode) || null;
        setCatalogMatch(match);
        if (match) {
          setManualPriceDraft((current) => ({
            ...current,
            description: match.description || current.description,
            oem_no: match.oem_no || current.oem_no,
          }));
        }
      } catch {
        if (!cancelled) {
          setCatalogMatch(null);
        }
      } finally {
        if (!cancelled) {
          setResolvingCatalogMatch(false);
        }
      }
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [showManualPriceDialog, manualPriceDraft.brand, manualPriceDraft.product_code]);

  async function reloadSupplierRows(nextSearch = submittedSearch, nextFreshness = freshness, supplierId = selectedSupplierId) {
    if (!supplierId && !nextSearch.trim()) {
      setRows([]);
      return;
    }

    setLoadingRows(true);
    setError("");
    setStatus("");
    try {
      const result = supplierId
        ? await fetchCloudSupplierPrices({
            supplierId,
            search: nextSearch,
            freshness: nextFreshness,
            page: 1,
            pageSize: 50,
          })
        : browsingSuppliers.length ? await fetchCloudSupplierPricesAcrossSuppliers({
            suppliers: browsingSuppliers,
            search: nextSearch,
            freshness: nextFreshness,
            pageSizePerSupplier: 10,
          }) : [];
      setRows(result);
    } catch (caught) {
      setRows([]);
      setError(caught instanceof Error ? caught.message : p("suppliers.errors.linesRequestFailed"));
    } finally {
      setLoadingRows(false);
    }
  }

  async function handleSupplierImport(file: File, reupload?:HistoricalUploadConfirmation) {
    const activeSupplierName =
      importSupplierId === "__new__"
        ? importSupplierName.trim()
        : suppliers.find((supplier) => supplier.supplier_id === importSupplierId)?.name || importSupplierName.trim();
    const activeImportBrand = importBrand === "__new__" ? importBrandName.trim() : importBrand;

    if (!activeSupplierName) {
      setError(p("suppliers.errors.supplierRequiredForImport"));
      return;
    }
    if (!activeImportBrand) {
      setError(p("suppliers.errors.brandRequiredForImport"));
      return;
    }

    if (verifiedSupplierUploadRequested && !verifiedUploadEnabled) {
      const message = "Verified supplier upload is not enabled for this environment.";
      setError(message); actionFeedback.fail(message); return;
    }

    if(verifiedUploadEnabled) {
      if(uploadController.current) return;
      if(importMode !== 'replace' && !(importMode==='merge'&&isVerifiedSupplierDeltaUploadEnabled())) {
        const message='Verified supplier upload requires a complete replacement price list. Merge is not supported.';
        setError(message);actionFeedback.fail(message);return;
      }
      const canonicalImportBrand=canonicalizeBrandName(activeImportBrand);
      const brand=brands.find(b=>b.name===canonicalImportBrand) || brands.find(b=>b.name===activeImportBrand);
      if(!brand||importSupplierId==='__new__'||!uploadSourceDate) {
        const message='Select an existing supplier/brand and a source date for verified upload.';
        setError(message);actionFeedback.fail(message);return;
      }
      const controller=new AbortController();uploadController.current=controller;
      setImportingSupplier(true);setError('');setStatus('');setWarning('');
      try {
        if(!reupload) setHistoricalUpload(null);
        setCsvReport(null);setVerifiedProgress(null);
        let uploadFile = file;
        if(/\.csv$/i.test(file.name)){
          const isWahlerQuantity = activeSupplierName.trim().toLowerCase() === 'groupauto'
            && canonicalImportBrand.trim().toLowerCase() === 'wahler'
            && file.size <= 1024 * 1024
            && (await file.slice(0,256).text()).replace(/^\uFEFF/,'').split(/\r?\n/,1)[0]
              .split(';').map(cell => cell.trim().toLowerCase()).join(';') === 'product_code;moq;buy_price_eur';
          setStatus('Dosya kontrol ediliyor: ürün kodları, fiyatlar ve tekrarlar…');
          const quantityReport = isWahlerQuantity ? await inspectSupplierCsv(file,controller.signal,true) : null;
          const report = quantityReport ?? await inspectSupplierCsv(file,controller.signal);
          setCsvReport(report);
          if(report.issueCount){
            const message=`Dosyada ${report.issueCount.toLocaleString('tr-TR')} sorun bulundu. Aşağıdaki satır ayrıntılarını kontrol edin veya hata listesini indirin.`;
            setError(message);setStatus('Dosya gönderilmedi. Hataları düzelttikten sonra tekrar seçin.');actionFeedback.fail(message);return;
          }
          if (quantityReport && quantityReport.tieredProductCount > 0) {
            uploadFile = new File([file],`wahler-quantity-tiers-${file.name}`,{type:file.type,lastModified:file.lastModified});
          }
        }
        const result=await uploadVerifiedSupplierFile(uploadFile,{supplierId:importSupplierId,brandId:brand.id,
          mode:importMode==='merge'?'merge':'replace',sourceDate:uploadSourceDate},controller.signal,
          progress=>{setVerifiedProgress(progress);setStatus(progress.message);},reupload);
        if ('previousUpload' in result) {
          const notice=result.previousUpload;
          setHistoricalUpload({notice,file,supplierId:importSupplierId,brand:importBrand,sourceDate:uploadSourceDate,
            confirmation:{previousReleaseId:notice.previousReleaseId,currentPublicationId:notice.currentPublicationId,
              attemptId:crypto.randomUUID()}});
          setVerifiedProgress(null);
          setStatus('');
          return;
        }
        setHistoricalUpload(null);
        const resultView=supplierUploadStatusView(result,locale==='tr');
        setVerifiedProgress(current=>current?{...current,...resultView}:current);
        setStatus(resultView.message);
        if(resultView.phase==='failed') actionFeedback.fail(resultView.message);
        // Intentionally do not close the dialog, refresh commercial prices,
        // or announce an import/publication success from a source receipt.
      } catch(caught) {
        const paused=controller.signal.aborted;
        const message=paused?'Upload paused. Select the same file to resume the same session.':caught instanceof Error?caught.message:'Upload outcome is unknown. Check this same upload.';
        setVerifiedProgress(current=>current?{...current,phase:paused?'paused':'unknown',message}:null);
        setError(message);if(!paused)actionFeedback.fail(message);
      } finally {uploadController.current=null;setImportingSupplier(false);}
      return;
    }

    setLoadingRows(true);
    setError("");
    setStatus("");
    setWarning("");
    setImportingSupplier(true);
    actionFeedback.begin(p("suppliers.feedback.importingCsv", { supplier: activeSupplierName, brand: activeImportBrand }));
    try {
      await assertLegacySupplierPriceWriteAllowed(activeImportBrand);
      const text = await file.text();
      const parsedRows = parseCsv(text);
      const [header = [], ...dataRows] = parsedRows;
      const codeIndex = findSupplierImportHeaderIndex(header, "Product_Code");
      const brandIndex = findSupplierImportHeaderIndex(header, "Brand");
      const nameIndex = findSupplierImportHeaderIndex(header, "Product_Name");
      const oemIndex = findSupplierImportHeaderIndex(header, "OEM_No");
      const priceIndex = findSupplierImportHeaderIndex(header, "Buy_Price_EUR");
      const dateIndex = findSupplierImportHeaderIndex(header, "Price_Date");
      const moqIndex = findSupplierImportHeaderIndex(header, "MOQ");
      const orderMultipleIndex = findSupplierImportHeaderIndex(header, "Order_Multiple");
      const leadIndex = findSupplierImportHeaderIndex(header, "Lead_Time_Days");
      const notesIndex = findSupplierImportHeaderIndex(header, "Notes");
      const stockQtyIndex = header.findIndex((cell) =>
        ["stock_qty", "stock qty", "stock_quantity", "stock quantity"].includes(cell.trim().toLowerCase()),
      );

      const missingRequiredHeaders = SUPPLIER_IMPORT_REQUIRED_COLUMNS.filter(
        (column) => findSupplierImportHeaderIndex(header, column) === -1,
      );
      if (missingRequiredHeaders.length) {
        throw new Error(
          p("suppliers.errors.invalidCsvHeaders", {
            missing: missingRequiredHeaders.join(", "),
            columns: SUPPLIER_IMPORT_COLUMNS.join(", "),
          }),
        );
      }

      // A supplier import is scoped to one selected brand. Previously the
      // selected brand was written onto every row while the CSV Brand column
      // was only parsed and ignored. That allowed a Mahle file to be uploaded
      // as Gates (or vice versa) without any warning. Stop before staging when
      // the file declares a different or mixed brand.
      const fileBrands = brandIndex === -1
        ? []
        : Array.from(new Set(
          dataRows
            .map((row) => normalizeText(row[brandIndex]))
            .filter((value): value is string => Boolean(value)),
        ));
      const selectedBrandKey = normalizeBrandName(activeImportBrand).toLowerCase();
      const fileBrandKeys = new Set(fileBrands.map((value) => normalizeBrandName(value).toLowerCase()));
      const mismatchedFileBrands = fileBrands.filter(
        (value) => normalizeBrandName(value).toLowerCase() !== selectedBrandKey,
      );
      if (fileBrands.length > 1) {
        throw new Error(
          p("suppliers.errors.mixedCsvBrands", {
            brands: fileBrands.slice(0, 6).join(", "),
            suffix: fileBrands.length > 6 ? ` (+${fileBrands.length - 6} more)` : "",
          }),
        );
      }
      if (fileBrandKeys.size && mismatchedFileBrands.length) {
        throw new Error(
          p("suppliers.errors.csvBrandMismatch", {
            selected: activeImportBrand,
            found: mismatchedFileBrands.slice(0, 6).join(", "),
            suffix: mismatchedFileBrands.length > 6 ? ` (+${mismatchedFileBrands.length - 6} more)` : "",
          }),
        );
      }

      const invalidFormats: string[] = [];
      const normalizedFormats: string[] = [];
      const payload = dataRows
        .map((row, rowIndex) => {
          const spreadsheetRow = rowIndex + 2;
          const rawDate = normalizeText(dateIndex === -1 ? "" : row[dateIndex]);
          const rawMoq = normalizeText(moqIndex === -1 ? "" : row[moqIndex]);
          const rawOrderMultiple = normalizeText(orderMultipleIndex === -1 ? "" : row[orderMultipleIndex]);
          const rawLeadTime = normalizeText(leadIndex === -1 ? "" : row[leadIndex]);
          const rawStockQty = normalizeText(stockQtyIndex === -1 ? "" : row[stockQtyIndex]);
          const validFrom = rawDate ? normalizeImportDate(rawDate) : null;
          const moq = rawMoq ? normalizeInteger(rawMoq) : null;
          const orderMultiple = rawOrderMultiple ? normalizeInteger(rawOrderMultiple) : null;
          const leadTimeDays = rawLeadTime ? normalizeInteger(rawLeadTime) : null;
          const stockQty = rawStockQty ? normalizeStockQuantity(rawStockQty) : null;

          if (rawDate && !validFrom) invalidFormats.push(`row ${spreadsheetRow}: Price_Date "${rawDate}"`);
          if (rawDate && validFrom && rawDate !== validFrom) {
            normalizedFormats.push(`row ${spreadsheetRow}: Price_Date "${rawDate}" → ${validFrom}`);
          }
          if (rawMoq && moq === null) invalidFormats.push(`row ${spreadsheetRow}: MOQ "${rawMoq}" (integer required)`);
          if (rawOrderMultiple && orderMultiple === null) {
            invalidFormats.push(`row ${spreadsheetRow}: Order_Multiple "${rawOrderMultiple}" (integer required)`);
          }
          if (rawLeadTime && leadTimeDays === null) {
            invalidFormats.push(`row ${spreadsheetRow}: Lead_Time_Days "${rawLeadTime}" (integer required)`);
          }
          if (rawStockQty && stockQty === null) {
            invalidFormats.push(`row ${spreadsheetRow}: Stock_Qty "${rawStockQty}" (integer required)`);
          } else if (rawStockQty && /^\d+[.,]\d{2}$/.test(rawStockQty)) {
            normalizedFormats.push(`row ${spreadsheetRow}: Stock_Qty "${rawStockQty}" → ${stockQty}`);
          }

          return {
            supplier_name: activeSupplierName,
            brand: activeImportBrand || normalizeText(brandIndex === -1 ? "" : row[brandIndex]) || "Unbranded",
            product_code: normalizeText(row[codeIndex]),
            description: normalizeText(nameIndex === -1 ? "" : row[nameIndex]),
            oem_no: normalizeText(oemIndex === -1 ? "" : row[oemIndex]),
            buy_price: normalizeNumber(row[priceIndex]),
            currency: "EUR",
            moq,
            order_multiple: orderMultiple,
            lead_time_days: leadTimeDays,
            notes: normalizeText(notesIndex === -1 ? "" : row[notesIndex]),
            valid_from: validFrom,
            // Current supplier-price RPCs ignore this optional field, but
            // normalising it here prevents legacy/import-worker variants from
            // receiving a decimal string such as "1.64".
            ...(stockQtyIndex === -1 ? {} : { stock_qty: stockQty }),
            is_active: true,
          };
        })
        .filter((row) => row.product_code && row.buy_price !== null);

      if (invalidFormats.length) {
        throw new Error(
          p("suppliers.errors.invalidCsvValues", {
            details: invalidFormats.slice(0, 8).join("; "),
            suffix: invalidFormats.length > 8 ? ` (+${invalidFormats.length - 8} more)` : "",
          }),
        );
      }
      if (normalizedFormats.length) {
        setWarning(
          p("suppliers.warnings.normalizedCsvValues", {
            details: normalizedFormats.slice(0, 8).join("; "),
            suffix: normalizedFormats.length > 8 ? ` (+${normalizedFormats.length - 8} more)` : "",
          }),
        );
      }

      if (!payload.length) {
        throw new Error(p("suppliers.errors.noValidRows"));
      }

      const importResult = await bulkImportSupplierPrices(payload, {
        mode: importMode === "merge" ? "merge" : "replace",
        supplierName: activeSupplierName,
        brandName: activeImportBrand,
        onProgress: ({ processedChunks, totalChunks, processedRows, totalRows }) => {
          setStatus(
          p("suppliers.feedback.importProgress", {
            supplier: activeSupplierName,
            brand: activeImportBrand,
            processedRows,
            totalRows,
            processedChunks,
            totalChunks,
          }),
          );
        },
      });
      const refreshedSuppliers = await fetchCloudSuppliers();
      const refreshedBrands = await fetchCloudBrands();
      setSuppliers(refreshedSuppliers);
      setBrands(refreshedBrands);
      const matchedSupplier = refreshedSuppliers.find(
        (supplier) => supplier.name.trim().toLowerCase() === activeSupplierName.trim().toLowerCase(),
      );
      const matchedBrand = refreshedBrands.find((item) => item.name.trim().toLowerCase() === activeImportBrand.trim().toLowerCase());
      if (matchedSupplier) {
        setSelectedSupplierId(matchedSupplier.supplier_id);
        setImportSupplierId(matchedSupplier.supplier_id);
        setImportSupplierName(matchedSupplier.name);
      }
      if (matchedBrand) {
        setImportBrand(matchedBrand.name);
        setImportBrandName(matchedBrand.name);
      }
      await reloadSupplierRows(submittedSearch, freshness, matchedSupplier?.supplier_id || selectedSupplierId);
      setShowImportDialog(false);
      setImportFile(null);
      const completionMessage = p("suppliers.feedback.importCompletedDetailed", {
        supplier: activeSupplierName,
        brand: activeImportBrand,
        processed: importResult.processed,
        totalChunks: importResult.totalChunks,
      });
      setStatus(completionMessage);
      setWarning(
        [importResult.catalogSyncMessage, importResult.rollupRefreshMessage]
          .filter((item): item is string => Boolean(item))
          .join(" ")
          .trim(),
      );
      actionFeedback.succeed(p("suppliers.feedback.importCompleted", { supplier: activeSupplierName, brand: activeImportBrand }));
    } catch (caught) {
      const rawMessage = caught instanceof Error ? caught.message : p("suppliers.errors.importFailed");
      const message = rawMessage.includes("LEGACY_SUPPLIER_PRICE_WRITE_BLOCKED")
        ? p("suppliers.errors.verifiedUploadRequired")
        : rawMessage;
      setError(message);
      setWarning("");
      actionFeedback.fail(message);
    } finally {
      setLoadingRows(false);
      setImportingSupplier(false);
    }
  }

  async function handleManualPriceSave() {
    const supplierId = manualPriceDraft.supplier_id || selectedSupplierId;
    const supplier = suppliers.find((item) => item.supplier_id === supplierId);
    const activeBrand = manualPriceDraft.brand.trim();
    const productCode = normalizeText(manualPriceDraft.product_code);
    const buyPrice = normalizeNumber(manualPriceDraft.buy_price);

    if (!supplier?.name) {
      setError(p("suppliers.errors.supplierRequired"));
      return;
    }
    if (!activeBrand) {
      setError(p("suppliers.errors.brandRequired"));
      return;
    }
    if (!productCode) {
      setError(p("suppliers.errors.productCodeRequired"));
      return;
    }
    if (buyPrice === null) {
      setError(p("suppliers.errors.buyPriceRequired"));
      return;
    }

    try {
      setSavingManualPrice(true);
      setError("");
      setStatus("");
      actionFeedback.begin(p("suppliers.feedback.savingSupplierPrice", { code: productCode }));
      const selectedBrand = brands.find((brand) => brand.name === activeBrand);
      if (!selectedBrand) throw new Error(locale === "tr" ? "Marka bulunamadı." : "Brand not found.");
      await callAppRpc("save_manual_supplier_price", {
        input_supplier_id: supplierId,
        input_brand_id: selectedBrand.id,
        input_product_code: productCode,
        input_description: normalizeText(manualPriceDraft.description),
        input_oem_no: normalizeText(manualPriceDraft.oem_no),
        input_buy_price: buyPrice,
        input_moq: normalizeNumber(manualPriceDraft.moq),
        input_order_multiple: normalizeNumber(manualPriceDraft.order_multiple),
        input_lead_time_days: normalizeNumber(manualPriceDraft.lead_time_days),
        input_notes: normalizeText(manualPriceDraft.notes),
        input_valid_from: normalizeText(manualPriceDraft.price_date) || null,
      });

      const refreshedSuppliers = await fetchCloudSuppliers();
      setSuppliers(refreshedSuppliers);
      setSelectedSupplierId(supplierId);
      await reloadSupplierRows(productCode, freshness, supplierId);
      setSearch(productCode);
      setSubmittedSearch(productCode);
      setShowManualPriceDialog(false);
      setManualPriceDraft({
        supplier_id: supplierId,
        brand: activeBrand,
        product_code: "",
        description: "",
        oem_no: "",
        buy_price: "",
        price_date: "",
        moq: "",
        order_multiple: "",
        lead_time_days: "",
        notes: "",
      });
      setStatus(p("suppliers.feedback.supplierPriceSaved", { code: productCode }));
      actionFeedback.succeed(p("suppliers.feedback.supplierPriceSaved", { code: productCode }));
    } catch (caught) {
      const rawMessage = caught instanceof Error ? caught.message : p("suppliers.errors.manualPriceSaveFailed");
      const message = rawMessage.includes("LEGACY_SUPPLIER_PRICE_WRITE_BLOCKED")
        ? p("suppliers.errors.verifiedUploadRequired")
        : rawMessage;
      setError(message);
      actionFeedback.fail(message);
    } finally {
      setSavingManualPrice(false);
    }
  }

  function handleSupplierSearchSubmit() {
    const nextSearch = search.trim();
    if (!selectedSupplierId && !nextSearch) {
      const message = p("suppliers.errors.allSuppliersSearchRequiresQuery");
      setError(message);
      actionFeedback.fail(message);
      return;
    }
    setSearchingSuppliers(true);
    actionFeedback.begin(p("suppliers.feedback.searchingRows", { query: nextSearch || p("suppliers.values.allItems") }));
    setSubmittedSearch(search);
  }

  async function handleSupplierExport() {
    if (!selectedSupplierId) {
      const message = p("suppliers.errors.supplierRequiredForExport");
      setError(message);
      actionFeedback.fail(message);
      return;
    }
    if (!exportBrand) {
      const message = p("suppliers.errors.brandRequiredForExport");
      setError(message);
      actionFeedback.fail(message);
      return;
    }

    setExportingSuppliers(true);
    setError("");
    actionFeedback.begin(p("suppliers.feedback.preparingCsvExport"));
    try {
      const initialJob = await startSupplierPriceListExport({
        supplierId: selectedSupplierId,
        brandName: exportBrand,
        search: submittedSearch,
        freshness,
      });
      const readyJob = await waitForExportJob(initialJob, (job) => {
        const progress = job.progressTotal
          ? ` ${job.progressDone.toLocaleString("en-US")} / ${job.progressTotal.toLocaleString("en-US")}`
          : job.progressDone ? ` ${job.progressDone.toLocaleString("en-US")}` : "";
        actionFeedback.begin(`${p("suppliers.feedback.preparingCsvExport")}${progress}`);
      });
      if (!readyJob.rowCount) throw new Error(p("suppliers.empty.noRows"));
      await downloadExportJob(readyJob.id);
      actionFeedback.clear();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : p("suppliers.errors.linesRequestFailed");
      setError(message);
      actionFeedback.fail(message);
    } finally {
      setExportingSuppliers(false);
    }
  }

  async function handleCreateBrand() {
    if(creatingBrand || importingSupplier || !newBrandName.trim()) return;
    setCreatingBrand(true);setNewBrandError('');setNewBrandStatus('');
    try {
      const {brand,created}=await createCloudBrand(newBrandName);
      setBrands(current=>[...current.filter(item=>item.id!==brand.id),brand].sort((a,b)=>a.name.localeCompare(b.name,locale)));
      setImportBrand(brand.name);setImportBrandName(brand.name);
      setShowNewBrand(false);setNewBrandName('');
      setNewBrandStatus(created
        ? (locale==='tr'?`${brand.name} eklendi ve seçildi. Dosya yüklemeye devam edebilirsiniz.`:`${brand.name} added and selected. Continue with your file.`)
        : (locale==='tr'?`${brand.name} zaten kayıtlı; mevcut marka seçildi.`:`${brand.name} already exists; the existing brand is selected.`));
    } catch(caught) {
      const invalid=caught instanceof Error && caught.message==='BRAND_NAME_INVALID';
      setNewBrandError(locale==='tr'
        ? (invalid?'Geçerli bir marka adı girin (en fazla 120 karakter).':'Marka kaydedilemedi. Yönetici oturumunu ve bağlantıyı kontrol edip tekrar deneyin; dosyanız korunuyor.')
        : (invalid?'Enter a valid brand name (up to 120 characters).':'Brand could not be saved. Check your admin session and connection, then retry; your file is retained.'));
    } finally {setCreatingBrand(false);}
  }

  function closeImportDialog() {
    if(creatingBrand) return;
    uploadController.current?.abort();
    setShowImportDialog(false);
    setImportFile(null);
    setVerifiedProgress(null);
    setHistoricalUpload(null);
    setUploadSourceDate('');
    setImportSupplierId(selectedSupplierId || suppliers[0]?.supplier_id || "__new__");
    setImportSupplierName(
      suppliers.find((supplier) => supplier.supplier_id === (selectedSupplierId || suppliers[0]?.supplier_id))?.name ?? "",
    );
    setImportBrand("");
    setImportBrandName("");
    setShowNewBrand(false);setNewBrandName('');setNewBrandError('');setNewBrandStatus('');
  }

  const visibleSupplierRows = total ?? rows.length;

  return (
    <div className="page-stack">
      <section className="supplier-command-hero">
        <div>
          <span className="supplier-command-hero__eyebrow">{p("suppliers.title")}</span>
          <h2>{p("suppliers.subtitle")}</h2>
          <p><InterfaceText text={"Upload, validate and publish supplier prices from one controlled workspace."}/></p>
        </div>
        <div className="supplier-command-hero__metrics" aria-label={ui("Supplier upload summary")}>
          <div><strong>{visibleSupplierRows.toLocaleString("en-US")}</strong><span><InterfaceText text={"visible rows"}/></span></div>
          <div><strong>{suppliers.length.toLocaleString("en-US")}</strong><span><InterfaceText text={"suppliers"}/></span></div>
          <div><strong>{verifiedUploadEnabled ? "3" : "2"}</strong><span><InterfaceText text={"release gates"}/></span></div>
        </div>
      </section>
      <section className="supplier-operations" aria-label={locale === "tr" ? "Fiyat işlemleri" : "Price actions"}>
        <article className="supplier-operation">
          <h3>{locale === "tr" ? "Fiyat listesi yükle" : "Upload a price list"}</h3>
          <p>{locale === "tr" ? "Tedarikçiden gelen dosyayı yükle, kontrol et ve yayınla." : "Upload, review and publish a supplier file."}</p>
          <div className="supplier-operation__actions">
            <Button onClick={() => setShowImportDialog(true)}>{locale === "tr" ? "Dosya yükle" : "Upload file"}</Button>
            <Button variant="secondary" onClick={() => { downloadSupplierTemplate({ verified: verifiedUploadEnabled }); actionFeedback.succeed(p("suppliers.feedback.templateDownloaded")); }}>{p("suppliers.actions.downloadTemplate")}</Button>
          </div>
        </article>
        <article className="supplier-operation">
          <h3>{locale === "tr" ? "Tek fiyat ekle" : "Add a single price"}</h3>
          <p>{locale === "tr" ? "Mevcut listeyi koruyarak bir parça için manuel fiyat yayınla." : "Publish one manual price while keeping the existing list."}</p>
          <div className="supplier-operation__actions"><Button variant="secondary" onClick={() => {
            setManualPriceDraft(current => ({ ...current, supplier_id: selectedSupplierId || current.supplier_id || suppliers[0]?.supplier_id || "", brand: current.brand || exportBrand || rows[0]?.brand || "", product_code: search.trim() || current.product_code }));
            setShowManualPriceDialog(true);
          }}>{locale === "tr" ? "Manuel fiyat ekle" : "Add manual price"}</Button></div>
        </article>
        <article className="supplier-operation">
          <h3>{locale === "tr" ? "Fiyat listesini indir" : "Download a price list"}</h3>
          <p>{locale === "tr" ? "Aşağıda tedarikçi ve marka seçerek güncel listeyi indir." : "Choose a supplier and brand below to download the current list."}</p>
          <a className="supplier-operation__link" href="#supplier-price-browse">{locale === "tr" ? "Listeyi seç ve indir ↓" : "Select and download ↓"}</a>
        </article>
      </section>
      {import.meta.env.VITE_SUPPLIER_RELEASE_REVIEW_ENABLED === "true" ? <SupplierReleaseReviewPanel locale={locale} /> : null}
      <section id="supplier-price-browse" className="section-card supplier-workspace-card">
        <div className="section-card__body">
          <label className="meta-row">
            <input type="checkbox" checked={showDisabledSuppliers} onChange={event => {
              setShowDisabledSuppliers(event.target.checked);
              if (!event.target.checked && selectedSupplierUsage?.price_usage_enabled === false) setSelectedSupplierId('');
            }} />
            {p('suppliers.usage.showDisabled')}
          </label>
          {selectedSupplierUsage ? <div className="meta-row" role="status">
            <strong>{selectedSupplierUsage.name}: {p(selectedSupplierUsage.price_usage_enabled ? 'suppliers.usage.enabled' : 'suppliers.usage.disabled')}</strong>
            <Button variant="secondary" disabled={savingUsage} onClick={() => { setUsageChange(selectedSupplierUsage); setUsageReason(''); }}>
              {p(selectedSupplierUsage.price_usage_enabled ? 'suppliers.usage.disableAction' : 'suppliers.usage.enableAction')}
            </Button>
          </div> : null}
          {usageError ? <p className="error-text" role="alert">{usageError}</p> : null}
        </div>
        <div className="section-card__header section-card__header--row">
          <div>
            <h2>{p("suppliers.title")}</h2>
            <p>{p("suppliers.subtitle")}</p>
          </div>
          <div className="supplier-toolbar supplier-toolbar--browse">
            <Select
              label={p("fields.supplier")}
              value={selectedSupplierId}
              options={supplierOptions}
              onChange={setSelectedSupplierId}
            />
            <Select label={p("suppliers.filters.exportBrand")} value={exportBrand} options={exportBrandOptions} onChange={setExportBrand} />
            <Input
              label={t("common.search")}
              value={search}
              onChange={setSearch}
              placeholder={p("suppliers.placeholders.search")}
              onEnter={handleSupplierSearchSubmit}
            />
            <Select label={p("fields.freshness")} value={freshness} options={freshnessOptions} onChange={setFreshness} />
            <Button
              onClick={handleSupplierSearchSubmit}
              busy={searchingSuppliers}
              busyLabel={p("busy.searching")}
            >
              {t("common.search")}
            </Button>
            <Button variant="secondary" onClick={() => void handleSupplierExport()} disabled={!selectedSupplierId || !exportBrand} busy={exportingSuppliers} busyLabel={p("busy.preparing")}>
              {locale === "tr" ? "Fiyat listesini indir (CSV)" : "Download price list (CSV)"}
            </Button>
          </div>

        </div>
        <div className="section-card__body">
          <p className="muted-text">{p("suppliers.export.scopeHint")}</p>

          <div className="meta-row">
            <span>
            {loadingSuppliers
                ? p("suppliers.loading.suppliers")
                : loadingRows
                  ? p("suppliers.loading.rows")
                  : total == null
                    ? p("suppliers.meta.previewRows", { count: rows.length.toLocaleString("en-US") })
                    : p("suppliers.meta.rows", { count: total.toLocaleString("en-US") })}
            </span>
            {status ? <span className="success-text">{ui(status)}</span> : null}
            {warning ? <span className="warning-text">{ui(warning)}</span> : null}
            {error ? <span className="error-text">{ui(error)}</span> : null}
          </div>
          <DataTable rows={rows} columns={columns} emptyText={loadingRows ? t("common.loadingPage") : p("suppliers.empty.noPreviewRows")} />
        </div>
      </section>


      {usageChange ? <div className="modal-backdrop">
        <DraggableSurface className="modal-card" dragHandleSelector=".draggable-surface__handle">
          <div role="dialog" aria-modal="true" aria-labelledby="supplier-price-usage-title">
            <div className="modal-card__header draggable-surface__handle">
              <h3 id="supplier-price-usage-title">{usageChange.name} — {p(usageChange.price_usage_enabled ? 'suppliers.usage.disableAction' : 'suppliers.usage.enableAction')}</h3>
            </div>
            <p>{p(usageChange.price_usage_enabled ? 'suppliers.usage.disableExplanation' : 'suppliers.usage.enableExplanation')}</p>
            <Input label={p('suppliers.usage.reason')} value={usageReason} onChange={setUsageReason} disabled={savingUsage} />
            <div className="modal-actions">
              <Button variant="secondary" disabled={savingUsage} onClick={() => setUsageChange(null)}>{t('common.cancel')}</Button>
              <Button busy={savingUsage} busyLabel={p('suppliers.usage.saving')} disabled={usageReason.trim().length < 3 || usageReason.length > 500}
                onClick={() => void handlePriceUsageChange()}>{p(usageChange.price_usage_enabled ? 'suppliers.usage.confirmDisable' : 'suppliers.usage.confirmEnable')}</Button>
            </div>
          </div>
        </DraggableSurface>
      </div> : null}
      {showImportDialog ? (
        <div className="modal-backdrop">
          <DraggableSurface className="modal-card" dragHandleSelector=".draggable-surface__handle">
            <div className="modal-card__header draggable-surface__handle">
              <div>
                <h3>{p("suppliers.import.title")}</h3>
                <p>{p("suppliers.import.subtitle")}</p>
              </div>
            </div>
            <div className="modal-form-grid">
              <Select
                label={p("fields.supplier")}
                value={importSupplierId}
                options={importSupplierOptions}
                disabled={uploadSupplierRefresh.loading || uploadSupplierRefresh.failed || importingSupplier}
                onChange={(value) => {
                  setImportSupplierId(value);
                  if (value === "__new__") {
                    setImportSupplierName("");
                    return;
                  }
                  const matchedSupplier = suppliers.find((supplier) => supplier.supplier_id === value);
                  setImportSupplierName(matchedSupplier?.name ?? "");
                }}
              />
              <Input
                label={p("fields.supplierName")}
                value={importSupplierName}
                onChange={setImportSupplierName}
                disabled={importSupplierId !== "__new__"}
              />
              {uploadSupplierRefresh.loading ? <p role="status">{locale === "tr" ? "Tedarikçi listesi güncelleniyor…" : "Refreshing suppliers…"}</p> : null}
              {uploadSupplierRefresh.failed ? <div role="alert">
                <p>{locale === "tr" ? "Tedarikçi listesi güncellenemedi. Dosyanız ve seçiminiz korunuyor; tekrar deneyin." : "The supplier list could not be refreshed. Your file and selection are retained; try again."}</p>
                <Button variant="secondary" onClick={uploadSupplierRefresh.retry}>{locale === "tr" ? "Tekrar dene" : "Try again"}</Button>
              </div> : null}
              {!uploadSupplierRefresh.loading && !uploadSupplierRefresh.failed && importSupplierId && !importSupplierAvailable ? <p role="alert">{locale === "tr" ? "Seçili tedarikçi güncel listede yok. Devam etmek için başka bir tedarikçi seçin." : "The selected supplier is not in the current list. Select another supplier to continue."}</p> : null}
              <Select
                label={p("fields.brand")}
                value={importBrand}
                options={brandOptions}
                disabled={importingSupplier || creatingBrand}
                onChange={(value) => {
                  setImportBrand(value);
                  if (value !== "__new__") {
                    setImportBrandName(value);
                  } else {
                    setImportBrandName("");
                  }
                }}
              />
              {verifiedUploadEnabled ? <div className="supplier-new-brand">
                <Button variant="secondary" disabled={importingSupplier || creatingBrand}
                  onClick={()=>{setShowNewBrand(current=>!current);setNewBrandError('');setNewBrandStatus('');}}>
                  {showNewBrand?(locale==='tr'?'Vazgeç':'Cancel'):(locale==='tr'?'+ Yeni marka ekle':'+ Add new brand')}
                </Button>
              </div> : <Input
                label={p("fields.brandName")}
                value={importBrandName}
                onChange={setImportBrandName}
                disabled={importBrand !== "__new__"}
              />}
              {verifiedUploadEnabled && showNewBrand ? <div className="supplier-new-brand supplier-new-brand--form">
                <Input label={locale==='tr'?'Yeni marka adı':'New brand name'} value={newBrandName} onChange={setNewBrandName}
                  disabled={creatingBrand} onEnter={()=>void handleCreateBrand()}/>
                <Button onClick={()=>void handleCreateBrand()} disabled={!newBrandName.trim() || importingSupplier} busy={creatingBrand}
                  busyLabel={locale==='tr'?'Marka kaydediliyor…':'Saving brand…'}>{locale==='tr'?'Kaydet ve seç':'Save and select'}</Button>
                <p>{locale==='tr'?'Aynı marka zaten varsa mevcut kayıt seçilir. Dosyanız ve tarih seçiminiz korunur.':'An existing matching brand is reused. Your file and date selection are retained.'}</p>
                {newBrandError?<div role="alert" className="error-text">{newBrandError}</div>:null}
              </div>:null}
              {newBrandStatus?<div className="supplier-new-brand--form success-text" role="status">{newBrandStatus}</div>:null}
              <Select label={p("fields.importMode")} value={importMode} options={importModeOptions} onChange={setImportMode} />
              {verifiedUploadEnabled ? <Input label="Source date" type="date" value={uploadSourceDate} onChange={setUploadSourceDate} disabled={importingSupplier}/> : null}
              <Input label={p("fields.target")} value={p("suppliers.import.cloudTarget")} onChange={() => undefined} disabled />
              <label className="field">
                <span className="field__label">{p("fields.file")}</span>
                <input
                  className="field__input"
                  type="file"
                  accept={verifiedUploadEnabled ? ".csv,.xlsx" : ".csv,text/csv"}
                  disabled={importingSupplier}
                  onChange={(event) => {
                    setImportFile(event.target.files?.[0] ?? null);setCsvReport(null);setVerifiedProgress(null);setQuantityPreview(null);
                  }}
                />
              </label>
              <Input label={p("fields.selectedFile")} value={importFile?.name ?? ""} onChange={() => undefined} disabled />
            </div>
            {verifiedUploadEnabled && importFile && /\.csv$/i.test(importFile.name) ? <section className="section-card">
              <Button variant="secondary" disabled={importingSupplier || previewingQuantity} onClick={async()=>{
                const file=importFile;
                setPreviewingQuantity(true);
                setQuantityPreview(null);
                try {
                  const result=await inspectSupplierCsv(file,new AbortController().signal,true);
                  setQuantityPreview({file,result});
                } catch {
                  setError(locale==='tr'?'Miktar kademeleri okunamadı.':'Quantity tiers could not be read.');
                } finally {
                  setPreviewingQuantity(false);
                }
              }}>{locale==='tr'?'Miktar kademelerini önizle':'Preview quantity tiers'}</Button>
              {quantityPreview?.file===importFile ? <div role="status">
                <p>{locale==='tr'
                  ? `${quantityPreview.result.productCount} ürün · ${quantityPreview.result.totalRows} fiyat satırı · ${quantityPreview.result.tieredProductCount} kademeli ürün`
                  : `${quantityPreview.result.productCount} products · ${quantityPreview.result.totalRows} price rows · ${quantityPreview.result.tieredProductCount} tiered products`}</p>
                {quantityPreview.result.issueCount ? <>
                  <p>{locale==='tr'?`${quantityPreview.result.issueCount} sorun bulundu.`:`${quantityPreview.result.issueCount} issues found.`}</p>
                  <Button variant="secondary" onClick={()=>downloadCsv('supplier-quantity-preview-errors.csv',supplierCsvIssueCsv(quantityPreview.result))}>{locale==='tr'?'Hata listesini indir':'Download issues'}</Button>
                </> : null}
                <p>{locale==='tr'?'Bu önizleme dosyayı yüklemez.':'This preview does not upload the file.'}</p>
              </div> : null}
            </section> : null}
            {verifiedUploadEnabled&&csvReport&&csvReport.issueCount>0?<section className="section-card" role="alert">
              <h4>Dosya kontrolü — {csvReport.issueCount.toLocaleString('tr-TR')} sorun</h4>
              <p>{csvReport.totalRows.toLocaleString('tr-TR')} ürün satırı tarandı. Dosya gönderilmedi.</p>
              <ul>{Object.entries(csvReport.counts).map(([code,count])=><li key={code}>{csvReport.issues.find(x=>x.code===code)?.message} — {count.toLocaleString('tr-TR')} kayıt</li>)}</ul>
              <p>Satır numaraları, başlık 1 kabul edilerek CSV kayıt sırasını gösterir. Çok satırlı hücreler veya tamamen boş satırlar varsa Excel satır numarası farklı olabilir.</p>
              <ul>{csvReport.issues.slice(0,8).map((issue,i)=><li key={i}>Kayıt {issue.row.toLocaleString('tr-TR')}{issue.productCode?` · ${issue.productCode}`:''} · {issue.column}{issue.value!==undefined?` [${issue.value}]`:''}: {issue.message}</li>)}</ul>
              {csvReport.issueCount>csvReport.issues.length?<p>Ayrıntı dosyası ilk 100.000 sorunu içerir; yukarıdaki sayılar dosyanın tamamını kapsar.</p>:null}
              <Button variant="secondary" onClick={()=>downloadCsv('supplier-upload-errors.csv',supplierCsvIssueCsv(csvReport))}>Hata listesini indir</Button>
            </section>:null}
            {historicalUploadForSelection ? <section className="section-card" role="status">
              <h4>{locale==="tr"?"Bu dosya daha önce yüklendi":"This file was uploaded before"}</h4>
              {historicalUploadForSelection.notice.currentPublicationId ? (
                <p>
                  <strong>{locale==="tr"?"Şu anda yayında":"Currently published"}</strong>{" "}
                  {historicalUploadForSelection.notice.currentFileName || "—"}
                  {historicalUploadForSelection.notice.currentSourceDate ? ` · ${historicalUploadForSelection.notice.currentSourceDate}` : ""}
                </p>
              ) : <p>{locale==="tr"?"Bu tedarikçi ve marka için yayında bir liste yok.":"No list is currently published for this supplier and brand."}</p>}
              <p>{locale==="tr"
                ? "İsterseniz bu dosyayı yeniden yükleyebilirsiniz. Yayındaki liste ancak yeni yüklemeyi ayrıca onaylayıp yayınladığınızda değişir."
                : "You can upload this file again. The published list changes only after you separately approve and publish the new upload."}</p>
            </section> : null}
            {verifiedUploadEnabled&&verifiedProgress ? <section className="section-card" aria-live="polite">
              <h4><InterfaceText text={"Verified supplier upload — "}/>{ui(verifiedProgress.phase)}</h4>
              <progress style={{width:'100%'}} max={verifiedProgress.totalBytes||1} value={verifiedProgress.bytes}/>
              <p>{ui(verifiedProgress.message)}</p>
              <p>{verifiedProgress.bytes.toLocaleString()} / {verifiedProgress.totalBytes.toLocaleString()} <InterfaceText text={" bytes"}/></p>
              {verifiedProgress.sessionId?<p><InterfaceText text={"Upload session: "}/>{verifiedProgress.sessionId}</p>:null}
              <div className="toolbar toolbar--wrap">
                {importingSupplier?<Button variant="secondary" onClick={()=>uploadController.current?.abort()}><InterfaceText text={"Pause upload"}/></Button>:null}
                {verifiedProgress.sessionId&&!importingSupplier?<Button variant="secondary" onClick={async()=>{
                  const controller=new AbortController();uploadController.current=controller;setImportingSupplier(true);
                  try {const result=await fetchVerifiedUploadStatus(verifiedProgress.sessionId!,controller.signal);
                    const resultView=supplierUploadStatusView(result,locale==='tr');
                    setVerifiedProgress(current=>current?{...current,...resultView}:current);
                    setStatus(resultView.message);
                    if(resultView.phase==='failed') actionFeedback.fail(resultView.message);
                    setError('');
                  }catch(e){setError(e instanceof Error?e.message:'Status unavailable.');}
                  finally{uploadController.current=null;setImportingSupplier(false);}
                }}><InterfaceText text={"Check this upload"}/></Button>:null}
              </div>
            </section>:null}
            <div className="modal-hint">{verifiedUploadEnabled && importMode === "merge"
              ? (locale === 'tr'
                ? 'Dosya doğrulandıktan sonra fiyat farklarını yayın onayından önce inceleyin. Dosyada görünmeyen parçalar ayrı onay bekler.'
                : 'Review price differences after file validation. Parts missing from the file require separate approval.')
              : p(verifiedUploadEnabled ? "suppliers.import.verifiedRequiredHint" : "suppliers.import.requiredHint")}</div>
            <div className="modal-hint">{p("suppliers.import.expectedColumns", { columns: (verifiedUploadEnabled ? VERIFIED_SUPPLIER_IMPORT_COLUMNS : SUPPLIER_IMPORT_COLUMNS).join(", ") })}</div>
            {verifiedUploadEnabled ? <div className="modal-hint">{p("suppliers.import.verifiedMetadataHint")}</div> : null}
            <div className="toolbar">
              <Button
                variant="secondary"
                className="button--compact"
                onClick={() => {
                  downloadSupplierTemplate({ verified: verifiedUploadEnabled });
                  actionFeedback.succeed(p("suppliers.feedback.sampleTemplateDownloaded"));
                }}
              >
                {p("suppliers.actions.downloadSampleTemplate")}
              </Button>
            </div>
            <div className="modal-actions">
              {verifiedUploadComplete ? <Button onClick={closeImportDialog}>
                {t("common.close")}
              </Button> : <>
                <Button variant="secondary" onClick={closeImportDialog}>
                  {p("suppliers.actions.cancelImport")}
                </Button>
                <Button
                  onClick={() => {
                    if (importFile) void handleSupplierImport(importFile,historicalUploadForSelection?.confirmation);
                  }}
                  disabled={
                    !importSupplierId ||
                    !importSupplierAvailable || uploadSupplierRefresh.loading || uploadSupplierRefresh.failed ||
                    !importSupplierName.trim() ||
                    !importBrand ||
                    !(importBrand === "__new__" ? importBrandName.trim() : true) ||
                    !importMode ||
                    !importFile ||
                    (verifiedUploadEnabled&&!uploadSourceDate) ||
                    creatingBrand || showNewBrand ||
                    loadingRows
                  }
                  busy={importingSupplier}
                  busyLabel={p("busy.importing")}
                >
                  {historicalUploadForSelection
                    ? (locale==="tr"?"Yine de yükle":"Upload anyway")
                    : verifiedUploadEnabled?ui("Upload / resume same file"):p("suppliers.actions.import")}
                </Button>
              </>}
            </div>
          </DraggableSurface>
        </div>
      ) : null}

      {showManualPriceDialog ? (
        <div className="modal-backdrop">
          <DraggableSurface className="modal-card" dragHandleSelector=".draggable-surface__handle">
            <div className="modal-card__header draggable-surface__handle">
              <div>
                <h3>{p("suppliers.manual.title")}</h3>
                <p>{p("suppliers.manual.subtitle")}</p>
              </div>
            </div>
            <div className="modal-form-grid">
              <Select
                label={p("fields.supplier")}
                value={manualPriceDraft.supplier_id}
                options={selectableSupplierOptions}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, supplier_id: value }))}
              />
              <Select
                label={p("fields.brand")}
                value={manualPriceDraft.brand}
                options={brands.map((item) => ({ value: item.name, label: item.name }))}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, brand: value }))}
              />
              <Input
                label={p("fields.productCode")}
                value={manualPriceDraft.product_code}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, product_code: value }))}
              />
              <Input
                label={p("fields.buyPriceEur")}
                value={manualPriceDraft.buy_price}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, buy_price: value }))}
                onEnter={() => void handleManualPriceSave()}
              />
              <Input
                label={p("fields.description")}
                value={manualPriceDraft.description}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, description: value }))}
              />
              <Input
                label={p("fields.oemNo")}
                value={manualPriceDraft.oem_no}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, oem_no: value }))}
              />
              <Input
                label={p("fields.priceDate")}
                type="date"
                value={manualPriceDraft.price_date}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, price_date: value }))}
              />
              <Input
                label={p("fields.moq")}
                value={manualPriceDraft.moq}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, moq: value }))}
              />
              <Input
                label={p("fields.orderMultiple")}
                value={manualPriceDraft.order_multiple}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, order_multiple: value }))}
              />
              <Input
                label={p("fields.leadTimeDays")}
                value={manualPriceDraft.lead_time_days}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, lead_time_days: value }))}
              />
              <Input
                label={p("fields.notes")}
                value={manualPriceDraft.notes}
                onChange={(value) => setManualPriceDraft((current) => ({ ...current, notes: value }))}
              />
            </div>
            {manualPriceDraft.brand.trim() && manualPriceDraft.product_code.trim() ? (
              <div className="modal-hint">
                {resolvingCatalogMatch
                  ? p("suppliers.manual.checkingCatalogMatch")
                  : catalogMatch
                    ? p("suppliers.manual.catalogMatchFound", {
                        description: catalogMatch.description || "-",
                        oem: catalogMatch.oem_no || "-",
                        hs: catalogMatch.hs_code || "-",
                        origin: catalogMatch.origin || "-",
                        weight: catalogMatch.weight_kg ?? "-",
                      })
                    : p("suppliers.manual.noCatalogMatch")}
              </div>
            ) : null}
            <div className="modal-hint">{locale === "tr" ? "Bu fiyat yalnızca seçilen tedarikçi, marka ve parçaya uygulanır. Yeni yayınlanan dosyada aynı parça varsa dosya fiyatı geçerli olur; diğer manuel fiyatlar korunur." : "This price applies only to the selected supplier, brand and part. A newly published file replaces it only when it contains the same part; other manual prices remain."}</div>
            <div className="modal-actions">
              <Button
                variant="secondary"
                onClick={() => {
                  setShowManualPriceDialog(false);
                }}
              >
                {t("common.cancel")}
              </Button>
              <Button
                onClick={() => void handleManualPriceSave()}
                disabled={!manualPriceDraft.supplier_id || !manualPriceDraft.brand.trim() || !manualPriceDraft.product_code.trim() || !manualPriceDraft.buy_price.trim()}
                busy={savingManualPrice}
                busyLabel={t("common.saving")}
              >
                {p("suppliers.actions.savePrice")}
              </Button>
            </div>
          </DraggableSurface>
        </div>
      ) : null}
    </div>
  );
}

function findSupplierImportHeaderIndex(header: string[], logicalColumn: (typeof SUPPLIER_IMPORT_COLUMNS)[number]) {
  const aliases = SUPPLIER_IMPORT_HEADER_ALIASES[logicalColumn] || [logicalColumn];
  return header.findIndex((cell) => aliases.some((alias) => cell.trim().toLowerCase() === alias.toLowerCase()));
}
