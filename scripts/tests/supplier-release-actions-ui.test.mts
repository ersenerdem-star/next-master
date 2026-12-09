import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {create,type ReactTestRenderer} from 'react-test-renderer';
import {renderToStaticMarkup} from 'react-dom/server';
import {actionScope,parseReleaseActionEvidence,prepareDurableAction,publicationConfirmationKey,publishCommand,readDurableAction,
  reconcileDurableAction,recordActionFailure,releaseActionsTargetEnabled,releasePublicationReady,reviewCommand,updateDurableAction,
  type ActionReceipt,type DurableAction,type ReleaseActionEvidence} from '../../apps/web/src/shared/supplierReleaseActions.ts';
import {createSupplierReleaseActionsClient,supplierReleaseActionsClient,SupplierReleaseActionError} from '../../apps/web/src/infrastructure/api/supplierReleaseActionsApi.ts';
import {SupplierReleaseActionPanel,SupplierReleaseActionView} from '../../apps/web/src/modules/admin/SupplierReleaseActionPanel.tsx';
import {parseReleaseAudit,releaseReviewState,type ReleaseReviewRow} from '../../apps/web/src/shared/supplierReleaseReview.ts';

import {supplierUploadStatusView,SUPPLIER_UPLOAD_CANCELLED,type UploadStatus} from '../../apps/web/src/shared/supplierUploadProtocol.ts';

const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const origin='https://portal.next-master.com';
const evidence:ReleaseActionEvidence={actorId:id(1),organizationId:id(2),releaseId:id(3),supplierId:id(4),brandId:id(5),supplier:'GEBA',brand:'Geba',
  mode:'replace',status:'validated',reviewRevision:2,errorCode:null,
  brandIdentityAudit:{policy:'cross-brand-v1',checked:true,review_required:false,selected_brand_id:id(5),distinct_incoming_codes:108,brands:[]},
  totalRows:108,processedRows:108,acceptedRows:108,rejectedRows:0,warningRows:0,conflictRows:0,sourceVerified:true,
  currentPublicationId:id(6),currentReleaseId:id(7),currentPublicationVersion:3,isCurrent:false,canReview:false,canPublish:true,reviewOperation:null,publishOperation:null};
const held:ReleaseActionEvidence={...evidence,status:'staged',errorCode:'BRAND_IDENTITY_REVIEW_REQUIRED',canReview:true,canPublish:false,
  brandIdentityAudit:{...evidence.brandIdentityAudit,review_required:true}};
function storage() {
  const map=new Map<string,string>();
  return {map,getItem:(key:string)=>map.get(key)??null,setItem:(key:string,value:string)=>{map.set(key,value);},removeItem:(key:string)=>{map.delete(key);}};
}
function client(transport:typeof fetch,actorId=id(1),enabled=true) {
  return createSupplierReleaseActionsClient({enabled:()=>enabled,origin:()=>origin,getAuth:async()=>({token:'synthetic-access-token',actorId}),transport});
}
const queued=(r:DurableAction):ActionReceipt=>({releaseId:r.scope.releaseId,decisionId:r.command.decisionId,status:'queued',published:false,replayed:false,
  action:r.kind==='publish'?'publish':'recheck'});
const published=(r:DurableAction):ActionReceipt=>({releaseId:r.scope.releaseId,decisionId:r.command.decisionId,status:'published',published:true,replayed:false,
  publicationId:id(20),version:4,reviewRevision:2,expectedPreviousPublicationId:id(6),isCurrent:true});

test('independent browser gates reject default, wrong origin/ref and mixed production/staging configuration',()=>{
  assert.equal(releaseActionsTargetEnabled({}),false);
  const prod={enabled:'true',productionEnabled:'1',productionTarget:'zjgueqijumzlfioihnkt',supabaseUrl:'https://zjgueqijumzlfioihnkt.supabase.co',origin};
  assert.equal(releaseActionsTargetEnabled(prod),true);
  for(const patch of [{enabled:'1'},{productionEnabled:undefined},{productionTarget:undefined},{origin:'https://example.invalid'},
    {supabaseUrl:'https://kaxsqafdevabkxofwdod.supabase.co'},{supabaseUrl:prod.supabaseUrl+'/'}])assert.equal(releaseActionsTargetEnabled({...prod,...patch}),false);
  assert.equal(releaseActionsTargetEnabled({enabled:'true',supabaseUrl:'https://kaxsqafdevabkxofwdod.supabase.co',origin:'https://next-master-v3-staging-20261006.netlify.app'}),true);
});

