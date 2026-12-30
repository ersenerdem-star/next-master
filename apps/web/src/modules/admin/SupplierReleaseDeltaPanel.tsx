import React, {useRef, useState} from 'react';
import {supabaseClient} from '../../infrastructure/api/supabaseClient';
import {Button} from '../../presentation/components/common/Button';

type MissingRow = {code:string; price:number};
type Preview = {
  baselineId:string|null; previousPublicationId:string|null; reviewRevision:number;
  added:number; changed:number; missing:number; unchanged:number; currencyConflicts:number;
  preserveMissing:boolean; published:boolean; missingRows:MissingRow[];
};
type Decision = {
  input_candidate:string; input_decision:string; input_action:'approve_removals'|'publish';
  input_baseline:string|null; input_previous_publication:string|null; input_revision:number;
  input_missing_count:number; input_approval:string|null;
};

export function productionDeltaAvailable() {
  return import.meta.env.VITE_NM_PRODUCTION_TARGET === 'zjgueqijumzlfioihnkt' &&
    import.meta.env.VITE_SUPABASE_URL === 'https://zjgueqijumzlfioihnkt.supabase.co' &&
    typeof window !== 'undefined' && window.location.origin === 'https://portal.next-master.com';
}

export function SupplierReleaseDeltaPanel({releaseId,tr,manualReviewPending,onChanged}:{
  releaseId:string; tr:boolean; manualReviewPending:boolean; onChanged?:()=>void;
}) {
  const [preview,setPreview]=useState<Preview|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [approval,setApproval]=useState<string|null>(null);
  const [confirmRemoval,setConfirmRemoval]=useState(false);
  const [includeRemoval,setIncludeRemoval]=useState(false);
  const [confirmPublish,setConfirmPublish]=useState(false);
  const [hasMore,setHasMore]=useState(false);
  const pending=useRef<Decision|null>(null);
  const [retry,setRetry]=useState(false);
  const number=(value:number)=>value.toLocaleString(tr?'tr-TR':'en-US');

  async function load(after:string|null=null) {
    setBusy(true);
    setError('');
    if (!after) {
      setPreview(null);
      setApproval(null);
      setConfirmRemoval(false);
      setIncludeRemoval(false);
      setConfirmPublish(false);
    }
    try {
      const {data,error:rpcError}=await supabaseClient.rpc('preview_supplier_price_delta_production',{
        input_candidate:releaseId,input_missing_after:after,
      });
      if(rpcError) {
        setError(rpcError.message.includes('BASELINE_NOT_VERIFIED')
          ? (tr?'Doğrulanmış karşılaştırma listesi gerekiyor.':'A verified comparison list is required.')
          : (tr?'Farklar doğrulanamadı.':'The differences could not be verified.'));
        return;
      }
      const fresh=data as Preview;
      if(!fresh||!Array.isArray(fresh.missingRows)) throw Error('Invalid preview');
      if(after&&preview&&(fresh.baselineId!==preview.baselineId||
        fresh.previousPublicationId!==preview.previousPublicationId||fresh.reviewRevision!==preview.reviewRevision)) {
        setPreview(null);
        setApproval(null);
        setConfirmPublish(false);
        setError(tr?'Referans liste değişti. Farkları yeniden yükleyin.':'The reference list changed. Reload the differences.');
        return;
      }
      setHasMore(fresh.missingRows.length===100);
      setPreview(after&&preview?{...fresh,missingRows:[...preview.missingRows,...fresh.missingRows]}:fresh);
    } catch {
      setError(tr?'Farklar doğrulanamadı.':'The differences could not be verified.');
    } finally {
      setBusy(false);
    }
  }

  async function submit(action:'approve_removals'|'publish') {
    if(busy||!preview||preview.published||manualReviewPending)return;
    if(!pending.current) {
      pending.current={
        input_candidate:releaseId,input_decision:crypto.randomUUID(),input_action:action,
        input_baseline:preview.baselineId,input_previous_publication:preview.previousPublicationId,
        input_revision:preview.reviewRevision,input_missing_count:preview.missing,
        input_approval:action==='publish'&&includeRemoval?approval:null,
      };
    }
    const command=pending.current;
    setBusy(true);
    setError('');
    try {
      const {data,error:rpcError}=await supabaseClient.rpc('decide_supplier_price_delta_production',command);
      if(rpcError) {
        if(rpcError.code==='P0001') {
          pending.current=null;
          setRetry(false);
          setConfirmRemoval(false);
          setConfirmPublish(false);
          setError(rpcError.message.includes('IDENTITY')
            ? (tr?'Marka örtüşmesi incelemesi gerekiyor.':'Brand overlap needs review.')
            : (tr?'Karar uygulanmadı. Güncel farkları ve onayları kontrol edin.':'The decision was not applied. Check the current differences and approvals.'));
        } else {
          setRetry(true);
          setError(tr?'Sonuç henüz doğrulanamadı. Aynı kararı kontrol edin.':'The outcome is unconfirmed. Check the same decision.');
        }
        return;
      }
      if(data?.decisionId===command.input_decision&&data.status==='queued'&&data.published===false&&command.input_action==='publish') {
        setRetry(true);
        setError(tr?'Yayın arka planda işleniyor. Aynı kararı kontrol edin.':'Publication is running in the background. Check the same decision.');
        return;
      }
      if(!data||data.decisionId!==command.input_decision||data.published!==(command.input_action==='publish')) throw Error('Invalid receipt');
      pending.current=null;
      setRetry(false);
      if(command.input_action==='approve_removals') {
        setApproval(data.decisionId);
        setConfirmRemoval(false);
      } else {
        setPreview({...preview,published:true});
        setConfirmPublish(false);
        onChanged?.();
      }
    } catch {
      setRetry(true);
      setError(tr?'Sonuç henüz doğrulanamadı. Aynı kararı kontrol edin.':'The outcome is unconfirmed. Check the same decision.');
    } finally {
      setBusy(false);
    }
  }

  const canRemove=Boolean(preview&&!preview.preserveMissing&&preview.missing>0&&!manualReviewPending);
  return <section className="list-stack" aria-label={tr?'Fark bazlı yayın':'Difference-based publication'}>
    <div className="toolbar toolbar--wrap">
      <strong>{tr?'Fark bazlı yayın':'Difference-based publication'}</strong>
      <Button variant="secondary" disabled={busy||retry} onClick={()=>void load()}>{tr?'Farkları yükle':'Load differences'}</Button>
    </div>
    {error?<p role="alert">{error}</p>:null}
    {retry&&pending.current?<Button variant="secondary" disabled={busy} onClick={()=>void submit(pending.current!.input_action)}>{tr?'Aynı kararı kontrol et':'Check the same decision'}</Button>:null}
    {preview?.published?<p role="status">{tr?'Onaylanan fiyat farkları yayınlandı.':'Approved price differences are published.'}</p>:null}
    {preview&&!preview.published?<>
      <p>{tr?'Yeni':'Added'} {number(preview.added)} · {tr?'Fiyatı değişen':'Price changes'} {number(preview.changed)} · {tr?'Dosyada görünmeyen':'Missing from file'} {number(preview.missing)} · {tr?'Fiyatı aynı':'Same price'} {number(preview.unchanged)}</p>
      {preview.currencyConflicts>0?<p role="alert">{tr?'Para birimi uyuşmazlığı yayın işlemini durduruyor.':'A currency mismatch blocks publication.'}</p>:null}
      {manualReviewPending?<p>{tr?'Önce manuel fiyat incelemesini onaylayın.':'Approve the manual price review first.'}</p>:null}
      {preview.missing>0?<details>
        <summary>{tr?'Dosyada görünmeyen parçalar':'Parts missing from the file'}</summary>
        <ul>{preview.missingRows.map(row=><li key={row.code}>{row.code} · {row.price.toLocaleString(tr?'tr-TR':'en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}</li>)}</ul>
        {hasMore?<Button variant="secondary" disabled={busy||retry} onClick={()=>void load(preview.missingRows.at(-1)?.code??null)}>{tr?'Sonraki parçalar':'More parts'}</Button>:null}
      </details>:null}
      {preview.preserveMissing?<p role="status">{tr?'Bu listedeki eksik parçalar korunacak.':'Missing parts are protected for this list.'}</p>:null}
      {canRemove&&!approval?<div className="list-stack">
        <label><input type="checkbox" checked={confirmRemoval} disabled={busy||retry} onChange={event=>setConfirmRemoval(event.target.checked)}/>
          {tr?'Tedarikçiden kapsamın tam olduğunu doğruladım ve dosyada görünmeyen parçaların çıkarılmasını onaylıyorum.':
            'I verified the complete scope with the supplier and approve removal of the missing parts.'}</label>
        <Button variant="secondary" disabled={!confirmRemoval||busy||retry} onClick={()=>void submit('approve_removals')}>
          {tr?'Çıkarma kararını ayrı onayla':'Approve removals separately'}</Button>
      </div>:null}
      {approval&&canRemove?<label><input type="checkbox" checked={includeRemoval} disabled={busy||retry} onChange={event=>{setIncludeRemoval(event.target.checked);setConfirmPublish(false);}}/>
        {tr?'Ayrı onaylanan çıkarmaları da uygula.':'Include separately approved removals.'}</label>:null}
      <label><input type="checkbox" checked={confirmPublish} disabled={busy||retry||manualReviewPending} onChange={event=>setConfirmPublish(event.target.checked)}/>
        {tr?'Bu fiyat farklarının uygulanmasını onaylıyorum.':'I approve applying these price differences.'}</label>
      <Button disabled={!confirmPublish||busy||retry||manualReviewPending||preview.currencyConflicts>0||(preview.added+preview.changed===0&&!includeRemoval)}
        onClick={()=>void submit('publish')}>{tr?'Onayla ve yayınla':'Confirm and publish'}</Button>
    </>:null}
  </section>;
}
