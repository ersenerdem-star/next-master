import {useState} from 'react';
import {downloadSupplierReleaseImpact, type SupplierReleaseImpact} from '../../infrastructure/api/supplierReleaseImpactApi';
import {Button} from '../../presentation/components/common/Button';

export function SupplierReleaseImpactPanel({impact, tr}: {impact: SupplierReleaseImpact; tr: boolean}) {
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const locale = tr ? 'tr-TR' : 'en-US';
  const heading = tr ? 'Fiyat farkları' : 'Price differences';
  const price = (value: string | null) => value === null ? '—' : Number(value).toLocaleString(locale, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const labels = tr
    ? {added: 'Eklenen', removed: 'Adayda bulunmayan', increased: 'Fiyatı artan', decreased: 'Fiyatı düşen'}
    : {added: 'Added', removed: 'Missing from candidate', increased: 'Price increases', decreased: 'Price decreases'};
  const counts = {added: impact.added_count, removed: impact.removed_count, increased: impact.increased_count, decreased: impact.decreased_count};
  async function download(kind: 'differences' | 'manual-review') {
    setDownloadFailed(false);
    setDownloading(true);
    try { await downloadSupplierReleaseImpact(impact.release_id, kind); }
    catch { setDownloadFailed(true); }
    finally { setDownloading(false); }
  }

  return <section className="list-stack" aria-label={heading}>
    <h3>{heading}</h3>
    <p>{impact.baseline_kind === 'legacy'
      ? (tr ? 'Karşılaştırma üretimdeki eski Romany fiyat kayıtlarına göre hazırlandı.' : 'Compared with the existing legacy Romany prices in production.')
      : (tr ? 'Karşılaştırma üretimdeki onaylı Romany listesine göre hazırlandı.' : 'Compared with the approved Romany list in production.')}
      {' '}{new Date(impact.compared_on).toLocaleDateString(locale, {dateStyle: 'medium', timeZone: 'UTC'})}
    </p>
    <div className="toolbar toolbar--wrap">
      {Object.entries(counts).map(([key, count]) =>
        <span key={key}>{labels[key as keyof typeof labels]} <strong>{count.toLocaleString(locale)}</strong></span>)}
      <span>{tr ? 'Boş veya sıfır fiyat' : 'Blank or zero prices'} <strong>{impact.excluded_count.toLocaleString(locale)}</strong></span>
    </div>
    <h3>{tr ? 'Manuel fiyat incelemesi' : 'Manual price review'}</h3>
    {impact.uncertain_manual_count > 0 ? <p role="status">{tr
      ? `${impact.uncertain_manual_count.toLocaleString(locale)} eski kaydın fiyatı değişiyor veya parça aday dosyada bulunmuyor. Bu kayıtlarda manuel giriş ile eski toplu yükleme ayırt edilemiyor. Kayıtlar kaynak incelemesine ayrıldı ve yayın bekletiliyor.`
      : `${impact.uncertain_manual_count.toLocaleString(locale)} existing prices changed or their parts are absent from the candidate. Their records do not identify manual entries separately from past bulk uploads. They are held for source review and publication is blocked.`}</p>
      : <p>{tr ? 'Bu tedarikçi ve marka kapsamında etkin eski fiyat kaydı bulunmadı.' : 'No active legacy price records were found for this supplier and brand.'}</p>}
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