test('timeout then reload resubmits byte-identical review decision, not refreshed CAS or another decision',async()=>{
  const s=storage(),scope=actionScope(held,origin);
  let saved=prepareDurableAction(s,scope,'review',reviewCommand(held,'comparison_repaired',id(10)));
  const bodies:string[]=[];
  const first=client(async(_url,init)=>{bodies.push(String(init?.body));throw new DOMException('timeout','TimeoutError');});
  await assert.rejects(first.submit(saved),(error:SupplierReleaseActionError)=>{
    assert.equal(error.outcome,'unknown');saved=updateDurableAction(s,saved,{errorCode:error.code,unknown:true});return true;
  });
  const restored=readDurableAction(s,scope,'review')!;
  assert.equal(restored.phase,'unknown');
  const latest={...evidence,reviewRevision:9};
  assert.deepEqual(prepareDurableAction(s,scope,'review',reviewCommand(latest,'wrong_source_file',id(11))).command,restored.command);
  const replay=client(async(_url,init)=>{bodies.push(String(init?.body));return Response.json({error:'stale',code:'REVIEW_REVISION_STALE',outcome:'not_submitted'},{status:409});});
  await assert.rejects(replay.submit(restored),(error:SupplierReleaseActionError)=>{
    assert.equal(error.outcome,'not_submitted');saved=updateDurableAction(s,restored,{errorCode:error.code});return true;
  });
  assert.equal(bodies[0],bodies[1]);assert.equal(JSON.parse(bodies[1]).expectedRevision,2);
  assert.equal(saved.phase,'failed');assert.equal(saved.command.decisionId,id(10));
  assert.doesNotMatch([...s.map.values()].join(''),/synthetic-access-token/);
});

test('async review completion refreshes clear evidence but never sends publication automatically',async()=>{
  const s=storage(),scope=actionScope(held,origin),calls:string[]=[];
  let saved=prepareDurableAction(s,scope,'review',reviewCommand(held,'comparison_repaired',id(12)));
  const receipt:ActionReceipt={releaseId:held.releaseId,decisionId:id(12),action:'recheck',status:'rechecked_clear',reviewRevision:3,errorCode:null,published:false,replayed:false};
  const fresh={...evidence,reviewRevision:3,reviewOperation:{decisionId:id(12),status:'completed',receipt,errorCode:null}};
  const api=client(async(url)=>{calls.push(String(url));return Response.json(String(url).includes('evidence')?fresh:queued(saved),{status:String(url).includes('evidence')?200:202});});
  saved=updateDurableAction(s,saved,{receipt:await api.submit(saved)});
  assert.equal(saved.phase,'pending');
  saved=reconcileDurableAction(s,saved,await api.evidence(held.releaseId));
  assert.equal(saved.phase,'completed');assert.equal(saved.receipt?.published,false);
  assert.equal(releasePublicationReady(parseReleaseActionEvidence(fresh,held.releaseId)),true);
  assert.equal(calls.filter(url=>url.includes('publish')).length,0);
});

test('queued publication persists through reload and resolves only its matching durable operation receipt',async()=>{
  const s=storage(),scope=actionScope(evidence,origin),calls:string[]=[];
  let saved=prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(13)));
  const api=client(async(url)=>{calls.push(String(url));return Response.json(queued(saved),{status:202});});
  saved=updateDurableAction(s,saved,{receipt:await api.submit(saved)});
  saved=readDurableAction(s,scope,'publish')!;
  const other={...evidence,publishOperation:{decisionId:id(99),status:'completed' as const,receipt:{...published(saved),decisionId:id(99)},errorCode:null}};
  assert.equal(reconcileDurableAction(s,saved,other).phase,'pending');
  const complete={...evidence,publishOperation:{decisionId:id(13),status:'completed' as const,receipt:published(saved),errorCode:null}};
  const done=reconcileDurableAction(s,saved,complete);
  assert.equal(done.phase,'completed');assert.equal(done.receipt?.publicationId,id(20));
  assert.equal(calls.length,1);
});

