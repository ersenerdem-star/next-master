import {SupplierReleaseDeltaPanel, productionDeltaAvailable} from './SupplierReleaseDeltaPanel';
import React,{useCallback,useEffect,useRef,useState} from 'react';
import {Button} from '../../presentation/components/common/Button';
import {supplierReleaseActionsClient,SupplierReleaseActionError} from '../../infrastructure/api/supplierReleaseActionsApi';
import {parseReleaseAudit} from '../../shared/supplierReleaseReview';
import {SUPPLIER_UPLOAD_CANCELLED} from '../../shared/supplierUploadProtocol';
import {actionScope,prepareDurableAction,publicationConfirmationKey,publishCommand,readDurableAction,reconcileDurableAction,recordActionFailure,
  releasePublicationReady,reviewCommand,updateDurableAction,type ActionKind,type DurableAction,type ReceiptStorage,
  type ReleaseActionEvidence,type ReviewReason} from '../../shared/supplierReleaseActions';

type Records={review:DurableAction|null;publish:DurableAction|null};
const unresolved=(r:DurableAction|null)=>Boolean(r&&['pending','unknown'].includes(r.phase));
export function releaseActionErrorMessage(code:string,tr:boolean) {
  if(code.includes('LEGACY_COMMERCIAL_FIELDS_UNSUPPORTED'))return tr?'Mevcut fiyatlarda bu motorun koruyamadığı ticari alanlar var. Yayın engellendi; bu alanlar korunacak şekilde uyumlu içe aktarma gerekiyor.':'Current prices contain commercial fields this engine cannot preserve. Publication is blocked until a compatible import preserves those fields.';
  if(code.includes('SOURCE_COMPATIBILITY_REQUIRED'))return tr?'Kaynak dosyanın desteklenmeyen ticari alanlar açısından kontrolü tamamlanmadı. Fiyat yayını bekletiliyor.':'The source file has not completed the check for unsupported commercial fields. Publication is on hold.';
  if(code==='ACTION_CANCEL_OUTCOME_UNKNOWN')return tr?'İptal sonucu doğrulanamadı. Yüklemenin durumunu görmek için güncel kontrolü alın.':'Cancellation could not be confirmed. Refresh the evidence to check the upload status.';
  if(code==='ACTION_ALREADY_PENDING')return tr?'Bu yükleme için bir işlem sürüyor. İşlem tamamlandığında güncel kontrolü alın.':'An action is in progress for this upload. Refresh the evidence when it finishes.';
  if(code==='ACTION_CANCEL_FAILED'||code==='ACTION_STATE_DENIED')return tr?'Yükleme iptal edilemedi. Güncel kontrolü alıp durumunu kontrol edin.':'The upload could not be cancelled. Refresh the evidence to check its status.';
  if(code.includes('NOT_ENABLED'))return tr?'İnceleme ve yayın işlemleri bu ortamda henüz etkin değil.':'Review and publication actions are not enabled in this environment.';
  if(code.includes('AUTH')||code.includes('ACTOR'))return tr?'Oturum değişti veya doğrulanamadı. Kendi hesabınızla giriş yapıp kontrolü yenileyin.':'Your session changed or could not be verified. Sign in and refresh the evidence.';
  if(code.includes('STORAGE'))return tr?'İşlem kimliği bu tarayıcıda güvenle saklanamıyor. Gönderim durduruldu; mevcut işlem kaydını silmeyin.':'This browser cannot safely retain the decision receipt. Submission is blocked; keep the existing receipt.';
  if(code.includes('STALE')||code.includes('CONFLICT')||code.includes('REVISION')||code.includes('MISMATCH'))return tr?'Kontrol sonucu veya aktif sürüm değişti. Güncel kontrolü alın ve kararı yeniden değerlendirin.':'The evidence or active version changed. Refresh the evidence and review your decision.';
  if(code==='ACTION_OUTCOME_UNKNOWN')return tr?'İsteğin sonucu henüz doğrulanamadı. Aynı işlem kimliğiyle sonucu kontrol edin.':'The request outcome is not yet verified. Check it using the same decision ID.';
  return tr?'İşlem doğrulanamadı. Kontrolü yenileyin; sonuç alınmadan yayın tamamlandı kabul etmeyin.':'The operation could not be verified. Refresh the evidence; publication is incomplete until a receipt is confirmed.';
}

