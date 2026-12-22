import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBanks } from '@/lib/paystack';

// The bank list in payout settings comes from Paystack in pages of 100. A page
// that failed used to end the list there, without a word, so an owner whose bank
// came later couldn't pick it.

const page = (names: string[], next: string | null) => new Response(JSON.stringify({ status: true, data: names.map((name, i) => ({ name, code: `${name}${i}` })), meta: { next } }));
const fetched = vi.fn();

beforeEach(() => {
  fetched.mockReset();
  vi.stubGlobal('fetch', fetched);
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_x');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('listBanks', () => {
  it('reads every page, in alphabetical order', async () => {
    fetched.mockResolvedValueOnce(page(['Zenith', 'Access'], 'cur=2')).mockResolvedValueOnce(page(['GTBank'], null));
    expect((await listBanks()).map((b) => b.name)).toEqual(['Access', 'GTBank', 'Zenith']);
    expect(fetched.mock.calls[1][0]).toContain('next=cur%3D2');
  });

  it('asks again for a page that failed', async () => {
    fetched.mockResolvedValueOnce(page(['Access'], 'p2'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(page(['Zenith'], null));
    expect((await listBanks()).map((b) => b.name)).toEqual(['Access', 'Zenith']);
  });

  it('gives up after the second try and logs why', async () => {
    fetched.mockResolvedValue(new Response(JSON.stringify({ status: false, message: 'Service unavailable' }), { status: 503 }));
    expect(await listBanks()).toEqual([]);
    expect(fetched).toHaveBeenCalledTimes(2);
    expect(vi.mocked(console.error).mock.calls.join()).toContain('Service unavailable');
  });

  it('asks nothing when Paystack is not set up', async () => {
    vi.stubEnv('PAYSTACK_SECRET_KEY', '');
    expect(await listBanks()).toEqual([]);
    expect(fetched).not.toHaveBeenCalled();
  });
});