test('unknown publication retains exact previous-version CAS despite newer evidence',async()=>{
  const s=storage(),scope=actionScope(evidence,origin);
  const saved=prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(14)));
  updateDurableAction(s,saved,{errorCode:'ACTION_OUTCOME_UNKNOWN',unknown:true});
  const newer={...evidence,currentPublicationId:id(80),currentPublicationVersion:4,reviewRevision:8};
  const retry=prepareDurableAction(s,scope,'publish',publishCommand(newer,id(15)));
  assert.equal(retry.command.decisionId,id(14));
  assert.equal((retry.command as any).expectedPreviousPublicationId,id(6));
  assert.notEqual(publicationConfirmationKey(newer),publicationConfirmationKey(evidence));
});

test('actor/origin/release storage scopes isolate receipts and actor changes prevent mutation transport',async()=>{
  const s=storage(),scope=actionScope(evidence,origin);
  const saved=prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(16)));
  for(const patch of [{actorId:id(40)},{releaseId:id(41)},{organizationId:id(42)},{origin:'https://next-master-v3-staging-20261006.netlify.app'}])
    assert.equal(readDurableAction(s,{...scope,...patch},'publish'),null);
  let calls=0;
  await assert.rejects(client(async()=>{calls++;return Response.json({});},id(40)).submit(saved),/ACTION_ACTOR_CHANGED/);
  assert.equal(calls,0);
  assert.throws(()=>reconcileDurableAction(s,saved,{...evidence,actorId:id(40)}),/ACTION_ACTOR_CHANGED/);
});

test('auth or disabled-gate denial of a retry cannot erase the original unknown outcome',async()=>{
  const s=storage(),scope=actionScope(evidence,origin);
  let saved=prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(43)));
  saved=recordActionFailure(s,saved,{code:'ACTION_OUTCOME_UNKNOWN',outcome:'unknown'},false);
  for(const code of ['ACTION_AUTH_DENIED','ACTION_NOT_ENABLED','ACTION_ACTOR_CHANGED','ACTION_SESSION_DENIED','ACTION_UNAVAILABLE','ACTION_DECISION_CONFLICT']) {
    const api=client(async()=>Response.json({code,outcome:'not_submitted'},{status:code==='ACTION_NOT_ENABLED'?503:403}));
    await assert.rejects(api.submit(saved),(error:SupplierReleaseActionError)=>{
      saved=recordActionFailure(s,saved,error,true);return true;
    });
    assert.equal(saved.phase,'unknown');assert.equal(saved.command.decisionId,id(43));
  }
  // Only an exact operation receipt or a denial after the decision lookup
  // resolves the previous uncertainty; no updated CAS is silently substituted.
  saved=recordActionFailure(s,saved,{code:'ACTION_STALE_POINTER',outcome:'not_submitted'},true);
  assert.equal(saved.phase,'failed');assert.equal((saved.command as any).expectedPreviousPublicationId,id(6));
  const first=prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(44)));
  assert.equal(recordActionFailure(s,first,{code:'ACTION_AUTH_DENIED',outcome:'not_submitted'},false).phase,'failed');
});

test('unavailable or corrupt storage prevents a new command and never silently replaces a pending receipt',()=>{
  const s=storage(),scope=actionScope(evidence,origin);
  assert.throws(()=>prepareDurableAction({...s,setItem:()=>{throw new Error('storage unavailable');}},scope,'publish',publishCommand(evidence,id(17))),/storage unavailable/);
  const saved=prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(17)));
  const key=[...s.map.keys()][0];s.map.set(key,JSON.stringify({...saved,command:{...saved.command,releaseId:id(50)}}));
  assert.throws(()=>readDurableAction(s,scope,'publish'),/ACTION_RECEIPT_STORAGE_INVALID/);
  assert.throws(()=>prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(18))),/ACTION_RECEIPT_STORAGE_INVALID/);
});

test('default-closed client does no token lookup or network and server-disabled response is a known rejection',async()=>{
  let calls=0;
  const disabled=createSupplierReleaseActionsClient({enabled:()=>false,origin:()=>origin,getAuth:async()=>{calls++;throw new Error('must not run');},transport:async()=>{calls++;throw new Error('must not run');}});
  await assert.rejects(disabled.evidence(id(3)),/NOT_ENABLED/);assert.equal(calls,0);
  const s=storage(),r=prepareDurableAction(s,actionScope(evidence,origin),'publish',publishCommand(evidence,id(19)));
  await assert.rejects(client(async()=>Response.json({code:'RELEASE_ACTIONS_NOT_ENABLED'},{status:503})).submit(r),
    (error:SupplierReleaseActionError)=>error.outcome==='not_submitted');
});

