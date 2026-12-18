import { describe, expect, it } from 'vitest';
import { publicSocialLinks, socialHref } from '@/lib/social-links';

describe('socialHref', () => {
  it('turns handles into profile links', () => {
    expect(socialHref('instagram', '@iron.republic')).toBe('https://www.instagram.com/iron.republic/');
    expect(socialHref('x', 'ironrepublic')).toBe('https://x.com/ironrepublic');
    expect(socialHref('tiktok', '@iron_republic')).toBe('https://www.tiktok.com/@iron_republic');
    expect(socialHref('youtube', '@IronRepublicNG')).toBe('https://www.youtube.com/@IronRepublicNG');
    expect(socialHref('facebook', 'ironrepublicng')).toBe('https://www.facebook.com/ironrepublicng');
  });

  it('keeps pasted links on the platform domain, upgraded to https', () => {
    expect(socialHref('instagram', 'http://instagram.com/iron/')).toBe('https://instagram.com/iron/');
    expect(socialHref('facebook', 'https://m.facebook.com/iron#about')).toBe('https://m.facebook.com/iron');
    expect(socialHref('x', 'twitter.com/iron')).toBe('https://twitter.com/iron');
    expect(socialHref('youtube', 'https://youtu.be/abc123')).toBe('https://youtu.be/abc123');
  });

  it('refuses anything that is not that platform', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      'https://evil.example/instagram.com',
      'https://instagram.com.evil.example/iron',
      'https://user:pw@instagram.com/iron',
      'https://instagram.com/',
      'has spaces in it',
      '',
    ]) {
      expect(socialHref('instagram', bad), bad).toBeNull();
    }
    expect(socialHref('x', 'https://instagram.com/iron')).toBeNull();
  });
});

describe('publicSocialLinks', () => {
  it('lists usable links in a fixed order and skips WhatsApp and junk', () => {
    const links = publicSocialLinks({
      youtube: '@IronRepublicNG',
      whatsapp: '2348012345678',
      instagram: '@iron',
      tiktok: 'javascript:alert(1)',
    });
    expect(links.map((l) => l.platform)).toEqual(['instagram', 'youtube']);
    expect(links[0]).toEqual({ platform: 'instagram', label: 'Instagram', href: 'https://www.instagram.com/iron/' });
  });

  it('copes with a missing column', () => {
    expect(publicSocialLinks(null)).toEqual([]);
  });
});
