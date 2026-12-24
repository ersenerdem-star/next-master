import React, {useState} from 'react';
import {Button} from '../../presentation/components/common/Button';

export function SupplierPriceChangeDownloads({releaseId, tr}: {releaseId: string; tr: boolean}) {
  const [preparing, setPreparing] = useState(false);
  const [failed, setFailed] = useState(false);

  async function download(kind: 'changed' | 'added') {
    setFailed(false);
    setPreparing(true);
    try {
      const {downloadExportJob, startSupplierPriceChangeExport, waitForExportJob} = await import('../../infrastructure/api/exportJobsApi');
      const job = await waitForExportJob(await startSupplierPriceChangeExport(releaseId, kind));
      await downloadExportJob(job.id);
    } catch {
      setFailed(true);
    } finally {
      setPreparing(false);
    }
  }

  return <div className="list-stack">
    <Button variant="secondary" disabled={preparing} onClick={() => void download('changed')}>
      {tr ? 'Fiyatı değişenleri indir' : 'Download price changes'}
    </Button>
    <Button variant="secondary" disabled={preparing} onClick={() => void download('added')}>
      {tr ? 'Yeni eklenenleri indir' : 'Download new products'}
    </Button>
    {preparing && <span role="status">{tr ? 'Excel dosyası hazırlanıyor…' : 'Preparing Excel file…'}</span>}
    {failed && <span role="alert">{tr ? 'Dosya indirilemedi. Tekrar deneyin.' : 'Download failed. Try again.'}</span>}
  </div>;
}