test('ambiguous response body is unknown and extra server fields are excluded from stored receipts',async()=>{
  const s=storage(),r=prepareDurableAction(s,actionScope(evidence,origin),'publish',publishCommand(evidence,id(21)));
  await assert.rejects(client(async()=>new Response('not-json',{status:502})).submit(r),(e:SupplierReleaseActionError)=>e.outcome==='unknown');
  const receipt=await client(async()=>Response.json({...published(r),token:'must-not-persist',priceRows:[{buy_price:12.34}]})).submit(r);
  updateDurableAction(s,r,{receipt});
  assert.doesNotMatch([...s.map.values()].join(''),/must-not-persist|priceRows|buy_price/);
});

test('a terminal failed queued action remains visible and does not masquerade as missing evidence',()=>{
  const s=storage(),scope=actionScope(evidence,origin),r=prepareDurableAction(s,scope,'publish',publishCommand(evidence,id(23)));
  const failed=parseReleaseActionEvidence({...evidence,publishOperation:{decisionId:id(23),status:'failed',errorCode:'ACTION_SESSION_EXPIRED',
    receipt:{releaseId:evidence.releaseId,decisionId:id(23),action:'publish',status:'failed',errorCode:'ACTION_SESSION_EXPIRED',published:false,replayed:false}}},evidence.releaseId);
  const result=reconcileDurableAction(s,r,failed);
  assert.equal(result.phase,'failed');assert.equal(result.errorCode,'ACTION_SESSION_EXPIRED');
});

test('review audit uses the same UTF-8 byte limit as the API and mismatched action receipts are unknown',async()=>{
  assert.throws(()=>parseReleaseActionEvidence({...evidence,brandIdentityAudit:{note:'ü'.repeat(8200)}},id(3)),/ACTION_EVIDENCE_INVALID/);
  const s=storage(),r=prepareDurableAction(s,actionScope(evidence,origin),'publish',publishCommand(evidence,id(24)));
  await assert.rejects(client(async()=>Response.json({releaseId:id(3),decisionId:id(24),action:'recheck',status:'rechecked_clear',
    reviewRevision:3,published:false,replayed:false})).submit(r),(e:SupplierReleaseActionError)=>e.outcome==='unknown');
});

test('evidence cannot enable publication from validated status alone, incomplete counters, held audit, or another pending operation',()=>{
  assert.equal(releasePublicationReady(parseReleaseActionEvidence(evidence,id(3))),true);
  for(const patch of [{canPublish:false},{sourceVerified:false},{mode:'merge'},{status:'staged'},{errorCode:'VALIDATION_REVIEW_REQUIRED'},
    {acceptedRows:107},{processedRows:107},{conflictRows:1},{rejectedRows:1},{brandIdentityAudit:null},
    {brandIdentityAudit:{...evidence.brandIdentityAudit,review_required:true}},
    {reviewOperation:{decisionId:id(25),status:'running' as const,receipt:null,errorCode:null}}])assert.equal(releasePublicationReady({...evidence,...patch}),false);
  for(const patch of [{actorId:undefined},{canPublish:'true'},{acceptedRows:null},{reviewOperation:undefined},{publishOperation:undefined}])
    assert.throws(()=>parseReleaseActionEvidence({...evidence,...patch},id(3)),/ACTION_EVIDENCE_INVALID/);
});

function render(patch:Record<string,unknown>={}) {
  // Root-level tsx tests use classic JSX; the production web build uses the
  // automatic runtime for existing shared components such as Button.
  const previous=(globalThis as any).React;(globalThis as any).React=React;
  try{return renderToStaticMarkup(React.createElement(SupplierReleaseActionView,{tr:true,evidence,records:{review:null,publish:null},error:null,
    loading:false,busy:false,cancelling:false,confirmed:false,reason:'comparison_repaired',onConfirm:()=>{},onReason:()=>{},onRefresh:()=>{},onReview:()=>{},onApproveOverlap:()=>{},onPublish:()=>{},onCancel:()=>{},onRetry:()=>{},...patch} as any));
  }finally{(globalThis as any).React=previous;}
}

test('rendered inline publication requires a separate checkbox and shows actual full scope/count/previous version',()=>{
  const html=render();
  assert.match(html,/GEBA.*Geba/);assert.match(html,/108 satırıyla değiştirilecek/);assert.match(html,/v3/);
  assert.match(html,/type="checkbox"/);assert.doesNotMatch(html,/role="dialog"/);
  const button=html.slice(html.lastIndexOf('<button'),html.lastIndexOf('</button>'));
  assert.match(button,/disabled/);
  const enabled=render({confirmed:true});assert.doesNotMatch(enabled.slice(enabled.lastIndexOf('<button')),/disabled/);
});

