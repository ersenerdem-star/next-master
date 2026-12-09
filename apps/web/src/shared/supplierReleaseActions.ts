export type ReviewAction = 'recheck' | 'reject' | 'approve_overlap';
export type ReviewReason = 'comparison_repaired' | 'wrong_brand_file' | 'wrong_source_file' | 'cross_brand_overlap_accepted';
export type ReviewCommand = {
  releaseId:string; decisionId:string; action:ReviewAction; reason:ReviewReason;
  expectedRevision:number; expectedStatus:string; expectedError:string|null; expectedAudit:Record<string,unknown>|null;
  expectedSourceSha256?:string; expectedMatchSha256?:string; expectedRowsSha256?:string; expectedPreviousPublicationId?:string|null;
};
export type PublishCommand = {releaseId:string; decisionId:string; expectedReviewRevision:number; expectedPreviousPublicationId:string|null};
export type CancelCommand = {releaseId:string; expectedReviewRevision:number};
export type ActionKind = 'review' | 'publish';
export type ActionReceipt = {
  releaseId:string; decisionId:string; status:'queued'|'running'|'rechecked_clear'|'overlap_approved'|'review_required'|'rejected'|'published'|'failed';
  published:boolean; replayed:boolean; action?:ReviewAction|'publish'; reviewRevision?:number;
  publicationId?:string; version?:number; expectedPreviousPublicationId?:string|null; isCurrent?:boolean; errorCode?:string|null;
};
export type ReleaseOperation = {
  decisionId:string; status:'queued'|'running'|'completed'|'failed'; receipt:ActionReceipt|null; errorCode:string|null;
};
export type ReleaseActionEvidence = {
  actorId:string; organizationId:string; releaseId:string; supplierId:string; brandId:string; supplier:string; brand:string;
  mode:string; status:string; reviewRevision:number; errorCode:string|null; brandIdentityAudit:Record<string,unknown>|null;
  totalRows:number; processedRows:number; acceptedRows:number; rejectedRows:number; warningRows:number; conflictRows:number;
  sourceVerified:boolean; currentPublicationId:string|null; currentReleaseId:string|null; currentPublicationVersion:number|null;
  isCurrent:boolean; canReview:boolean; canPublish:boolean; reviewOperation:ReleaseOperation|null; publishOperation:ReleaseOperation|null;
  canCancel?:boolean; sourceFileName?:string|null;
  publicationBlocker?:'SOURCE_COMPATIBILITY_REQUIRED'|'LEGACY_COMMERCIAL_FIELDS_UNSUPPORTED'|null;
  canApproveOverlap?:boolean; overlapApproved?:boolean; overlapApprovalStale?:boolean; sourceSha256?:string|null; overlapMatchFingerprint?:string|null; overlapRowsFingerprint?:string|null;
};
export type ActionScope = {origin:string; actorId:string; organizationId:string; releaseId:string};
export type DurableAction = {
  schema:1; kind:ActionKind; scope:ActionScope; command:ReviewCommand|PublishCommand;
  phase:'pending'|'unknown'|'completed'|'failed'; receipt:ActionReceipt|null; errorCode:string|null;
};
export type ReceiptStorage = Pick<Storage,'getItem'|'setItem'|'removeItem'>;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const record=(v:unknown):Record<string,unknown>|null=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:null;
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const uuid=(v:unknown):v is string=>typeof v==='string'&&UUID.test(v);
const nullableUuid=(v:unknown)=>v===null||uuid(v);
const code=(v:unknown)=>v===null||typeof v==='string'&&/^[A-Z][A-Z0-9_]{0,159}$/.test(v);
const audit=(v:unknown)=>v===null||record(v)!==null&&new TextEncoder().encode(JSON.stringify(v)).byteLength<=16384;
const clone=<T,>(v:T):T=>JSON.parse(JSON.stringify(v));

