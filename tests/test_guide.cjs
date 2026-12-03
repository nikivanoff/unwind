'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const guide = require('../electron/guide.cjs');
const ask = require('../electron/ask.cjs');

const text = guide.loadGuide({ packaged: false, appRoot: path.join(__dirname, '..') });

test('the user guide ships with the app and covers every screen', () => {
  assert.ok(text.length > 4000);
  const titles = guide.sections(text).map(s => s.title);
  for (const t of ['Getting started', 'Captures', 'Ask', 'Reminders', 'Device', 'Pendant health', 'Settings', 'Export and import', 'Troubleshooting', 'Privacy']) assert.ok(titles.includes(t), t);
});

test('a question about using the app reads the matching guide sections', () => {
  assert.equal(guide.isHelpQuestion('How do I export everything?'), true);
  assert.equal(guide.isHelpQuestion('Where is dark mode?'), true);
  assert.equal(guide.isHelpQuestion('What did Sam say about the lease?'), false);
  const ctx = guide.helpContext(text, 'How do I export everything to another computer?');
  assert.match(ctx, /^### Export and import/); assert.ok(ctx.length <= 3500);
  assert.match(guide.helpContext(text, 'my pendant recorded nothing in the meeting'), /microphone/);
  const msg = ask.buildMessages('How do I export?', { excerpts: [], conversations: 0, context: '', guide: ctx });
  assert.match(msg[msg.length - 1].content, /UnWind user guide/);
});
