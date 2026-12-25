import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSequentialOosSubfoldRanges } from '../server/ai/adaptive/executionOptimizer.ts';

test('OOS subfolds are chronological, disjoint, complete, and confined to untouched test data', () => {
  const testStart = 766;
  const testEnd = 998;
  const ranges = buildSequentialOosSubfoldRanges(testStart, testEnd, 4, 16);

  assert.equal(ranges.length, 4);
  assert.equal(ranges[0].startIndex, testStart);
  assert.equal(ranges[ranges.length - 1].endIndex, testEnd);

  let coveredBars = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    assert.ok(range.startIndex >= testStart, 'fold must not overlap train/validation');
    assert.ok(range.endIndex <= testEnd, 'fold must remain inside untouched test window');
    assert.equal(range.testBars, range.endIndex - range.startIndex + 1);
    assert.ok(range.testBars >= 16, 'each fold must have enough bars to be evaluated');
    if (i > 0) {
      assert.equal(range.startIndex, ranges[i - 1].endIndex + 1, 'folds must be adjacent and non-overlapping');
    }
    coveredBars += range.testBars;
  }
  assert.equal(coveredBars, testEnd - testStart + 1, 'all OOS bars must be covered exactly once');
});

test('OOS subfold builder handles short and invalid test windows safely', () => {
  assert.deepEqual(buildSequentialOosSubfoldRanges(100, 120, 4, 16), [
    { fold: 1, startIndex: 100, endIndex: 110, testBars: 11 },
    { fold: 2, startIndex: 111, endIndex: 120, testBars: 10 },
  ]);
  assert.deepEqual(buildSequentialOosSubfoldRanges(100, 110, 4, 16), []);
  assert.deepEqual(buildSequentialOosSubfoldRanges(120, 100, 4, 16), []);
});