export function releaseActionsTargetEnabled(config:{enabled?:string;productionEnabled?:string;productionTarget?:string;supabaseUrl?:string;origin?:string}) {
  if(config.enabled!=='true')return false;
  if(config.supabaseUrl==='https://kaxsqafdevabkxofwdod.supabase.co')return config.origin==='https://next-master-v3-staging-20261006.netlify.app'
    &&!config.productionTarget&&config.productionEnabled!=='1';
  return config.supabaseUrl==='https://zjgueqijumzlfioihnkt.supabase.co'&&config.origin==='https://portal.next-master.com'
    &&config.productionTarget==='zjgueqijumzlfioihnkt'&&config.productionEnabled==='1';
}

export function parseActionReceipt(value:unknown, releaseId:string, decisionId:string):ActionReceipt {
  const r=record(value);
  if(!r||r.releaseId!==releaseId||r.decisionId!==decisionId||typeof r.published!=='boolean'||typeof r.replayed!=='boolean'
    ||!['queued','running','rechecked_clear','overlap_approved','review_required','rejected','published','failed'].includes(String(r.status)))throw new Error('ACTION_RECEIPT_INVALID');
  if(r.status==='published'&&(!r.published||!uuid(r.publicationId)||!count(r.version)||r.version<1||!count(r.reviewRevision)
    ||!nullableUuid(r.expectedPreviousPublicationId)||typeof r.isCurrent!=='boolean'))throw new Error('ACTION_RECEIPT_INVALID');
  if(r.status!=='published'&&r.published!==false)throw new Error('ACTION_RECEIPT_INVALID');
  if(r.reviewRevision!==undefined&&!count(r.reviewRevision)||r.errorCode!==undefined&&!code(r.errorCode))throw new Error('ACTION_RECEIPT_INVALID');
  if(r.action!==undefined&&!['recheck','reject','approve_overlap','publish'].includes(String(r.action)))throw new Error('ACTION_RECEIPT_INVALID');
  if(['queued','running'].includes(String(r.status))&&!['recheck','reject','approve_overlap','publish'].includes(String(r.action)))throw new Error('ACTION_RECEIPT_INVALID');
  if(r.status==='overlap_approved'&&(!count(r.reviewRevision)||r.action!=='approve_overlap'))throw new Error('ACTION_RECEIPT_INVALID');
  if(['rechecked_clear','rejected'].includes(String(r.status))&&(!count(r.reviewRevision)||!['recheck','reject'].includes(String(r.action))))throw new Error('ACTION_RECEIPT_INVALID');
  if(r.status==='failed'&&typeof r.errorCode!=='string')throw new Error('ACTION_RECEIPT_INVALID');
  // Persist only the decision receipt; never copy arbitrary server fields.
  const result:ActionReceipt={releaseId,decisionId,status:r.status as ActionReceipt['status'],published:r.published,replayed:r.replayed};
  for(const key of ['action','reviewRevision','publicationId','version','expectedPreviousPublicationId','isCurrent','errorCode'] as const)
    if(r[key]!==undefined)(result as unknown as Record<string,unknown>)[key]=r[key];
  return result;
}

function parseOperation(v:unknown,releaseId:string):ReleaseOperation|null {
  if(v===null)return null;
  const r=record(v);
  if(!r||!uuid(r.decisionId)||!['queued','running','completed','failed'].includes(String(r.status))||!code(r.errorCode))throw new Error('ACTION_EVIDENCE_INVALID');
  const receipt=r.receipt===null?null:parseActionReceipt(r.receipt,releaseId,r.decisionId);
  if(r.status==='completed'&&(!receipt||['queued','running','failed'].includes(receipt.status)))throw new Error('ACTION_EVIDENCE_INVALID');
  if(r.status==='failed'&&typeof r.errorCode!=='string')throw new Error('ACTION_EVIDENCE_INVALID');
  return {decisionId:r.decisionId,status:r.status as ReleaseOperation['status'],receipt,errorCode:r.errorCode as string|null};
}