test('rendered stale/held/unknown cases keep publication disabled despite an earlier checkbox',()=>{
  const s=storage(),saved=prepareDurableAction(s,actionScope(evidence,origin),'publish',publishCommand(evidence,id(26)));
  const unknown=updateDurableAction(s,saved,{errorCode:'ACTION_OUTCOME_UNKNOWN',unknown:true});
  for(const patch of [{evidence:{...evidence,canPublish:false}},{error:'ACTION_EVIDENCE_STALE'},{records:{review:null,publish:unknown}}]) {
    const html=render({confirmed:true,...patch});
    const index=html.indexOf('Onayla ve yayınla');const start=html.lastIndexOf('<button',index);
    assert.match(html.slice(start,index),/disabled/);
  }
  const html=render({records:{review:null,publish:unknown}});
  assert.match(html,/Aynı işlemin sonucunu kontrol et/);assert.match(html,new RegExp(id(26)));
});

test('commercial compatibility blockers invalidate confirmation and explain the exact hold',()=>{
 for(const publicationBlocker of ['SOURCE_COMPATIBILITY_REQUIRED','LEGACY_COMMERCIAL_FIELDS_UNSUPPORTED'] as const){
  const held=parseReleaseActionEvidence({...evidence,publicationBlocker,canPublish:false},evidence.releaseId);
  assert.equal(releasePublicationReady(held),false);
  assert.notEqual(publicationConfirmationKey(evidence),publicationConfirmationKey(held));
  assert.throws(()=>parseReleaseActionEvidence({...evidence,publicationBlocker},evidence.releaseId),/ACTION_EVIDENCE_INVALID/);
  const html=render({evidence:held,confirmed:true}),index=html.indexOf('Onayla ve yayınla');
  assert.match(html.slice(html.lastIndexOf('<button',index),index),/disabled/);
  assert.match(html,publicationBlocker==='SOURCE_COMPATIBILITY_REQUIRED'?/Kaynak dosyanın desteklenmeyen/:/ticari alanlar var/);
  assert.doesNotMatch(html,/yayına hazır olduğunu doğruladı/);
 }
 for(const publicationBlocker of ['arbitrary provider text',['SOURCE_COMPATIBILITY_REQUIRED'],{}])assert.throws(()=>parseReleaseActionEvidence({...evidence,publicationBlocker},evidence.releaseId),/ACTION_EVIDENCE_INVALID/);
 assert.equal(parseReleaseActionEvidence(evidence,evidence.releaseId).publicationBlocker,null);
});

test('initial review uses neutral completion language and remote operations remain visible without local receipts',()=>{
  const initial=render({evidence:held});
  assert.match(initial,/Marka ve dosya kontrolünü tamamla/);assert.match(initial,/Kontrolü tamamla/);
  assert.doesNotMatch(initial,/verisi düzeltildi/);
  for(const kind of ['review','publish'] as const) {
    const html=render({evidence:{...held,[`${kind}Operation`]:{decisionId:id(30),status:'running',receipt:null,errorCode:null}}});
    assert.match(html,kind==='review'?/Kontrol sürüyor/:/Fiyat yayını sürüyor/);
  }
  const s=storage(),r=prepareDurableAction(s,actionScope(evidence,origin),'publish',publishCommand(evidence,id(31)));
  const html=render({records:{review:null,publish:r}});
  const details=html.match(/<details>[\s\S]*?<\/details>/g)||[];
  assert.ok(details.some(text=>text.includes(id(6))));assert.ok(details.some(text=>text.includes(id(31))));
});

