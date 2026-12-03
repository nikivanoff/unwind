'use strict';
// User-defined categories for captures (Captures conversations and imported
// Limitless conversations). Stored in the encrypted library:
//   library.categories        ordered list of names (the user's own; defaults below)
//   library.captureCategories { [conversationId]: [name, ...] }
// A capture id is its first part's session and offset (conversations.cjs), the
// same key Lifelog/Captures edits use. Names are matched case-insensitively and
// kept as the user typed them. Pure functions over the library object.

const DEFAULT_CATEGORIES = ['Work', 'Family', 'Personal', 'Health', 'Finance', 'Learning'];
const MAX_CATEGORIES = 50, MAX_NAME = 40, MAX_PER_CAPTURE = 8, MAX_ID = 300;

function cleanName(value) {
  if (typeof value !== 'string') throw new Error('A category name must be text.');
  const name = value.replace(/\s+/g, ' ').trim();
  if (!name || name.length > MAX_NAME) throw new Error(`Category names are 1 to ${MAX_NAME} characters.`);
  return name;
}
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

function ensure(library) {
  if (!Array.isArray(library.categories)) library.categories = [...DEFAULT_CATEGORIES];
  library.categories = library.categories.filter(n => typeof n === 'string' && n.trim()).slice(0, MAX_CATEGORIES);
  if (!library.captureCategories || typeof library.captureCategories !== 'object' || Array.isArray(library.captureCategories)) library.captureCategories = {};
  return library;
}

function snapshot(library) {
  ensure(library);
  return { list: [...library.categories], byCapture: structuredClone(library.captureCategories) };
}

// Replace the whole list (Settings): renames carry over by position when the
// caller passes renames {old: new}; removed names leave every capture.
function setList(library, names, renames = {}) {
  ensure(library);
  if (!Array.isArray(names) || names.length > MAX_CATEGORIES) throw new Error(`Keep up to ${MAX_CATEGORIES} categories.`);
  const list = [];
  for (const raw of names) { const name = cleanName(raw); if (!list.some(n => same(n, name))) list.push(name); }
  const renamed = new Map();
  for (const [from, to] of Object.entries(renames && typeof renames === 'object' ? renames : {})) renamed.set(cleanName(from).toLowerCase(), cleanName(to));
  for (const [id, cats] of Object.entries(library.captureCategories)) {
    const next = [];
    for (const c of cats) {
      const name = renamed.get(c.toLowerCase()) || c;
      const kept = list.find(n => same(n, name));
      if (kept && !next.some(n => same(n, kept))) next.push(kept);
    }
    if (next.length) library.captureCategories[id] = next; else delete library.captureCategories[id];
  }
  library.categories = list;
  return snapshot(library);
}

// Set one capture's categories. A name not in the list yet is added to it.
function setForCapture(library, conversationId, names) {
  ensure(library);
  if (typeof conversationId !== 'string' || !conversationId || conversationId.length > MAX_ID) throw new Error('Unknown capture.');
  if (!Array.isArray(names) || names.length > MAX_PER_CAPTURE) throw new Error(`A capture can have up to ${MAX_PER_CAPTURE} categories.`);
  const chosen = [];
  for (const raw of names) {
    const name = cleanName(raw);
    let known = library.categories.find(n => same(n, name));
    if (!known) {
      if (library.categories.length >= MAX_CATEGORIES) throw new Error(`Keep up to ${MAX_CATEGORIES} categories.`);
      library.categories.push(name); known = name;
    }
    if (!chosen.some(n => same(n, known))) chosen.push(known);
  }
  if (chosen.length) library.captureCategories[conversationId] = chosen; else delete library.captureCategories[conversationId];
  return snapshot(library);
}

module.exports = { DEFAULT_CATEGORIES, ensure, snapshot, setList, setForCapture, cleanName };
