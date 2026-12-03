'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { copyFailure } = require('../electron/refinements.cjs');

// Counters from a real 0.2.2 copy (safe diagnostics, no content).
const fieldReport = { notifications: 52301, messages: 6348, parserErrors: 10, gaps: 716, pages: 6164, duplicatePages: 0, rangePages: 6476, missingPages: 312, unsupportedPages: 141, queueOverflows: 532, complete: false, partial: true, stopReason: 'idle', finalizedParts: 27, failureReason: { phase: 'transfer', category: 'protocol', partIndex: 1 } };

test('a mostly successful copy is reported as partial with page counts, not as a parsing failure', () => {
  const result = copyFailure(fieldReport);
  assert.equal(result.category, 'partial_copy');
  assert.equal(result.reason, 'Copied 6,164 of 6,476 stored pages; 312 were not received');
  assert.match(result.action, /retried automatically/);
});

test('real failures keep their own category', () => {
  assert.equal(copyFailure({ ...fieldReport, finalizedParts: 0, pages: 0 }).category, 'parser_error');
  assert.equal(copyFailure({ ...fieldReport, stopReason: 'disconnect' }).category, 'parser_error');
  assert.equal(copyFailure({ ...fieldReport, failureReason: { phase: 'source_verify', category: 'source_custody', partIndex: 1 } }).category, 'source_auth_failed');
});

test('a copy held only by lossy earlier copies says so instead of advising a retry', () => {
  const result = copyFailure({ ...fieldReport, releaseEligible: false, transportLossPages: 3, failureReason: { phase: 'snapshot_verify', category: 'fragment_gap', partIndex: 1 } });
  assert.equal(result.category, 'not_release_eligible');
  assert.match(result.reason, /All stored pages are saved/);
  assert.doesNotMatch(result.action, /retry with Sync now/);
});

// Workers that report unreadablePages count received-but-encrypted pages apart
// from pages not received. The field run "Copied 7,143 of 7,579 stored pages;
// 435 were not received" folded 141 encrypted pages into "not received".
const accounted = { ...fieldReport, pages: 7143, rangePages: 7579, missingPages: 295, unreadablePages: 141, unsupportedPages: 141, missingAfterLastPage: 295 };

test('a short copy names pages not received and encrypted pages separately', () => {
  const result = copyFailure(accounted);
  assert.equal(result.category, 'partial_copy');
  assert.equal(result.reason, 'Copied 7,143 of 7,579 stored pages; 295 were not received; 141 pages hold no playable audio');
  assert.equal(result.action, 'Pages not received are retried automatically on the next sync. Pages without audio are kept on this PC; nothing on the pendant was deleted');
  // Partial copy whose only shortfall is unreadable pages (unsupported_pages category) is still partial.
  const unsupportedOnly = copyFailure({ ...accounted, failureReason: undefined, parserErrors: 0, gaps: 0, queueOverflows: 0 });
  assert.equal(unsupportedOnly.category, 'partial_copy');
  // A zero clause is omitted.
  assert.equal(copyFailure({ ...accounted, unreadablePages: 0, unsupportedPages: 0 }).reason, 'Copied 7,143 of 7,579 stored pages; 295 were not received');
});

test('a copy where every page arrived but some are encrypted says so, and is not a transfer loss', () => {
  for (const stopReason of ['received', 'idle', 'user']) {
    // No transport losses: the field counters (gaps, parser errors, overflows) are
    // zeroed because a run that had them must keep naming them (see below).
    const result = copyFailure({ ...accounted, pages: 7438, missingPages: 0, missingAfterLastPage: 0, stopReason, complete: false, gaps: 0, parserErrors: 0, queueOverflows: 0, failureReason: { phase: 'transfer', category: 'incomplete' } });
    assert.equal(result.category, 'unreadable_pages', stopReason);
    assert.equal(result.reason, 'All 7,579 stored pages were received; 141 pages hold no playable audio');
    assert.equal(result.action, 'Their exact bytes are kept on this PC; nothing on the pendant was deleted');
    assert.equal(result.diagnostics.stopReason, stopReason, 'received is a known stop reason');
  }
  // Hard failures keep their own category.
  assert.equal(copyFailure({ ...accounted, missingPages: 0, failureReason: { phase: 'source_verify', category: 'source_custody', partIndex: 1 } }).category, 'source_auth_failed');
  assert.equal(copyFailure({ ...accounted, missingPages: 0, releaseEligible: false }).category, 'not_release_eligible');
  // Older results without unreadablePages keep the old wording.
  assert.equal(copyFailure({ ...fieldReport }).reason, 'Copied 6,164 of 6,476 stored pages; 312 were not received');
});

// Review fixes: the unreadable_pages wording is only for runs whose sole shortfall
// is unplayable pages. Transport losses (fragment gaps, parser errors, queue
// overflows) can occur on out-of-range or non-page messages while every in-range
// page still arrives; they must stay named, with their retry guidance.
const allReceived = { mode: 'stored', complete: false, pages: 7438, rangePages: 7579, missingPages: 0, missingAfterLastPage: 0, unreadablePages: 141, unsupportedPages: 141, stopReason: 'received', finalizedParts: 25, gaps: 0, parserErrors: 0, queueOverflows: 0 };

