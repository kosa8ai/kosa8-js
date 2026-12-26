import { describe, expect, it } from 'vitest';
import { Kosa8ApiError } from '../src/errors.js';

describe('402 pay fields', () => {
  it('reads pay_url, pay_command and status_url', () => {
    const e = new Kosa8ApiError('plan required', {
      status: 402,
      body: { pay_url: 'https://app.kosa8.com/pay/o.x', pay_command: 'kosa8 upgrade solo --wait', status_url: '/v1/me' },
    } as never);
    expect(e.payUrl).toBe('https://app.kosa8.com/pay/o.x');
    expect(e.payCommand).toBe('kosa8 upgrade solo --wait');
    expect(e.statusUrl).toBe('/v1/me');
  });
});
