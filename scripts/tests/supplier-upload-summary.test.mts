import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {SupplierReleaseSummaryTable,uploadSummaryStatus} from '../../apps/web/src/modules/admin/SupplierReleaseSummaryTable.tsx';
import {splitReleaseReviewHistory,type ReleaseReviewRow} from '../../apps/web/src/shared/supplierReleaseReview.ts';
const row:ReleaseReviewRow={id:'release-new',supplierId:'supplier',brandId:'brand',supplier:'Romany',brand:'Bosch',status:'published',current:true,createdAt:'2026-10-15T07:09:28Z',updatedAt:'2026-10-15T07:42:41Z',totalRows:45170,processedRows:45170,acceptedRows:45170,rejectedRows:0,warningRows:0,conflictRows:0,errorCode:null,errorMessage:null,audit:{checked:true,reviewRequired:false,totalCodes:45170,brands:[]}};
test('compact table shows current scope rows with accessible detail control; verbose review stays outside the summary',()=>{
 const latest=splitReleaseReviewHistory([row,{...row,id:'old',createdAt:'2026-09-17T00:00:00Z',status:'failed',current:false}]).latest;
 const html=renderToStaticMarkup(React.createElement(SupplierReleaseSummaryTable,{rows:latest,tr:false,onOpen:()=>{}}));
 assert.match(html,/<table/);assert.match(html,/Romany/);assert.match(html,/Bosch/);assert.match(html,/45,170/);assert.match(html,/Published/);assert.match(html,/Upload details: Romany \/ Bosch/);
 assert.doesNotMatch(html,/2026-09-17|Accepted:|Publication details|Review and publish/);
});
test('only a current published release is shown as published; pending or interrupted checks stay explicit',()=>{
 assert.equal(uploadSummaryStatus(row,false).label,'Published');
 assert.equal(uploadSummaryStatus({...row,current:false},false).label,'Previous release');
 assert.equal(uploadSummaryStatus({...row,status:'validated'},false).label,'Awaiting publication');
 assert.equal(uploadSummaryStatus({...row,errorCode:'WORKER_ERROR'},false).label,'Needs review');
 assert.equal(uploadSummaryStatus(row,true).label,'Yayında');
});

test('active price list stays visible above the latest cancelled upload for the same scope',()=>{
 const published={...row,id:'daf-published',supplier:'Leyo',brand:'DAF',totalRows:152834};
 const cancelled={...published,id:'iveco-cancelled',status:'cancelled',current:false,totalRows:253092,errorCode:'ACTION_UPLOAD_CANCELLED',createdAt:'2026-12-09T13:40:00Z'};
 const intermediate={...cancelled,id:'earlier-attempt',status:'failed'};
 const unrelated={...published,id:'other-supplier',supplierId:'other-supplier-id',status:'validated',current:false};
 const grouped=splitReleaseReviewHistory([cancelled,unrelated,intermediate,published]);
 assert.deepEqual(grouped.overview.map(release=>release.id),['daf-published','iveco-cancelled','other-supplier']);
 assert.deepEqual(grouped.latest.map(release=>release.id),['iveco-cancelled','other-supplier']);
 assert.deepEqual(grouped.history.map(release=>release.id),['earlier-attempt','daf-published']);
 const html=renderToStaticMarkup(React.createElement(SupplierReleaseSummaryTable,{rows:grouped.overview,tr:true,onOpen:()=>{}}));
 assert.match(html,/Yükleme ayrıntıları: Leyo \/ DAF · Yayında/);
 assert.match(html,/Yükleme ayrıntıları: Leyo \/ DAF · İptal edildi/);
 assert.ok(html.indexOf('152.834') < html.indexOf('253.092'));
});

test('overview includes an active release outside the raw page and ignores unrelated pointer scopes',()=>{
 const attempt={...row,id:'latest-attempt',status:'validated',current:false};
 const outside={...row,id:'older-active'};
 const unrelated={...row,id:'unrelated-supplier',supplierId:'another-supplier'};
 const grouped=splitReleaseReviewHistory([attempt],[outside,unrelated]);
 assert.deepEqual(grouped.overview,[outside,attempt]);
 assert.deepEqual(grouped.history,[]);
});

test('new active evidence replaces the same release row when publication completes during the read',()=>{
 const stale={...row,status:'validated',current:false};
 const grouped=splitReleaseReviewHistory([stale],[row]);
 assert.deepEqual(grouped.overview,[row]);
 assert.deepEqual(grouped.latest,[stale]);
});
