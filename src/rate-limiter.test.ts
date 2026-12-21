import { expect } from 'chai';
import { Subject } from 'rxjs';
import { normalizeRateLimit, rateLimit } from './rate-limiter';
import { FakeAdapter } from './testing/fakes';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const emissionTimes = async (interval: number, count: number, waitMs: number) => {
  const input = new Subject<number>();
  const times: number[] = [];
  input.pipe(rateLimit<number>(interval, new FakeAdapter() as any)).subscribe(() => times.push(Date.now()));
  for (let i = 0; i < count; i++) {
    input.next(i);
  }
  await sleep(waitMs);
  return times;
};

describe('rateLimit', () => {
  it('spaces a burst by the interval', async () => {
    const times = await emissionTimes(40, 3, 150);

    expect(times).to.have.length(3);
    // timers may fire a little early on some platforms
    expect(times[1] - times[0]).to.be.at.least(35);
    expect(times[2] - times[1]).to.be.at.least(35);
  });

  it('keeps the order of a burst', async () => {
    const input = new Subject<number>();
    const values: number[] = [];
    input.pipe(rateLimit<number>(5, new FakeAdapter() as any)).subscribe(v => values.push(v));
    [1, 2, 3, 4].forEach(v => input.next(v));
    await sleep(50);

    expect(values).to.deep.equal([1, 2, 3, 4]);
  });

  it('does not delay when disabled', async () => {
    const times = await emissionTimes(0, 3, 5);

    expect(times).to.have.length(3);
    expect(times[2] - times[0]).to.be.below(10);
  });
});

describe('normalizeRateLimit', () => {
  it('keeps a valid number', () => {
    expect(normalizeRateLimit(500)).to.equal(500);
  });

  it('parses a numeric string', () => {
    expect(normalizeRateLimit('750')).to.equal(750);
  });

  it('falls back to 1000 for a non-numeric string', () => {
    expect(normalizeRateLimit('abc')).to.equal(1000);
  });

  it('falls back to 1000 when not set', () => {
    expect(normalizeRateLimit(undefined)).to.equal(1000);
    expect(normalizeRateLimit(0)).to.equal(1000);
  });

  it('falls back to 1000 for negative values', () => {
    expect(normalizeRateLimit(-5)).to.equal(1000);
  });
});
