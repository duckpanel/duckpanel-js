import { expect, test } from 'vitest';
import { bucket, FRAME, CALL } from '../../internal/summary';

test('fixed histogram bounds are inclusive', () => {
  expect(FRAME).toEqual([4,8,12,17,25,33,50,75,100,150,250,400,700,1000,2000]);
  expect(CALL).toEqual([10,25,50,100,150,250,400,600,1000,1500,2500,4000,6000,10000,30000]);
  for (const ladder of [FRAME, CALL]) {
    ladder.forEach((ms, i) => expect(bucket(ladder, ms)).toBe(i));
    expect(bucket(ladder, 30001)).toBe(15);
  }
});

function counts(ladder: readonly number[], values: number[]) {
  const result = Array(16).fill(0);
  for (const ms of values) result[bucket(ladder, ms)]++;
  return result;
}

test('frame and call histograms', () => {
  expect(counts(FRAME, [3,4,5,16,17,18,700,701,2001])).toEqual([2,1,0,2,1,0,0,0,0,0,0,0,1,1,0,1]);
  expect(counts(CALL, [10,11,30001])).toEqual([1,1,0,0,0,0,0,0,0,0,0,0,0,0,0,1]);
  expect(counts(CALL, [5])).toEqual([1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]);
});
