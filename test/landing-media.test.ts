import { describe, expect, it } from 'vitest';
import { publicGalleryUrls, publicInstagramPosts } from '@/lib/landing-media';

const SB = 'https://abc.supabase.co';
const GYM = '11111111-1111-1111-1111-111111111111';
const own = (f: string) => `${SB}/storage/v1/object/public/gym-assets/${GYM}/gallery/${f}`;

describe('publicGalleryUrls', () => {
  it('keeps this gym’s own bucket photos, in order, without duplicates', () => {
    expect(publicGalleryUrls([own('a.jpg'), own('b.webp'), own('a.jpg')], SB, GYM)).toEqual([own('a.jpg'), own('b.webp')]);
  });

  it('drops other hosts, other gyms, traversal and query tricks', () => {
    expect(publicGalleryUrls([
      'https://evil.example/x.jpg',
      `${SB}/storage/v1/object/public/gym-assets/22222222-2222-2222-2222-222222222222/gallery/x.jpg`,
      `${SB}/storage/v1/object/public/gym-assets/${GYM}/../other/x.jpg`,
      `${own('x.jpg')}?download=1`,
      'javascript:alert(1)',
      42,
    ], SB, GYM)).toEqual([]);
  });

  it('caps at 12 and copes with missing config', () => {
    const many = Array.from({ length: 20 }, (_, i) => own(`${i}.jpg`));
    expect(publicGalleryUrls(many, SB, GYM)).toHaveLength(12);
    expect(publicGalleryUrls(many, undefined, GYM)).toEqual([]);
    expect(publicGalleryUrls(null, SB, GYM)).toEqual([]);
  });
});

describe('publicInstagramPosts', () => {
  it('normalises share links to clean https permalinks', () => {
    expect(publicInstagramPosts([
      'http://instagram.com/p/AbC_12-x/?igsh=xyz',
      'https://www.instagram.com/reel/Zz9/#frag',
    ])).toEqual(['https://instagram.com/p/AbC_12-x/', 'https://www.instagram.com/reel/Zz9/']);
  });

  it('rejects look-alike hosts, profiles and other schemes', () => {
    expect(publicInstagramPosts([
      'https://instagram.com.evil.example/p/abc/',
      'https://www.instagram.com/somegym/',
      'https://user:pw@www.instagram.com/p/abc/',
      'javascript:alert(1)//instagram.com/p/abc',
      'https://www.instagram.com/p/abc/extra/path',
    ])).toEqual([]);
  });

  it('caps at 6', () => {
    const many = Array.from({ length: 9 }, (_, i) => `https://www.instagram.com/p/post${i}/`);
    expect(publicInstagramPosts(many)).toHaveLength(6);
  });
});