test('all pages received with transport losses keeps the transport cause and its retry guidance', () => {
  for (const [extra, category, cause] of [
    [{ gaps: 3, failureReason: { phase: 'transfer', category: 'fragment_gap' } }, 'packet_gaps', /^Bluetooth packet gaps prevented a complete copy/],
    [{ parserErrors: 2, failureReason: { phase: 'transfer', category: 'protocol' } }, 'parser_error', /^Stored packet parsing failed/],
    [{ queueOverflows: 2, failureReason: { phase: 'transfer', category: 'queue_overflow' } }, 'queue_overflow', /./],
    [{ gaps: 3 }, 'unsupported_pages', /./],
  ]) {
    const result = copyFailure({ ...allReceived, ...extra });
    if (category !== 'unsupported_pages') assert.equal(result.category, category);
    assert.notEqual(result.category, 'unreadable_pages', JSON.stringify(extra));
    assert.match(result.reason, cause);
    assert.doesNotMatch(result.reason, /^All /, 'never claims a clean receipt while transport losses occurred');
    assert.match(result.reason, /141 stored pages hold no playable audio$/, 'the unreadable pages are still named');
    assert.doesNotMatch(result.action, /^(Encrypted evidence retained|Their exact bytes are kept)/);
  }
  // Without transport losses the honest "all received" wording stays.
  assert.equal(copyFailure({ ...allReceived, failureReason: { phase: 'transfer', category: 'incomplete' } }).category, 'unreadable_pages');
});

test('a one-page range reads in the singular', () => {
  const result = copyFailure({ ...allReceived, pages: 0, rangePages: 1, unreadablePages: 1, unsupportedPages: 1 });
  assert.equal(result.reason, 'The 1 stored page was received; 1 page holds no playable audio');
  assert.equal(copyFailure({ ...allReceived, pages: 1, rangePages: 2, unreadablePages: 1, unsupportedPages: 1 }).reason, 'All 2 stored pages were received; 1 page holds no playable audio');
});

test('received pages without audio are named by kind: status logs, encrypted audio, damaged', () => {
  // Field data from this pendant: the "unplayable" pages held only firmware logs and status chunks.
  const kinds = { ...allReceived, statusOnlyPages: 141, encryptedPages: 0, failureReason: { phase: 'transfer', category: 'incomplete' } };
  assert.equal(copyFailure(kinds).reason, 'All 7,579 stored pages were received; 141 pages hold only pendant status logs (no audio)');
  assert.equal(copyFailure({ ...kinds, statusOnlyPages: 139, encryptedPages: 1 }).reason, 'All 7,579 stored pages were received; 139 pages hold only pendant status logs (no audio); 1 page holds encrypted audio that no key on this PC can unlock; 1 page could not be read');
  assert.equal(copyFailure({ ...accounted, statusOnlyPages: 141, encryptedPages: 0 }).reason, 'Copied 7,143 of 7,579 stored pages; 295 were not received; 141 pages hold only pendant status logs (no audio)');
  assert.doesNotMatch(copyFailure(kinds).reason + copyFailure(kinds).action, /encrypted or unreadable/);
});

test('status-log pages counted as copied (telemetryPages) are never described as unplayable', () => {
  // Field data: 456 pages held only firmware logs and status chunks. Workers that
  // hold them byte-for-byte report them as copied pages, not unreadable ones.
  const copied = { ...accounted, pages: 7143 + 456, rangePages: 7579 + 456, missingPages: 295, unreadablePages: 1, unsupportedPages: 1, statusOnlyPages: 0, encryptedPages: 1, telemetryPages: 456 };
  assert.equal(copyFailure(copied).reason, 'Copied 7,599 of 8,035 stored pages; 295 were not received; 1 page holds encrypted audio that no key on this PC can unlock');
  assert.doesNotMatch(copyFailure(copied).reason, /Limitless|restore/, 'neutral: the key may be ours or the Limitless app’s');
  // A PC that has saved a pendant key of its own points to restoring it.
  assert.equal(copyFailure({ ...copied, encryptionEnrolled: true }).reason, 'Copied 7,599 of 8,035 stored pages; 295 were not received; 1 page holds encrypted audio that no key on this PC can unlock (restore your recovery key in Settings to read it)');
  assert.doesNotMatch(copyFailure({ ...copied, encryptionEnrolled: 'yes' }).reason, /restore/);
  // A stale statusOnlyPages merged from an earlier report is ignored once telemetryPages is known.
  assert.equal(copyFailure({ ...copied, statusOnlyPages: 141 }).reason, copyFailure(copied).reason);
  // Older workers that do not report telemetryPages keep their wording.
  assert.match(copyFailure({ ...copied, telemetryPages: undefined, statusOnlyPages: 1, encryptedPages: 0 }).reason, /1 page holds only pendant status logs \(no audio\)$/);
});