export function parseReleaseActionEvidence(value:unknown,releaseId:string):ReleaseActionEvidence {
  const e=record(value);
  if(!e||e.releaseId!==releaseId||![e.actorId,e.organizationId,e.releaseId,e.supplierId,e.brandId].every(uuid)
    ||![e.supplier,e.brand,e.status,e.mode].every(v=>typeof v==='string'&&v.length>0&&v.length<=240)
    ||!['sourceVerified','isCurrent','canReview','canPublish'].every(k=>typeof e[k]==='boolean')
    ||!['reviewRevision','totalRows','processedRows','acceptedRows','rejectedRows','warningRows','conflictRows'].every(k=>count(e[k]))
    ||!code(e.errorCode)||!audit(e.brandIdentityAudit)||!nullableUuid(e.currentPublicationId)||!nullableUuid(e.currentReleaseId)
    ||!(e.currentPublicationVersion===null||count(e.currentPublicationVersion)))throw new Error('ACTION_EVIDENCE_INVALID');
  const sourceFileName=e.sourceFileName??null;
  if(sourceFileName!==null&&(typeof sourceFileName!=='string'||sourceFileName.length<1||sourceFileName.length>512||/[\/\\\x00-\x1f\x7f]/.test(sourceFileName))
    ||e.canCancel!==undefined&&typeof e.canCancel!=='boolean'
    ||e.canCancel===true&&(e.status!=='validated'||e.isCurrent!==false))throw new Error('ACTION_EVIDENCE_INVALID');
  const publicationBlocker=e.publicationBlocker??null;
  if((e.canApproveOverlap!==undefined&&typeof e.canApproveOverlap!=='boolean')||(e.overlapApproved!==undefined&&typeof e.overlapApproved!=='boolean')
    ||(e.overlapApprovalStale!==undefined&&typeof e.overlapApprovalStale!=='boolean')
    ||[e.sourceSha256,e.overlapMatchFingerprint,e.overlapRowsFingerprint].some(v=>v!==undefined&&v!==null&&(typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))))throw new Error('ACTION_EVIDENCE_INVALID');
  if(e.canApproveOverlap===true&&(!e.canReview||e.errorCode!=='CROSS_BRAND_BULK_OVERLAP'||!e.sourceSha256||!e.overlapMatchFingerprint||!e.overlapRowsFingerprint))throw new Error('ACTION_EVIDENCE_INVALID');
  if(publicationBlocker!==null&&(typeof publicationBlocker!=='string'||!['SOURCE_COMPATIBILITY_REQUIRED','LEGACY_COMMERCIAL_FIELDS_UNSUPPORTED'].includes(publicationBlocker))
    ||publicationBlocker!==null&&e.canPublish!==false)throw new Error('ACTION_EVIDENCE_INVALID');
  return {...clone(e),sourceFileName,canCancel:e.canCancel===true,publicationBlocker,reviewOperation:parseOperation(e.reviewOperation,releaseId),publishOperation:parseOperation(e.publishOperation,releaseId)} as ReleaseActionEvidence;
}

