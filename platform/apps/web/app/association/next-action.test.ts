import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
// @ts-ignore Node test runner requires the explicit source extension.
import { associationNextAction, associationProjectStage, type AssociationCounts } from './next-action.ts';

test('CSV fallback template cannot accidentally create an example beneficiary', () => {
  const source = readFileSync(new URL('../lib/beneficiary-import.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes('const csv = `${headerRow}\\n`;'));
  assert.ok(!source.includes('const exampleRow'));
});
const empty: AssociationCounts = { beneficiariesTotal: 0, beneficiariesPendingReview: 0, beneficiariesApproved: 0, beneficiariesRejected: 0, receiptsAwaitingConfirmation: 0, devicesAllocated: 0, delegates: 0, devicesWithDelegate: 0, devicesDelivered: 0, deliveriesPendingApproval: 0, deliveriesPendingReturnApproval: 0, deliveriesDeferred: 0 };
test('zero beneficiaries requires entry, not a misleading all-clear', () => {
  const action = associationNextAction(empty);
  assert.equal(action.kind, 'task');
  assert.equal(action.href, '/association/beneficiaries');
  assert.match(action.title, /إضافة/);
});
test('review belongs to Alzad and does not request another upload', () => {
  assert.equal(associationNextAction({ ...empty, beneficiariesTotal: 50, beneficiariesPendingReview: 50 }).owner, 'جمعية الزاد');
});

test('partial household entry keeps the action with the association until fifty entries', () => {
  const action = associationNextAction({ ...empty, beneficiariesTotal: 1, beneficiariesPendingReview: 1 }, 'ACTIVE', 'جمعية تجربة', true);
  assert.equal(action.owner, 'جمعية تجربة');
  assert.equal(action.kind, 'task');
  assert.match(action.detail, /1 من 50/);
  assert.match(action.completed, /توقيع الميثاق/);
});

test('an owner-approved quota updates the required action without changing other associations', () => {
  const expanded = associationNextAction({ ...empty, beneficiaryLimit: 60, beneficiariesTotal: 50, beneficiariesPendingReview: 50 }, 'ACTIVE', 'جمعية موسعة', true);
  assert.equal(expanded.owner, 'جمعية موسعة');
  assert.equal(expanded.kind, 'task');
  assert.match(expanded.detail, /50 من 60/);
  assert.equal(associationNextAction({ ...empty, beneficiariesTotal: 50, beneficiariesPendingReview: 50 }).owner, 'جمعية الزاد');
});
test('urgent physical return and receipts take precedence over entry', () => {
  const action = associationNextAction({ ...empty, deliveriesPendingReturnApproval: 1, receiptsAwaitingConfirmation: 1 });
  assert.equal(action.kind, 'task');
  assert.match(action.href, /PENDING_RETURN_APPROVAL/);
});
test('closed participation never prompts new operational writes', () => {
  const action = associationNextAction(empty, 'CLOSED');
  assert.equal(action.kind, 'task');
  assert.equal(action.href, '/association/participation');
});
test('partial delivery is not called project completion', () => {
  assert.doesNotMatch(associationNextAction({ ...empty, beneficiariesTotal: 5, beneficiariesApproved: 5, devicesDelivered: 1 }).title, /اكتملت|مكتملة/);
});

test('uses the association record name and never infers covenant completion from an empty list', () => {
  const action = associationNextAction(empty, 'ACTIVE', 'جمعية نجباء', true);
  assert.equal(action.owner, 'جمعية نجباء');
  assert.equal(action.completed, 'توقيع الميثاق من الطرفين');
  const unknown = associationNextAction(empty, null, null, false);
  assert.equal(unknown.kind, 'task');
  assert.doesNotMatch(unknown.completed, /توقيع الميثاق/);
  assert.doesNotMatch(unknown.detail, /الميثاق مكتمل/);
  assert.notEqual(unknown.owner, 'الجمعية');
});

test('the bid card only replaces an action for a fully uploaded, eligible association during the bid window', () => {
  const deadline = Date.parse('2026-11-25T00:00:00+03:00');
  const submitted = { ...empty, beneficiariesTotal: 50, beneficiariesPendingReview: 50 };
  const action = associationNextAction(submitted, 'ACTIVE', 'جمعية تجربة', true, 'clear', deadline - 1);
  assert.equal(action.kind, 'supplierBid');
  assert.equal(action.owner, 'جمعية الزاد');
  assert.equal(action.completed, 'رفع بيانات الأسر واحتياجاتها');
  assert.equal(associationNextAction(submitted, 'ACTIVE', 'جمعية تجربة', true, 'clear', deadline).kind, 'task');
  assert.equal(associationNextAction(submitted, 'ACTIVE', 'جمعية تجربة', true, undefined, deadline - 1).kind, 'task');
  assert.match(associationNextAction(submitted, 'ACTIVE', 'جمعية تجربة', true, 'pending', deadline - 1).title, /استكمال/);
  assert.match(associationNextAction({ ...submitted, beneficiaryLimit: 51 }, 'ACTIVE', 'جمعية تجربة', true, 'clear', deadline - 1).title, /إضافة/);
  assert.match(associationNextAction({ ...submitted, receiptsAwaitingConfirmation: 1 }, 'ACTIVE', 'جمعية تجربة', true, 'clear', deadline - 1).title, /استلام/);
});

test('an empty association sees the shared bidding stage and retains its own upload task', () => {
  const now = Date.parse('2026-11-22T12:00:00+03:00');
  const stage = associationProjectStage('ACTIVE', true, now);
  const action = associationNextAction(empty, 'ACTIVE', 'جمعية تجربة', true, undefined, now);
  assert.equal(stage?.title, 'استقبال عروض الموردين');
  assert.equal(stage?.owner, 'جمعية الزاد');
  assert.equal(action.kind, 'task');
  assert.equal(action.href, '/association/beneficiaries');
  assert.equal(action.owner, 'جمعية تجربة');
  assert.equal(associationProjectStage('CLOSED', true, now), null);
});