type ViewProps={tr:boolean;evidence:ReleaseActionEvidence|null;records:Records;error:string|null;loading:boolean;busy:boolean;cancelling:boolean;
  confirmed:boolean;reason:ReviewReason;onConfirm:(checked:boolean)=>void;onReason:(reason:ReviewReason)=>void;
  onRefresh:()=>void;onReview:()=>void;onApproveOverlap:()=>void;onPublish:()=>void;onCancel:()=>void;onRetry:(kind:ActionKind)=>void;};
export function SupplierReleaseActionView(p:ViewProps) {
  const {tr,evidence:e,records}=p;
  const pending=unresolved(records.review)||unresolved(records.publish);
  const remotePending=Boolean(e&&[e.reviewOperation,e.publishOperation].some(op=>op&&['queued','running'].includes(op.status)));
  const cancelled=e?.status==='cancelled';
  const rejected=cancelled&&e?.errorCode==='REVIEW_REJECTED';
  const canCancel=e?.canCancel===true&&e.status==='validated'&&!e.isCurrent;
  const ready=releasePublicationReady(e)&&!pending&&!remotePending&&!p.cancelling&&!p.error;
  const awaitingConfirmation=ready&&!p.confirmed&&!p.busy&&!p.loading;
  const overlap=e?parseReleaseAudit(e.brandIdentityAudit,e.brandId):null;
  return <section className="list-stack" aria-label={tr?'İnceleme ve yayın':'Review and publication'} style={{borderTop:'1px solid var(--border-color, #d8e1ee)',paddingTop:16}}>
    <div className="toolbar toolbar--wrap"><strong>{tr?'İnceleme ve yayın':'Review and publication'}</strong>
      <Button variant="secondary" disabled={p.loading||p.busy} onClick={p.onRefresh}>{tr?'Güncel kontrolü al':'Refresh evidence'}</Button>
      {canCancel?<Button variant="secondary" disabled={p.busy||p.loading||pending||remotePending||Boolean(p.error)} onClick={p.onCancel}>
        {tr?'Yüklemeyi iptal et':'Cancel upload'}
      </Button>:null}
    </div>
    {p.loading?<span role="status">{tr?'Güncel durum doğrulanıyor…':'Verifying the current status…'}</span>:null}
    {p.error?<p role="alert" className="error-text">{releaseActionErrorMessage(p.error,tr)}</p>:null}
    {e?<>
      <strong>{e.supplier} · {e.brand}</strong>
      {e.sourceFileName?<p style={{overflowWrap:'anywhere'}}>{tr?'Yüklenen dosya':'Uploaded file'} <strong>{e.sourceFileName}</strong></p>:null}
      {p.cancelling?<span role="status">{tr?'Yükleme iptal ediliyor…':'Cancelling upload…'}</span>:null}
      {cancelled?<p role="status">{rejected
        ?(tr?'Dosya reddedildi ve yayınlanmadı.':'The file was rejected before publication.')
        :(tr?'Yükleme iptal edildi.':'The upload was cancelled.')}</p>:null}
      <span>{tr?'Dosya satırları':'Source rows'}: {e.totalRows.toLocaleString(tr?'tr-TR':'en-US')} · {tr?'Kabul':'Accepted'}: {e.acceptedRows.toLocaleString(tr?'tr-TR':'en-US')}</span>
      <span>{tr?'Çakışma':'Conflicts'}: {e.conflictRows.toLocaleString()} · {tr?'Reddedilen':'Rejected'}: {e.rejectedRows.toLocaleString()} · {tr?'Uyarı':'Warnings'}: {e.warningRows.toLocaleString()}</span>
      <span>{e.sourceVerified?(tr?'Dosya kaynağı doğrulandı.':'Source file verified.'):(tr?'Dosya kaynağı henüz doğrulanmadı.':'Source file has not been verified.')}</span>
      {!cancelled&&e.publicationBlocker?<p role="status">{releaseActionErrorMessage(e.publicationBlocker,tr)}</p>:null}
      {!cancelled&&e.overlapApprovalStale?<p role="alert">{tr?'Önceki marka örtüşmesi onayı güncelliğini yitirdi. “Güncel kontrolü al” düğmesine basın, ardından “Kontrolü tamamla” ile dosyayı yeniden değerlendirin. Örtüşme devam ederse yeni sonucu inceleyip yeniden onaylayın.':'The previous brand overlap approval is stale. Select “Refresh evidence”, then “Complete checks” to reassess the file. If the overlap remains, review the new result and approve it again.'}</p>:null}
      <span>{tr?'Bu yükleme motorundaki yayın':'Publication in this upload system'}: {e.currentPublicationVersion===null?(tr?'Önceki yayın kaydı yok; başka yöntemlerle yüklenmiş mevcut fiyatlar bulunabilir.':'No previous publication record; prices imported by other methods may still exist.'):`v${e.currentPublicationVersion}`}</span>
      {e.currentPublicationId?<details><summary>{tr?'Teknik ayrıntılar':'Technical details'}</summary><span className="operations-subtle">{e.currentPublicationId}</span></details>:null}
      {remotePending?<p role="status">{e.publishOperation&&['queued','running'].includes(e.publishOperation.status)
        ?(tr?'Fiyat yayını sürüyor. Sonuç otomatik kontrol ediliyor.':'Price publication is in progress. Its result is checked automatically.')
        :(tr?'Kontrol sürüyor. Sonuç otomatik kontrol ediliyor.':'Review is in progress. Its result is checked automatically.')}</p>:null}
      {!cancelled&&e.canReview?<div className="list-stack">
        <label>{tr?'İnceleme kararı':'Review decision'}<select value={p.reason} disabled={p.busy||pending||remotePending||Boolean(p.error)} onChange={event=>p.onReason(event.target.value as ReviewReason)}>
          <option value="comparison_repaired">{tr?'Marka ve dosya kontrolünü tamamla':'Complete brand and file checks'}</option>
          <option value="wrong_brand_file">{tr?'Yanlış marka dosyası — reddet':'Wrong brand file — reject'}</option>
          <option value="wrong_source_file">{tr?'Yanlış kaynak dosyası — reddet':'Wrong source file — reject'}</option>
        </select></label>
        <p>{tr?'Bu adım marka ve dosya doğrulamasını çalıştırır. Fiyat yayını için ayrıca onay gerekir.':'This step checks the brand and source file. Publication requires a separate confirmation.'}</p>
        <Button variant="secondary" disabled={p.busy||p.loading||pending||remotePending||Boolean(p.error)} onClick={p.onReview}>
          {p.reason==='comparison_repaired'?(tr?'Kontrolü tamamla':'Complete checks'):(tr?'Dosyayı reddet':'Reject source')}
        </Button>
      </div>:null}
      {!cancelled&&e.canApproveOverlap&&!e.overlapApprovalStale&&e.sourceSha256&&e.overlapMatchFingerprint&&e.overlapRowsFingerprint&&e.errorCode==='CROSS_BRAND_BULK_OVERLAP'?<div className="list-stack" role="group" aria-label={tr?'Marka örtüşmesi onayı':'Brand overlap approval'}>
        <strong>{tr?'Marka örtüşmesini onayla':'Approve brand overlap'}</strong>
        <p>{tr?`${e.supplier} / ${e.brand} dosyasında başka markalarla kod örtüşmesi bulundu. Kaynağı ve örtüşme ayrıntılarını kontrol ettiyseniz bu dosya için onay verebilirsiniz.`
          :`The ${e.supplier} / ${e.brand} file has product codes shared with other brands. After reviewing the source and overlap details, you can approve this file.`}</p>
        <p>{tr?'Bu onay yalnızca güncel dosya ve kontrol sonucu için geçerlidir; fiyatlar henüz yayınlanmaz.':'Approval applies only to the current file and evidence; prices will not yet be published.'}</p>
        {overlap?.brands.filter(b=>b.matches>0).map(b=><span key={b.id}>{b.name}: {b.matches.toLocaleString(tr?'tr-TR':'en-US')} {tr?'kod':'codes'} ({b.percent}%) {b.samples.length?`· ${b.samples.join(', ')}`:''}</span>)}
        <Button variant="secondary" disabled={p.busy||p.loading||pending||remotePending||Boolean(p.error)} onClick={p.onApproveOverlap}>
          {tr?'Bu dosyadaki marka örtüşmesini onayla':'Approve this file’s brand overlap'}
        </Button>
      </div>:null}
      {ready?<p role="status">{tr?'Güncel sunucu kontrolü yayına hazır olduğunu doğruladı.':'The current server check confirms that this release is ready to publish.'}</p>
        :!cancelled&&!e.isCurrent&&!e.publicationBlocker&&!p.cancelling?<p>{tr?'Yayın için temiz ve güncel kontrol sonucu gerekiyor.':'Publication requires clear, current evidence.'}</p>:null}
      {cancelled?null:e.isCurrent?<p role="status">{tr?'Bu sürüm şu anda aktif.':'This release is currently active.'}</p>
        :e.mode==='merge'?<p>{tr?'Fark bazlı yayın temiz ve güncel kontrol tamamlandığında açılır.':'Difference-based publication becomes available after the current checks pass.'}</p>:<>
        <p>{tr?`${e.supplier} / ${e.brand} kapsamındaki fiyat listesinin tamamı bu dosyanın ${e.totalRows.toLocaleString('tr-TR')} satırıyla değiştirilecek.`
          :`The complete price list for ${e.supplier} / ${e.brand} will be replaced by the ${e.totalRows.toLocaleString('en-US')} rows in this file.`}</p>
        <label style={{display:'flex',gap:8,alignItems:'flex-start'}}><input type="checkbox" checked={p.confirmed} disabled={!ready||p.busy||p.loading} onChange={event=>p.onConfirm(event.target.checked)}/>
          {tr?'Tedarikçiyi, markayı, satır sayısını ve yukarıdaki önceki sürümü kontrol ettim; kapsamın tamamının değiştirilmesini onaylıyorum.'
            :'I checked the supplier, brand, row count, and previous version above; I confirm replacement of this complete scope.'}</label>
        <Button className={`supplier-publish-button${awaitingConfirmation?' supplier-publish-button--awaiting-confirmation':''}`} disabled={!ready||!p.confirmed||p.busy||p.loading} onClick={p.onPublish}>
          {awaitingConfirmation?(tr?'Devam etmek için onay kutusunu işaretleyin':'Tick the confirmation box to continue'):(tr?'Onayla ve yayınla':'Confirm and publish')}
        </Button>
      </>}
    </>:null}
    {(['review','publish'] as const).map(kind=>{
      const r=records[kind];if(!r)return null;
      const label=kind==='review'?(tr?'İnceleme':'Review'):(tr?'Yayın':'Publication');
      const status=r.phase==='unknown'?(tr?'Sonuç bilinmiyor; aynı işlem korunuyor.':'Outcome unknown; the same decision is retained.')
        :r.phase==='pending'?(tr?'İşlem sonucu bekleniyor.':'Waiting for the operation result.')
        :r.phase==='failed'?releaseActionErrorMessage(r.errorCode||'ACTION_FAILED',tr)
        :r.receipt?.status==='published'?(tr?`Yayın tamamlandı: v${r.receipt.version}.`:`Publication completed: v${r.receipt.version}.`)
        :r.receipt?.status==='rechecked_clear'?(tr?'Yeniden kontrol temiz. Yayın ayrı onay bekliyor.':'Recheck cleared. Publication requires a separate confirmation.')
        :r.receipt?.status==='overlap_approved'?(tr?'Marka örtüşmesi onaylandı. Fiyat yayını için ayrı onay gerekiyor.':'Brand overlap approved. Price publication requires separate confirmation.')
        :r.receipt?.status==='rejected'?(tr?'Dosya reddedildi; yayınlanmadı.':'Source rejected; not published.')
        :(tr?'İnceleme gerekli; yayınlanmadı.':'Review required; not published.');
      return <div key={kind} role="status" className="list-stack"><strong>{label}: {status}</strong>
        <details><summary>{tr?'Teknik ayrıntılar':'Technical details'}</summary><span className="operations-subtle">{tr?'İşlem kimliği':'Decision ID'}: {r.command.decisionId}</span></details>
        {!cancelled&&unresolved(r)?<Button variant="secondary" disabled={p.busy||p.loading||!e||Boolean(p.error)} onClick={()=>p.onRetry(kind)}>
          {tr?'Aynı işlemin sonucunu kontrol et':'Check the same decision'}
        </Button>:null}
      </div>;
    })}
  </section>;
}