export function releasePublicationReady(e:ReleaseActionEvidence|null) {
  return Boolean(e&&e.canPublish===true&&!e.publicationBlocker&&!e.overlapApprovalStale&&e.sourceVerified===true&&e.status==='validated'&&e.mode==='replace'
    &&e.errorCode===null&&e.totalRows>0&&e.processedRows===e.totalRows&&e.acceptedRows===e.totalRows&&e.rejectedRows===0&&e.conflictRows===0
    &&e.brandIdentityAudit?.checked===true&&e.brandIdentityAudit?.review_required===false
    &&![e.reviewOperation,e.publishOperation].some(op=>op&&['queued','running'].includes(op.status)));
}
export function publicationConfirmationKey(e:ReleaseActionEvidence) {
  return JSON.stringify([e.actorId,e.organizationId,e.releaseId,e.supplierId,e.brandId,e.supplier,e.brand,e.mode,e.totalRows,
    e.reviewRevision,e.status,e.errorCode,e.brandIdentityAudit,e.currentPublicationId,e.currentPublicationVersion,e.canPublish,e.sourceVerified,e.publicationBlocker??null,
    e.canApproveOverlap??false,e.overlapApproved??false,e.overlapApprovalStale??false,e.sourceSha256??null,e.overlapMatchFingerprint??null,e.overlapRowsFingerprint??null,e.sourceFileName??null]);
}
export function actionScope(e:ReleaseActionEvidence,origin:string):ActionScope {
  if(!['https://portal.next-master.com','https://next-master-v3-staging-20261006.netlify.app'].includes(origin))throw new Error('ACTION_SCOPE_INVALID');
  return {origin,actorId:e.actorId,organizationId:e.organizationId,releaseId:e.releaseId};
}
function receiptKey(scope:ActionScope,kind:ActionKind) {
  return `nm:supplier-release-action:v1:${encodeURIComponent(scope.origin)}:${scope.organizationId}:${scope.actorId}:${scope.releaseId}:${kind}`;
}
function validCommand(v:unknown,kind:ActionKind,releaseId:string):v is ReviewCommand|PublishCommand {
  const r=record(v);if(!r||r.releaseId!==releaseId||!uuid(r.decisionId))return false;
  const keys=kind==='publish'?['releaseId','decisionId','expectedReviewRevision','expectedPreviousPublicationId']
    :['releaseId','decisionId','action','reason','expectedRevision','expectedStatus','expectedError','expectedAudit',...(r.action==='approve_overlap'?['expectedSourceSha256','expectedMatchSha256','expectedRowsSha256','expectedPreviousPublicationId']:[])];
  if(Object.keys(r).length!==keys.length||Object.keys(r).some(k=>!keys.includes(k)))return false;
  if(kind==='publish')return count(r.expectedReviewRevision)&&nullableUuid(r.expectedPreviousPublicationId);
  return count(r.expectedRevision)&&typeof r.expectedStatus==='string'&&r.expectedStatus.length<=80&&code(r.expectedError)&&audit(r.expectedAudit)
    &&(r.action==='recheck'&&r.reason==='comparison_repaired'||r.action==='reject'&&['wrong_brand_file','wrong_source_file'].includes(String(r.reason))
      ||r.action==='approve_overlap'&&r.reason==='cross_brand_overlap_accepted'&&[r.expectedSourceSha256,r.expectedMatchSha256,r.expectedRowsSha256].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))&&nullableUuid(r.expectedPreviousPublicationId));
}
export function readDurableAction(storage:ReceiptStorage,scope:ActionScope,kind:ActionKind):DurableAction|null {
  const raw=storage.getItem(receiptKey(scope,kind));if(raw===null)return null;
  let r:Record<string,unknown>|null=null;try{r=record(JSON.parse(raw));}catch{throw new Error('ACTION_RECEIPT_STORAGE_INVALID');}
  if(raw.length>40000||!r||r.schema!==1||r.kind!==kind||JSON.stringify(r.scope)!==JSON.stringify(scope)
    ||!validCommand(r.command,kind,scope.releaseId)||!['pending','unknown','completed','failed'].includes(String(r.phase))||!code(r.errorCode))throw new Error('ACTION_RECEIPT_STORAGE_INVALID');
  const receipt=r.receipt===null?null:parseActionReceipt(r.receipt,scope.releaseId,r.command.decisionId);
  return {schema:1,kind,scope,command:clone(r.command),phase:r.phase as DurableAction['phase'],receipt,errorCode:r.errorCode as string|null};
}
export function saveDurableAction(storage:ReceiptStorage,r:DurableAction) {
  const raw=JSON.stringify(r);if(raw.length>40000)throw new Error('ACTION_RECEIPT_STORAGE_UNAVAILABLE');
  storage.setItem(receiptKey(r.scope,r.kind),raw);
  if(storage.getItem(receiptKey(r.scope,r.kind))!==raw)throw new Error('ACTION_RECEIPT_STORAGE_UNAVAILABLE');
  return r;
}
export function prepareDurableAction(storage:ReceiptStorage,scope:ActionScope,kind:ActionKind,command:ReviewCommand|PublishCommand) {
  if(!validCommand(command,kind,scope.releaseId))throw new Error('ACTION_COMMAND_INVALID');
  const existing=readDurableAction(storage,scope,kind);
  if(existing&&['pending','unknown'].includes(existing.phase))return existing;
  return saveDurableAction(storage,{schema:1,scope,kind,command:clone(command),phase:'pending',receipt:null,errorCode:null});
}
export function updateDurableAction(storage:ReceiptStorage,r:DurableAction,result:{receipt?:ActionReceipt;errorCode?:string;unknown?:boolean}):DurableAction {
  const receipt=result.receipt?parseActionReceipt(result.receipt,r.scope.releaseId,r.command.decisionId):null;
  return saveDurableAction(storage,{...r,receipt,errorCode:result.errorCode||receipt?.errorCode||null,
    phase:receipt?(receipt.status==='failed'?'failed':['queued','running'].includes(receipt.status)?'pending':'completed'):result.unknown?'unknown':'failed'});
}
// These acceptance denials occur only after the server looked up the exact
// immutable decision, or describe a terminal queue receipt. Auth/gate rejection
// of a retry cannot establish the outcome of an earlier uncertain submission.
const DECISION_SETTLED_FAILURES=new Set(['ACTION_STALE_EVIDENCE','ACTION_STALE_POINTER','ACTION_STATE_DENIED',
  'ACTION_SOURCE_REQUIRED','ACTION_SCOPE_DENIED','ACTION_ALREADY_PENDING',
  'ACTION_EXECUTION_FAILED','ACTION_EXECUTION_TIMEOUT','ACTION_RETRY_EXHAUSTED']);
