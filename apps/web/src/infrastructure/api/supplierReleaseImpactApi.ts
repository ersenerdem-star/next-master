const stagingUrl = 'https://kaxsqafdevabkxofwdod.supabase.co';
const bucket = 'supplier-release-review';

export type SupplierReleaseImpact = {
  release_id: string;
  compared_on: string;
  baseline_kind: 'published' | 'legacy' | 'first';
  added_count: number;
  removed_count: number;
  increased_count: number;
  decreased_count: number;
  excluded_count: number;
  uncertain_manual_count: number;
  manual_review_required: boolean;
  approved_at: string | null;
  scope_review_required: boolean;
  file_format: 'csv' | 'csv_gzip';
  preview_rows: {code: string; change: 'added' | 'removed' | 'increased' | 'decreased'; previous: string | null; candidate: string | null}[];
};

export async function fetchSupplierReleaseImpacts(ids: string[], signal: AbortSignal): Promise<Map<string, SupplierReleaseImpact>> {
  const target = import.meta.env?.VITE_SUPABASE_URL?.replace(/\/+$/, '');
  if (target !== stagingUrl || ids.length === 0) return new Map();
  const {supabaseClient} = await import('./supabaseClient');
  const {data, error} = await supabaseClient.from('supplier_release_review_impacts').select(
    'release_id,compared_on,baseline_kind,added_count,removed_count,increased_count,decreased_count,excluded_count,uncertain_manual_count,manual_review_required,approved_at,scope_review_required,file_format,preview_rows',
  ).in('release_id', ids).abortSignal(signal);
  if (error) throw new Error('Supplier release impact could not be loaded.');
  return new Map((data as SupplierReleaseImpact[]).map(row => [row.release_id, row]));
}

export async function approveSupplierReleasePriceReview(releaseId: string) {
  if (import.meta.env?.VITE_SUPABASE_URL?.replace(/\/+$/, '') !== stagingUrl) throw new Error('Staging required.');
  const {supabaseClient} = await import('./supabaseClient');
  const {data, error} = await supabaseClient.rpc('approve_supplier_release_price_review', {input_release_id: releaseId});
  if (error || typeof data !== 'string') throw new Error('Price review approval was not confirmed.');
  return data;
}

export async function downloadSupplierReleaseImpact(releaseId: string, kind: 'differences' | 'manual-review', format: SupplierReleaseImpact['file_format']) {
  if (import.meta.env?.VITE_SUPABASE_URL?.replace(/\/+$/, '') !== stagingUrl ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(releaseId)) {
    throw new Error('Supplier release impact download is not available.');
  }
  const {supabaseClient} = await import('./supabaseClient');
  const suffix = format === 'csv_gzip' ? '.csv.gz' : '.csv';
  const {data, error} = await supabaseClient.storage.from(bucket)
    .createSignedUrl(`${releaseId}/${kind}${suffix}`, 120, {download: `Romany-${kind}${suffix}`});
  if (error || !data?.signedUrl || new URL(data.signedUrl).origin !== stagingUrl) {
    throw new Error('Supplier release impact download failed.');
  }
  window.location.assign(data.signedUrl);
}
