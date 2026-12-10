import {useState} from 'react';
import {approveSupplierReleasePriceReview,downloadSupplierReleaseImpact, type SupplierReleaseImpact} from '../../infrastructure/api/supplierReleaseImpactApi';
import {Button} from '../../presentation/components/common/Button';

export function SupplierReleaseImpactPanel({impact, tr, canApprove, onChanged}: {
  impact: SupplierReleaseImpact; tr: boolean; canApprove: boolean; onChanged?: () => void;
}) {
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [approving, setApproving] = useState(false);
  const [approvalFailed, setApprovalFailed] = useState(false);
  const [approvedNow, setApprovedNow] = useState(false);
  const locale = tr ? 'tr-TR' : 'en-US';
  const heading = tr ? 'Fiyat farkları' : 'Price differences';
  const price = (value: string | null) => value === null ? '—' : Number(value).toLocaleString(locale, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const labels = tr
    ? {added: 'Eklenen', removed: 'Adayda bulunmayan', increased: 'Fiyatı artan', decreased: 'Fiyatı düşen'}
    : {added: 'Added', removed: 'Missing from candidate', increased: 'Price increases', decreased: 'Price decreases'};
  const baselineDescription = {
    first: tr ? 'Bu tedarikçi ve marka için yayında bir liste bulunmadığı için aday ilk liste olarak inceleniyor.' : 'This is the first list under review for this supplier and brand.',
    legacy: tr ? 'Karşılaştırma üretimdeki eski Romany fiyat kayıtlarına göre hazırlandı.' : 'Compared with the existing legacy Romany prices in production.',
    published: tr ? 'Karşılaştırma bu tedarikçi ve markanın yayındaki listesine göre hazırlandı.' : 'Compared with the live list for this supplier and brand.',
  }[impact.baseline_kind];
  const counts = {added: impact.added_count, removed: impact.removed_count, increased: impact.increased_count, decreased: impact.decreased_count};
  async function download(kind: 'differences' | 'manual-review') {
    setDownloadFailed(false);
    setDownloading(true);
    try { await downloadSupplierReleaseImpact(impact.release_id, kind, impact.file_format); }
    catch { setDownloadFailed(true); }
    finally { setDownloading(false); }
  }
  async function approve() {
    setApprovalFailed(false);
    setApproving(true);
    try {
      await approveSupplierReleasePriceReview(impact.release_id);
      setApprovedNow(true);
      onChanged?.();
    } catch { setApprovalFailed(true); }
    finally { setApproving(false); }
  }

  return <section className="list-stack" aria-label={heading}>
    <h3>{heading}</h3>
    <p>{baselineDescription}
      {' '}{new Date(impact.compared_on).toLocaleDateString(locale, {dateStyle: 'medium', timeZone: 'UTC'})}
    </p>
    <div className="toolbar toolbar--wrap">
      {Object.entries(counts).map(([key, count]) =>
        <span key={key}>{labels[key as keyof typeof labels]} <strong>{count.toLocaleString(locale)}</strong></span>)}
      <span>{tr ? 'Boş veya sıfır fiyat' : 'Blank or zero prices'} <strong>{impact.excluded_count.toLocaleString(locale)}</strong></span>
    </div>
    <h3>{tr ? 'Manuel fiyat incelemesi' : 'Manual price review'}</h3>
    {impact.uncertain_manual_count > 0
      ? <p role="status">{impact.uncertain_manual_count.toLocaleString(locale)}{' '}
        {impact.baseline_kind === 'legacy'
          ? (tr ? 'eski Romany kaydı inceleme gerektiriyor. Bu fiyatların elle girilip girilmediği kayıtlı değil.' : 'legacy Romany entries require review. Their manual entry status is unknown.')
          : (tr ? 'manuel fiyat kaydı aday dosyadaki değişikliklerle örtüşüyor.' : 'manual price entries overlap with changes in the candidate.')}</p>
      : <p>{tr ? 'İnceleme gerektiren manuel fiyat kaydı bulunmadı.' : 'No manual price entries require review.'}</p>}
    {impact.approved_at || approvedNow ? <p role="status">{tr ? 'Fiyat incelemesi onaylandı. Fiyat yayını için ayrıca onay gerekir.' : 'Price review approved. Publication requires separate approval.'}</p> : null}
    {impact.scope_review_required ? <p role="status">{tr ? 'Tam liste kapsamı doğrulanana kadar aday dosyadaki eksik parçalar mevcut listeden çıkarılmaz ve yayın bekler.' : 'Publication stays on hold until full-list scope is verified. Parts absent from the candidate are retained.'}</p> : null}
    {canApprove && impact.manual_review_required && !approvedNow ? <Button variant="secondary" disabled={approving} onClick={() => void approve()}>
      {tr ? 'Fiyat incelemesini onayla' : 'Approve price review'}
    </Button> : null}
    {approvalFailed ? <p role="alert">{tr ? 'Fiyat incelemesi onayı doğrulanamadı.' : 'Price review approval could not be confirmed.'}</p> : null}
    {impact.preview_rows.length > 0 ? <div className="table-wrap">
      <table className="data-table">
        <caption>{tr ? 'Fiyat farklarından örnekler' : 'Sample price differences'}</caption>
        <thead><tr><th>{tr ? 'Parça kodu' : 'Part number'}</th><th>{tr ? 'Durum' : 'Change'}</th>
          <th>{tr ? 'Mevcut EUR' : 'Current EUR'}</th><th>{tr ? 'Aday EUR' : 'Candidate EUR'}</th></tr></thead>
        <tbody>{impact.preview_rows.map(row => <tr key={`${row.change}-${row.code}`}>
          <td>{row.code}</td><td>{labels[row.change]}</td><td>{price(row.previous)}</td><td>{price(row.candidate)}</td>
        </tr>)}</tbody>
      </table>
    </div> : null}
    <div className="toolbar toolbar--wrap">
      <Button variant="secondary" disabled={downloading} onClick={() => void download('differences')}>
        {tr ? 'Tüm fiyat farklarını indir' : 'Download all price differences'}
      </Button>
      {impact.uncertain_manual_count > 0 ? <Button variant="secondary" disabled={downloading} onClick={() => void download('manual-review')}>
        {tr ? 'İncelemeye ayrılan kayıtları indir' : 'Download records held for review'}
      </Button> : null}
    </div>
    {downloadFailed ? <p role="alert">{tr ? 'Dosya indirilemedi. Tekrar deneyin.' : 'The download could not start. Try again.'}</p> : null}
  </section>;
}