export function recordActionFailure(storage:ReceiptStorage,r:DurableAction,error:{code:string;outcome:'unknown'|'not_submitted'},retry:boolean) {
  return updateDurableAction(storage,r,{errorCode:error.code,
    unknown:error.outcome==='unknown'||retry&&!DECISION_SETTLED_FAILURES.has(error.code)});
}
export function reconcileDurableAction(storage:ReceiptStorage,r:DurableAction,e:ReleaseActionEvidence):DurableAction {
  if(e.actorId!==r.scope.actorId||e.organizationId!==r.scope.organizationId||e.releaseId!==r.scope.releaseId)throw new Error('ACTION_ACTOR_CHANGED');
  if(!['pending','unknown'].includes(r.phase))return r;
  const op=r.kind==='review'?e.reviewOperation:e.publishOperation;
  if(!op||op.decisionId!==r.command.decisionId)return r;
  if(op.status==='completed'&&op.receipt)return updateDurableAction(storage,r,{receipt:op.receipt});
  if(op.status==='failed')return updateDurableAction(storage,r,{errorCode:op.errorCode||'ACTION_FAILED'});
  return r;
}
export function reviewCommand(e:ReleaseActionEvidence,reason:ReviewReason,decisionId:string):ReviewCommand {
  if(reason==='cross_brand_overlap_accepted'&&(!e.canApproveOverlap||e.overlapApprovalStale||!e.sourceSha256||!e.overlapMatchFingerprint||!e.overlapRowsFingerprint||e.errorCode!=='CROSS_BRAND_BULK_OVERLAP'))throw new Error('ACTION_NOT_READY');
  return {releaseId:e.releaseId,decisionId,action:reason==='comparison_repaired'?'recheck':reason==='cross_brand_overlap_accepted'?'approve_overlap':'reject',reason,
    expectedRevision:e.reviewRevision,expectedStatus:e.status,expectedError:e.errorCode,expectedAudit:clone(e.brandIdentityAudit),
    ...(reason==='cross_brand_overlap_accepted'?{expectedSourceSha256:e.sourceSha256!,expectedMatchSha256:e.overlapMatchFingerprint!,expectedRowsSha256:e.overlapRowsFingerprint!,expectedPreviousPublicationId:e.currentPublicationId}:{})};
}
export function publishCommand(e:ReleaseActionEvidence,decisionId:string):PublishCommand {
  return {releaseId:e.releaseId,decisionId,expectedReviewRevision:e.reviewRevision,expectedPreviousPublicationId:e.currentPublicationId};
}
