import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeCatalogProgress,readCatalogProgress,progressSources} from '../../netlify/functions/_shared/catalog/operations-progress.mjs';
const base={id:'job1',brand:'Elring',mode:'stage',source:'official',status:'running',next_index:10,total_items:100,updated_at:'2026-10-23T20:00:00Z'};
const snapshotSource='gkn_manufacturer_snapshot_v1';
const completedSnapshot={
 ...base,id:'snapshot-latest',brand:'GKN',source:snapshotSource,mode:'publish',
 status:'completed',next_index:100,updated_at:'2026-10-24T20:00:00Z',
};
test('Job processing progress is not reported as canonical product completeness',()=>{
 const [row]=summarizeCatalogProgress([{kind:'brand',rows:[base]}]);
 assert.equal(row.processed,10);assert.equal(row.total,100);assert.equal(row.changed,null);assert.equal(row.activeJobs,1);
 assert.equal('data_completeness_percent' in row,false);
});
test('Elring fitment shows actual processed/changed without inventing total scope',()=>{
 const [row]=summarizeCatalogProgress([{kind:'elring-completion',rows:[{run_id:'run',phase:'fitment',status:'running',processed:1929,changed:1606,updated_at:base.updated_at}]}]);
 assert.equal(row.brand,'Elring');assert.equal(row.processed,1929);assert.equal(row.changed,1606);assert.equal(row.total,null);
});
test('Active older work remains visible even when newer batches have completed',()=>{
 const [row]=summarizeCatalogProgress([{kind:'brand',rows:[{...base,status:'queued'}, {...base,id:'new',status:'completed',next_index:100,updated_at:'2026-10-23T20:01:00Z'}, {...base,id:'old',status:'queued',updated_at:'2026-10-23T19:00:00Z'}]}]);
 assert.equal(row.id,'job1');assert.equal(row.status,'queued');assert.equal(row.activeJobs,2);
});
test('Completed jobs disappear without hiding reviewed, failed or paused work',()=>{
 const rows=summarizeCatalogProgress([{kind:'brand',rows:[
  {...base,id:'reviewed',status:'reviewed'},
  {...base,id:'completed-newer',status:'completed',updated_at:'2026-10-24T20:00:00Z'},
  {...base,id:'completed-only',brand:'Other',status:'completed'},
  {...base,id:'failed',brand:'Lemforder',status:'failed'},
  {...base,id:'paused',source:'secondary',status:'paused'},
 ]}]);
 assert.deepEqual(new Set(rows.map(row=>row.id)),new Set(['reviewed','failed','paused']));
});
test('Only the latest GKN manufacturer snapshot is shown when its work is complete',()=>{
 const rows=summarizeCatalogProgress([{kind:'brand',rows:[
  completedSnapshot,
  {...completedSnapshot,id:'snapshot-failed',status:'failed',updated_at:base.updated_at},
  {...completedSnapshot,id:'snapshot-earlier',mode:'stage',updated_at:base.updated_at},
  {...completedSnapshot,id:'other-gkn-source',source:'official'},
  {...completedSnapshot,id:'other-brand',brand:'SKF'},
 ]}]);
 assert.equal(rows.length,1);
 assert.deepEqual(rows[0],{
  id:'snapshot-latest',brand:'GKN',source:snapshotSource,kind:'brand',phase:'publish',
  status:'completed',processed:100,total:100,changed:null,updatedAt:completedSnapshot.updated_at,activeJobs:0,
 });
});
test('Phase, source and brand identities stay separate',()=>{
 const rows=summarizeCatalogProgress([{kind:'brand',rows:[base,{...base,id:'other-source',source:'secondary'},{...base,id:'publish',mode:'publish'},{...base,id:'other-brand',brand:'Delphi'}]}]);
 assert.equal(rows.length,4);
});
test('Reads are tenant-scoped, bounded, read-only and omit manifests/codes',async()=>{
 const calls=[];const db={from(table){const chain={};for(const method of ['select','eq','in','not','order','limit'])chain[method]=(...args)=>{calls.push({table,method,args});return chain;};chain.then=(resolve)=>resolve({data:[],error:null});return chain;}};
 const result=await readCatalogProgress(db,'org');assert.deepEqual(result.rows,[]);assert.equal(result.truncated,false);
 for(const source of progressSources){assert.equal(calls.filter(c=>c.table===source.table&&c.method==='eq'&&c.args[0]==='organization_id'&&c.args[1]==='org').length,source.kind==='brand'?3:2);}
 assert.equal(calls.filter(c=>c.method==='not'&&c.args[2]?.includes('completed')).length,progressSources.length);
 assert.ok(calls.filter(c=>c.method==='limit').every(c=>[201,60,1].includes(c.args[0])));
 assert.deepEqual(calls.filter(c=>c.method==='limit'&&c.args[0]===1).map(c=>c.table),['catalog_brand_jobs']);
 assert.ok(calls.filter(c=>c.method==='select').every(c=>!c.args[0].split(',').includes('manifest')));
});
test('The GKN brand filter reads the last completed snapshot by tenant and exact source',async()=>{
 const snapshotReads=[];
 const db={from(table){
  const chain={},calls=[];
  for(const method of ['select','eq','ilike','in','not','order','limit']){
   chain[method]=(...args)=>{calls.push([method,...args]);return chain;};
  }
  chain.then=resolve=>{
   const isSnapshot=calls.some(([method,column])=>method==='eq'&&column==='manifest->>source_key');
   if(isSnapshot)snapshotReads.push({table,calls});
   return resolve({data:isSnapshot?[completedSnapshot]:[],error:null});
  };
  return chain;
 }};
 const {rows}=await readCatalogProgress(db,'org','gkn');
 assert.deepEqual(rows.map(row=>row.id),['snapshot-latest']);
 assert.equal(snapshotReads.length,1);
 assert.equal(snapshotReads[0].table,'catalog_brand_jobs');
 assert.deepEqual(snapshotReads[0].calls.slice(1),[
  ['eq','organization_id','org'],
  ['ilike','manifest->>brand','%gkn%'],
  ['eq','manifest->>brand','GKN'],
  ['eq','manifest->>source_key',snapshotSource],
  ['order','updated_at',{ascending:false}],
  ['order','id',{ascending:false}],
  ['limit',1],
 ]);
});
test('Unavailable source fails visibly instead of pretending zero jobs',async()=>{
 const db={from(){const chain={};for(const method of ['select','eq','in','not','order','limit'])chain[method]=()=>chain;chain.then=(resolve)=>resolve({data:null,error:{message:'not allowed'}});return chain;}};
 await assert.rejects(readCatalogProgress(db,'org'),/CATALOG_PROGRESS_UNAVAILABLE/);
});

test('Brand search is applied before the source limits so older brands are not hidden by busy queues',async()=>{
 const calls=[];const db={from(table){const chain={};for(const method of ['select','eq','ilike','in','not','order','limit'])chain[method]=(...args)=>{calls.push({table,method,args});return chain;};chain.then=resolve=>resolve({data:[],error:null});return chain;}};
 await readCatalogProgress(db,'org','Denso');
 assert.ok(calls.every(c=>!c.table.startsWith('catalog_elring')));
 assert.ok(calls.every(c=>c.args[0]!=='manifest->>source_key'));
 assert.equal(calls.filter(c=>c.method==='ilike'&&c.args[0]==='manifest->>brand'&&c.args[1]==='%Denso%').length,4);
});