test('only explicit server-authorized overlap review offers approval, which stays separate from publication',()=>{
  const overlap={...held,errorCode:'CROSS_BRAND_BULK_OVERLAP',canApproveOverlap:true,sourceSha256:'a'.repeat(64),overlapMatchFingerprint:'b'.repeat(64),overlapRowsFingerprint:'c'.repeat(64),overlapApproved:false};
  const parsed=parseReleaseActionEvidence(overlap,overlap.releaseId);
  const html=render({evidence:parsed});
  assert.match(html,/Bu dosyadaki marka örtüşmesini onayla/);
  assert.match(html,/fiyatlar henüz yayınlanmaz/);
  const publishIndex=html.indexOf('Onayla ve yayınla');
  assert.match(html.slice(html.lastIndexOf('<button',publishIndex),publishIndex),/disabled/);
  assert.doesNotMatch(render({evidence:{...overlap,canApproveOverlap:false}}),/Bu dosyadaki marka örtüşmesini onayla/);
  assert.throws(()=>parseReleaseActionEvidence({...overlap,sourceSha256:null},overlap.releaseId),/ACTION_EVIDENCE_INVALID/);
  assert.throws(()=>parseReleaseActionEvidence({...overlap,overlapMatchFingerprint:null},overlap.releaseId),/ACTION_EVIDENCE_INVALID/);
  assert.throws(()=>parseReleaseActionEvidence({...overlap,overlapRowsFingerprint:null},overlap.releaseId),/ACTION_EVIDENCE_INVALID/);
  assert.throws(()=>parseReleaseActionEvidence({...overlap,overlapRowsFingerprint:'Z'.repeat(64)},overlap.releaseId),/ACTION_EVIDENCE_INVALID/);
  assert.throws(()=>parseReleaseActionEvidence({...overlap,errorCode:'OTHER'},overlap.releaseId),/ACTION_EVIDENCE_INVALID/);
});

test('approval command binds the exact audit, source, revision and publication pointer; stale state fails closed',()=>{
  const overlap={...held,errorCode:'CROSS_BRAND_BULK_OVERLAP',canApproveOverlap:true,sourceSha256:'a'.repeat(64),overlapMatchFingerprint:'b'.repeat(64),overlapRowsFingerprint:'c'.repeat(64),overlapApproved:false};
  const command=reviewCommand(overlap,'cross_brand_overlap_accepted',id(70));
  assert.equal(command.action,'approve_overlap');assert.equal(command.expectedSourceSha256,'a'.repeat(64));
  assert.equal(command.expectedMatchSha256,'b'.repeat(64));assert.equal(command.expectedRowsSha256,'c'.repeat(64));
  assert.equal(command.expectedPreviousPublicationId,id(6));assert.equal(command.expectedRevision,overlap.reviewRevision);
  assert.deepEqual(command.expectedAudit,overlap.brandIdentityAudit);
  const s=storage(),scope=actionScope(overlap,origin),saved=prepareDurableAction(s,scope,'review',command);
  assert.deepEqual(readDurableAction(s,scope,'review')?.command,command);
  assert.throws(()=>reviewCommand({...overlap,canApproveOverlap:false},'cross_brand_overlap_accepted',id(71)),/ACTION_NOT_READY/);
  assert.throws(()=>reviewCommand({...overlap,sourceSha256:null},'cross_brand_overlap_accepted',id(71)),/ACTION_NOT_READY/);
  assert.throws(()=>reviewCommand({...overlap,overlapMatchFingerprint:null},'cross_brand_overlap_accepted',id(71)),/ACTION_NOT_READY/);
  assert.throws(()=>reviewCommand({...overlap,overlapRowsFingerprint:null},'cross_brand_overlap_accepted',id(71)),/ACTION_NOT_READY/);
  assert.notEqual(publicationConfirmationKey(overlap),publicationConfirmationKey({...overlap,sourceSha256:'b'.repeat(64)}));
  assert.notEqual(publicationConfirmationKey(overlap),publicationConfirmationKey({...overlap,overlapMatchFingerprint:'d'.repeat(64)}));
  assert.notEqual(publicationConfirmationKey(overlap),publicationConfirmationKey({...overlap,overlapRowsFingerprint:'e'.repeat(64)}));
  const receipt:ActionReceipt={releaseId:overlap.releaseId,decisionId:id(70),action:'approve_overlap',status:'overlap_approved',reviewRevision:3,published:false,replayed:false};
  const updated=updateDurableAction(s,saved,{receipt});assert.equal(updated.phase,'completed');assert.equal(updated.receipt?.published,false);
  assert.equal(releasePublicationReady({...overlap,overlapApproved:true,canPublish:true,status:'validated',errorCode:null}),false);
});

test('release cards display an overlap approval only with complete explicit server evidence',()=>{
 const audit={policy:'cross-brand-v3',checked:true,review_required:false,original_review_required:true,superadmin_overlap_approved:true,
  selected_brand_id:id(5),distinct_incoming_codes:100,historical_brands:[],brands:[{brand_id:id(8),brand_name:'Other',matching_codes:30,sample_codes:[]}]};
 assert.equal(parseReleaseAudit(audit,id(5))?.reviewRequired,false);
 assert.equal(parseReleaseAudit(audit,id(5))?.overlapApproved,true);
 for(const patch of [{original_review_required:false},{superadmin_overlap_approved:false},{review_required:true}])
  assert.equal(parseReleaseAudit({...audit,...patch},id(5))?.reviewRequired,true);
});

