const stagingUrl = 'https://kaxsqafdevabkxofwdod.supabase.co';
const bucket = 'supplier-release-review';

export type SupplierReleaseImpact = {
  release_id: string;
  compared_on: string;
  baseline_kind: 'published' | 'legacy';
  added_count: number;
  removed_count: number;
  increased_count: number;
  decreased_count: number;
  excluded_count: number;
  uncertain_manual_count: number;
  manual_review_required: boolean;
  preview_rows: {code: string; change: 'added' | 'removed' | 'increased' | 'decreased'; previous: string | null; candidate: string | null}[];
};

export async function fetchSupplierReleaseImpacts(ids: string[], signal: AbortSignal): Promise<Map<string, SupplierReleaseImpact>> {
  const target = import.meta.env?.VITE_SUPABASE_URL?.replace(/\/+$/, '');
  if (target !== stagingUrl || ids.length === 0) return new Map();
  const {supabaseClient} = await import('./supabaseClient');
  const {data, error} = await supabaseClient.from('supplier_release_review_impacts').select(
    'release_id,compared_on,baseline_kind,added_count,removed_count,increased_count,decreased_count,excluded_count,uncertain_manual_count,manual_review_required,preview_rows',
  ).in('release_id', ids).abortSignal(signal);
  if (error) throw new Error('Supplier release impact could not be loaded.');
  return new Map((data as SupplierReleaseImpact[]).map(row => [row.release_id, row]));
}

export async function downloadSupplierReleaseImpact(releaseId: string, kind: 'differences' | 'manual-review') {
  if (import.meta.env?.VITE_SUPABASE_URL?.replace(/\/+$/, '') !== stagingUrl ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(releaseId)) {
    throw new Error('Supplier release impact download is not available.');
  }
  const {supabaseClient} = await import('./supabaseClient');
  const {data, error} = await supabaseClient.storage.from(bucket)
    .createSignedUrl(`${releaseId}/${kind}.csv`, 120, {download: `Romany-${kind}.csv`});
  if (error || !data?.signedUrl || new URL(data.signedUrl).origin !== stagingUrl) {
    throw new Error('Supplier release impact download failed.');
  }
  window.location.assign(data.signedUrl);
}
