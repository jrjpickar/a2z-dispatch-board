import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeJobLogRow } from '../lib/job-log.mjs';

test('EOD Google Sheet link is kept as eodSheetUrl', () => {
  const r = normalizeJobLogRow({ jobId: 'j1', eodSheetUrl: 'https://docs.google.com/spreadsheets/d/abc/edit' });
  assert.equal(r.eodSheetUrl, 'https://docs.google.com/spreadsheets/d/abc/edit');
  assert.equal(r.pdfUrl, '');
});

test('a Google Sheet link in the old sheetUrl column is the sheet, not a PDF', () => {
  const r = normalizeJobLogRow({ jobId: 'j2', sheetUrl: 'https://docs.google.com/spreadsheets/d/xyz/edit' });
  assert.equal(r.eodSheetUrl, 'https://docs.google.com/spreadsheets/d/xyz/edit');
  assert.equal(r.pdfUrl, '');
});

test('non Google Sheet links are ignored for eodSheetUrl; PDF links stay PDFs', () => {
  const r = normalizeJobLogRow({ jobId: 'j3', eodSheetUrl: 'https://evil.example/x', pdfUrl: 'https://drive.example/p.pdf' });
  assert.equal(r.eodSheetUrl, '');
  assert.equal(r.pdfUrl, 'https://drive.example/p.pdf');
});