test('stale approval blocks publication and approval until current checks are refreshed',()=>{
 const stale={...evidence,status:'validated',errorCode:null,canPublish:true,canReview:true,overlapApproved:true,overlapApprovalStale:true};
 assert.equal(releasePublicationReady(stale),false);
 assert.notEqual(publicationConfirmationKey(stale),publicationConfirmationKey({...stale,overlapApprovalStale:false}));
 const html=render({evidence:stale,confirmed:true});
 assert.match(html,/onayı güncelliğini yitirdi/);assert.match(html,/Kontrolü tamamla/);assert.match(html,/yeniden onaylayın/);
 const index=html.indexOf('Onayla ve yayınla');assert.match(html.slice(html.lastIndexOf('<button',index),index),/disabled/);
 const blocked={...held,errorCode:'CROSS_BRAND_BULK_OVERLAP',canApproveOverlap:true,overlapApprovalStale:true,sourceSha256:'a'.repeat(64),overlapMatchFingerprint:'b'.repeat(64),overlapRowsFingerprint:'c'.repeat(64)};
 assert.doesNotMatch(render({evidence:blocked}),/Bu dosyadaki marka örtüşmesini onayla/);
 assert.throws(()=>reviewCommand(blocked,'cross_brand_overlap_accepted',id(73)),/ACTION_NOT_READY/);
 assert.throws(()=>parseReleaseActionEvidence({...stale,overlapApprovalStale:'yes'},stale.releaseId),/ACTION_EVIDENCE_INVALID/);
 assert.doesNotThrow(()=>parseReleaseActionEvidence(evidence,evidence.releaseId));
});


test('validated upload shows the verified file name and cancel button, which guards concurrent actions',()=>{
  const cancellable=parseReleaseActionEvidence({...evidence,canCancel:true,sourceFileName:'Iveco_Leyo_08122026.csv'},evidence.releaseId);
  const html=render({evidence:cancellable});
  assert.match(html,/Yüklenen dosya <strong>Iveco_Leyo_08122026\.csv<\/strong>/);
  const start=html.indexOf('Yüklemeyi iptal et');
  assert.ok(start>0);
  assert.doesNotMatch(html.slice(html.lastIndexOf('<button',start),start),/disabled/);
  for(const patch of [
    {busy:true,cancelling:true},
    {evidence:{...cancellable,publishOperation:{status:'running',decisionId:id(90),receipt:null,errorCode:null}}},
  ]){
    const pending=render({evidence:cancellable,confirmed:true,...patch});
    for(const name of ['Yüklemeyi iptal et','Onayla ve yayınla']){
      const index=pending.indexOf(name);
      assert.ok(index>0);
      assert.match(pending.slice(pending.lastIndexOf('<button',index),index),/disabled/);
    }
  }
  assert.doesNotMatch(render(),/Yüklemeyi iptal et/);
  assert.doesNotMatch(render({evidence:{...cancellable,isCurrent:true,status:'published'}}),/Yüklemeyi iptal et/);
  const terminal=render({evidence:{...cancellable,status:'cancelled',canCancel:false,canPublish:false},confirmed:true});
  assert.match(terminal,/Yükleme iptal edildi/);
  assert.doesNotMatch(terminal,/type="checkbox"|Yüklemeyi iptal et|Onayla ve yayınla/);
  for(const patch of [{sourceFileName:'private/storage.csv'},{canCancel:'true'},{canCancel:true,status:'published'}]){
    assert.throws(()=>parseReleaseActionEvidence({...evidence,...patch},evidence.releaseId),/ACTION_EVIDENCE_INVALID/);
  }
});

