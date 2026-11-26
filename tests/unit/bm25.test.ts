import test from 'node:test';
import assert from 'node:assert/strict';
import { bm25Search, tokenize } from '../../server/src/agent/bm25.js';

test('tokenize drops stop words and punctuation', () => {
  assert.deepEqual(tokenize('The user writes bullet-point summaries.'), ['writes', 'bullet', 'point', 'summaries']);
});

test('BM25 ranks the more relevant memory first and ignores an empty query', () => {
  const docs = [
    { id: 'a', text: 'Prefers bullet-point summaries and a short daily brief.' },
    { id: 'b', text: 'Lives in Paris and usually works from home on Fridays.' },
    { id: 'c', text: 'The office printer is on the third floor.' },
  ];
  const hits = bm25Search('daily brief bullets', docs);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].id, 'a');
  assert.ok(hits[0].score > (hits[1]?.score ?? 0));
  assert.deepEqual(bm25Search('   ', docs), []);
  assert.deepEqual(bm25Search('brief', []), []);
});
