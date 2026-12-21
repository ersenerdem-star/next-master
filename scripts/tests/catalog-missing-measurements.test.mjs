import assert from 'node:assert/strict';
import test from 'node:test';
import { planSupplierCatalogEnrichment } from '../../netlify/functions/_shared/catalog/supplier-enrichment-plan.mjs';

const plan = (previous, incoming, phase = 'official') => planSupplierCatalogEnrichment({
  existing: { dimensions: previous },
  incoming: { dimensions: incoming },
  phase,
});

test('official enrichment adds missing measurements and preserves populated keys', () => {
  const previous = { diameter_mm: 83, thickness_mm: null, height_mm: 0 };
  const incoming = { diameter_mm: 83, thickness_mm: 0.8, height_mm: 0, length_mm: null };
  assert.deepEqual(plan(previous, incoming).patch, {
    dimensions: { diameter_mm: 83, thickness_mm: 0.8, height_mm: 0 },
  });
  assert.deepEqual(previous, { diameter_mm: 83, thickness_mm: null, height_mm: 0 });
});

test('a conflicting known measurement blocks every measure on the product', () => {
  const previous = { diameter_mm: 83 };
  const result = plan(previous, { diameter_mm: 82, thickness_mm: 0.8 });
  assert.deepEqual(result.patch, {});
  assert.deepEqual(result.issues, [{ field: 'dimensions', code: 'MEASUREMENT_CONFLICT' }]);
  assert.deepEqual(previous, { diameter_mm: 83 });
});

test('official enrichment treats empty observations and replays as no-ops', () => {
  assert.deepEqual(plan({}, { thickness_mm: null }).patch, {});
  assert.deepEqual(plan(null, { thickness_mm: 0.8 }).patch, {
    dimensions: { thickness_mm: 0.8 },
  });
  assert.deepEqual(plan(' ', { thickness_mm: 0.8 }).patch, {
    dimensions: { thickness_mm: 0.8 },
  });
  assert.deepEqual(plan({ thickness_mm: 0.8 }, { thickness_mm: 0.8 }).patch, {});
  assert.deepEqual(plan([{ diameter_mm: 83 }], { thickness_mm: 0.8 }).patch, {});
});

test('an official EAN mismatch still blocks the entire measurement patch', () => {
  const result = planSupplierCatalogEnrichment({
    phase: 'official',
    existing: { ean: '4026635187257', dimensions: { diameter_mm: 83 } },
    incoming: { ean: '4026635217312', dimensions: { thickness_mm: 0.8 } },
  });
  assert.deepEqual(result.patch, {});
  assert.deepEqual(result.issues, [{ field: 'ean', code: 'EAN_IDENTITY_CONFLICT' }]);
});

test('the supplier file phase retains its existing dimension update policy', () => {
  assert.deepEqual(plan({ diameter_mm: 83 }, { diameter_mm: 82 }, 'file').patch, {
    dimensions: { diameter_mm: 82 },
  });
});