export function SupplierReleaseActionPanel({releaseId,tr,onChanged}:{releaseId:string;tr:boolean;onChanged?:()=>void}) {
  const [evidence,setEvidence]=useState<ReleaseActionEvidence|null>(null),[records,setRecords]=useState<Records>({review:null,publish:null});
  const [error,setError]=useState<string|null>(null),[loading,setLoading]=useState(false),[busy,setBusy]=useState(false);
  const [cancelling,setCancelling]=useState(false);
  const [confirmed,setConfirmed]=useState(false),[reason,setReason]=useState<ReviewReason>('comparison_repaired');
  const alive=useRef(true),serial=useRef(0),busyRef=useRef(false),evidenceRef=useRef<ReleaseActionEvidence|null>(null),onChangedRef=useRef(onChanged);
  onChangedRef.current=onChanged;
  const storage=()=>window.localStorage as ReceiptStorage;
  const load=useCallback(async()=>{
    const version=++serial.current;setLoading(true);
    try {
      const fresh=await supplierReleaseActionsClient.evidence(releaseId);
      if(!alive.current||version!==serial.current)return null;
      const scope=actionScope(fresh,window.location.origin),next:Records={review:null,publish:null};
      let changed=evidenceRef.current?.status!=='cancelled'&&fresh.status==='cancelled';
      for(const kind of ['review','publish'] as const) {
        const saved=readDurableAction(storage(),scope,kind);
        next[kind]=saved?reconcileDurableAction(storage(),saved,fresh):null;
        if(saved&&saved.phase!==next[kind]?.phase&&next[kind]?.phase==='completed')changed=true;
      }
      if(!evidenceRef.current||publicationConfirmationKey(evidenceRef.current)!==publicationConfirmationKey(fresh))setConfirmed(false);
      evidenceRef.current=fresh;setEvidence(fresh);setRecords(next);setError(null);
      if(changed)onChangedRef.current?.();
      return fresh;
    }catch(err) {
      if(alive.current&&version===serial.current){setEvidence(null);evidenceRef.current=null;setConfirmed(false);
        setError(err instanceof Error?err.message:'ACTION_EVIDENCE_UNAVAILABLE');}
      return null;
    }finally{if(alive.current&&version===serial.current)setLoading(false);}
  },[releaseId]);
  useEffect(()=>{alive.current=true;void load();return()=>{alive.current=false;++serial.current;};},[load]);
  const needsPolling=unresolved(records.review)||unresolved(records.publish)
    ||Boolean(evidence&&[evidence.reviewOperation,evidence.publishOperation].some(op=>op&&['queued','running'].includes(op.status)));
  useEffect(()=>{
    if(!needsPolling)return;
    const timer=window.setInterval(()=>{if(document.visibilityState==='visible'&&!busyRef.current)void load();},4000);
    return()=>window.clearInterval(timer);
  },[needsPolling,load]);

  async function send(r:DurableAction,retry:boolean) {
    try {
      const receipt=await supplierReleaseActionsClient.submit(r);
      updateDurableAction(storage(),r,{receipt});
      if(!['queued','running'].includes(receipt.status))onChangedRef.current?.();
    }catch(err) {
      const requestError=err instanceof SupplierReleaseActionError?err:null;
      recordActionFailure(storage(),r,{code:requestError?.code||'ACTION_OUTCOME_UNKNOWN',outcome:requestError?.outcome||'unknown'},retry);
    }
  }
  async function act(kind:ActionKind,retry=false,reviewReason:ReviewReason=reason) {
    if(busyRef.current||!evidenceRef.current)return;
    busyRef.current=true;setBusy(true);setError(null);
    try {
      const before=evidenceRef.current;
      const scope=actionScope(before,window.location.origin);
      const saved=readDurableAction(storage(),scope,kind);
      if(retry) {
        if(!saved||!unresolved(saved))throw new Error('ACTION_RECEIPT_STORAGE_INVALID');
        await send(saved,true); // Exact persisted command: never replace CAS fields from refreshed evidence.
      } else {
        if(unresolved(readDurableAction(storage(),scope,kind==='review'?'publish':'review')))throw new Error('ACTION_PENDING');
        const fresh=await load();if(!fresh)return;
        if(fresh.actorId!==scope.actorId||fresh.organizationId!==scope.organizationId)throw new Error('ACTION_ACTOR_CHANGED');
        if(publicationConfirmationKey(before)!==publicationConfirmationKey(fresh))throw new Error('ACTION_EVIDENCE_STALE');
        if(kind==='publish'&&(!confirmed||!releasePublicationReady(fresh)))throw new Error('ACTION_NOT_READY');
        if(kind==='review'&&!fresh.canReview)throw new Error('ACTION_NOT_READY');
        const command=kind==='review'?reviewCommand(fresh,reviewReason,crypto.randomUUID()):publishCommand(fresh,crypto.randomUUID());
        const durable=prepareDurableAction(storage(),scope,kind,command);
        await send(durable,durable.command.decisionId!==command.decisionId);
      }
      setConfirmed(false);
      await load();
    }catch(err){if(alive.current)setError(err instanceof Error?err.message:'ACTION_REQUEST_FAILED');}
    finally{busyRef.current=false;if(alive.current)setBusy(false);}
  }
  async function cancelUpload() {
    const before=evidenceRef.current;
    if(busyRef.current||loading||error||!before?.canCancel||before.status!=='validated'||before.isCurrent
      ||unresolved(records.review)||unresolved(records.publish)
      ||[before.reviewOperation,before.publishOperation].some(op=>op&&['queued','running'].includes(op.status)))return;
    const target=`${before.supplier} / ${before.brand}`;
    const file=before.sourceFileName;
    const message=tr
      ?(file?`"${file}" dosyasının ${target} yüklemesi iptal edilsin mi?`:`${target} için ${before.totalRows.toLocaleString('tr-TR')} satırlık yükleme iptal edilsin mi?`)
      :(file?`Cancel the upload of "${file}" to ${target}?`:`Cancel the ${before.totalRows.toLocaleString('en-US')}-row upload to ${target}?`);
    if(!window.confirm(message))return;

    busyRef.current=true;
    setBusy(true);
    setCancelling(true);
    setConfirmed(false);
    setError(null);
    try {
      const receipt=await supplierReleaseActionsClient.cancel(actionScope(before,window.location.origin),before.reviewRevision);
      if(alive.current){
        const cancelled={...before,status:receipt.status,errorCode:SUPPLIER_UPLOAD_CANCELLED,canCancel:false,canReview:false,canPublish:false};
        evidenceRef.current=cancelled;
        setEvidence(cancelled);
      }
      onChangedRef.current?.();
    }catch(err){
      if(!alive.current)return;
      const fresh=await load();
      if(alive.current&&fresh?.status!=='cancelled'){
        setError(err instanceof SupplierReleaseActionError
          ?(err.outcome==='unknown'?'ACTION_CANCEL_OUTCOME_UNKNOWN':err.code)
          :'ACTION_CANCEL_FAILED');
      }
    }finally{
      busyRef.current=false;
      if(alive.current){setBusy(false);setCancelling(false);}
    }
  }
  if(evidence?.mode==='merge'&&productionDeltaAvailable()&&evidence.status==='validated'&&!evidence.canReview&&!evidence.canApproveOverlap
      &&evidence.errorCode!=='CROSS_BRAND_BULK_OVERLAP'&&!evidence.overlapApprovalStale) {
    return <SupplierReleaseDeltaPanel releaseId={releaseId} tr={tr} manualReviewPending={false} onChanged={onChanged}/>;
  }
  return <SupplierReleaseActionView tr={tr} evidence={evidence} records={records} error={error} loading={loading} busy={busy} cancelling={cancelling}
    confirmed={confirmed} reason={reason} onConfirm={setConfirmed} onReason={setReason} onRefresh={()=>void load()}
    onReview={()=>void act('review')} onApproveOverlap={()=>void act('review',false,'cross_brand_overlap_accepted')} onPublish={()=>void act('publish')} onCancel={()=>void cancelUpload()} onRetry={kind=>void act(kind,true)}/>;
}