test('cancel submits the exact release revision and only accepts a matching terminal response',async()=>{
  const scope=actionScope(evidence,origin);
  const api=client(async(path,init)=>{
    assert.equal(path,'/api/supplier-price-release-cancel');
    assert.equal(init?.method,'POST');
    assert.deepEqual(JSON.parse(String(init?.body)),{releaseId:evidence.releaseId,expectedReviewRevision:evidence.reviewRevision});
    return Response.json({releaseId:evidence.releaseId,status:'cancelled'});
  });
  assert.deepEqual(await api.cancel(scope,evidence.reviewRevision),{releaseId:evidence.releaseId,status:'cancelled'});
  for(const body of [{releaseId:id(99),status:'cancelled'},{releaseId:evidence.releaseId,status:'validated'}]){
    const mismatched=client(async()=>Response.json(body));
    await assert.rejects(mismatched.cancel(scope,evidence.reviewRevision),(err:SupplierReleaseActionError)=>err.outcome==='unknown');
  }
  const wrongActor=client(async()=>{assert.fail('A changed actor must not submit cancellation');},id(99));
  await assert.rejects(wrongActor.cancel(scope,evidence.reviewRevision),/ACTION_ACTOR_CHANGED/);
});


test('cancel confirmation identifies the file and target, dismissing sends nothing, and success updates the panel',async()=>{
  const globals=globalThis as typeof globalThis & {React:typeof React;IS_REACT_ACT_ENVIRONMENT:boolean};
  const previous={window:globals.window,React:globals.React,act:globals.IS_REACT_ACT_ENVIRONMENT};
  const original={...supplierReleaseActionsClient};
  const confirmedEvidence={...evidence,supplier:'Leyo',brand:'DAF',canCancel:true,sourceFileName:'Iveco_Leyo_08122026.csv'};
  let allowConfirmation=false,changes=0;
  const prompts:string[]=[],requests:number[]=[];
  let finishCancel:()=>void=()=>assert.fail('A cancellation request should be pending');
  globals.React=React;
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  globals.window={
    location:{origin},
    localStorage:storage(),
    confirm(message:string){prompts.push(message);return allowConfirmation;},
  } as unknown as Window & typeof globalThis;
  supplierReleaseActionsClient.evidence=async()=>confirmedEvidence;
  supplierReleaseActionsClient.cancel=async(scope,revision)=>{
    assert.deepEqual(scope,actionScope(confirmedEvidence,origin));
    requests.push(revision);
    await new Promise<void>(resolve=>{finishCancel=resolve;});
    return {releaseId:confirmedEvidence.releaseId,status:'cancelled'};
  };
  let renderer:ReactTestRenderer|undefined;
  try{
    await act(async()=>{renderer=create(React.createElement(SupplierReleaseActionPanel,{
      releaseId:confirmedEvidence.releaseId,tr:true,onChanged:()=>{changes++;},
    }));});
    const buttons=()=>renderer!.root.findAllByType('button');
    const cancel=()=>buttons().find(button=>button.findAllByType('span').some(span=>span.props.children==='Yüklemeyi iptal et'));
    await act(async()=>{cancel()!.props.onClick();});
    assert.deepEqual(requests,[]);
    assert.match(prompts[0],/Iveco_Leyo_08122026\.csv.*Leyo \/ DAF/);
    allowConfirmation=true;
    await act(async()=>{cancel()!.props.onClick();});
    assert.deepEqual(requests,[confirmedEvidence.reviewRevision]);
    assert.equal(cancel()!.props.disabled,true);
    assert.match(JSON.stringify(renderer!.toJSON()),/Yükleme iptal ediliyor/);
    await act(async()=>{finishCancel();});
    assert.equal(changes,1);
    assert.equal(cancel(),undefined);
    assert.match(JSON.stringify(renderer!.toJSON()),/Yükleme iptal edildi/);
    assert.equal(renderer!.root.findAllByType('input').length,0);
  }finally{
    try{if(renderer)await act(async()=>{renderer!.unmount();});}
    finally {
      Object.assign(supplierReleaseActionsClient,original);
      globals.window=previous.window;
      globals.React=previous.React;
      globals.IS_REACT_ACT_ENVIRONMENT=previous.act;
    }
  }
});

test('manual cancellation takes precedence over older upload audit and verification status',()=>{
  const reviewRow={status:'cancelled',errorCode:SUPPLIER_UPLOAD_CANCELLED,audit:{reviewRequired:true}} as ReleaseReviewRow;
  assert.equal(releaseReviewState(reviewRow),'cancelled');
  assert.equal(releaseReviewState({...reviewRow,errorCode:'REVIEW_REJECTED'}),'rejected');
  const uploadStatus={releaseStatus:'cancelled',verificationStatus:'verified',errorCode:SUPPLIER_UPLOAD_CANCELLED} as UploadStatus;
  assert.deepEqual(supplierUploadStatusView(uploadStatus,true),{phase:'cancelled',message:'Yükleme iptal edildi.'});
});
