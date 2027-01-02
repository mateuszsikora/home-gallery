// @vitest-environment jsdom

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Under jsdom, import.meta.url is not a file URL.
const frontendRoot = resolve(import.meta.dirname, '..');
const head = new DOMParser().parseFromString(
  readFileSync(`${frontendRoot}/index.html`, 'utf8'),
  'text/html',
).head;
const manifest = JSON.parse(
  readFileSync(`${frontendRoot}/public/manifest.webmanifest`, 'utf8'),
) as {
  display: string;
  start_url: string;
  icons: { src: string; sizes: string; purpose?: string }[];
};

const meta = (name: string): string | null | undefined =>
  head.querySelector(`meta[name="${name}"]`)?.getAttribute('content');
const link = (rel: string): string | null | undefined =>
  head.querySelector(`link[rel="${rel}"]`)?.getAttribute('href');

describe('installable gallery', () => {
  it('links the manifest and the Home Screen icon from index.html', () => {
    expect(link('manifest')).toBe('/manifest.webmanifest');
    expect(link('apple-touch-icon')).toBe('/apple-touch-icon.png');
    expect(meta('apple-mobile-web-app-capable')).toBe('yes');
  });

  // black-translucent leaves a bottom gap: https://bugs.webkit.org/show_bug.cgi?id=313800
  it('keeps an opaque iOS status bar over a viewport that covers the display', () => {
    expect(meta('apple-mobile-web-app-status-bar-style')).toBe('black');
    expect(
      meta('viewport')
        ?.split(',')
        .map((part) => part.trim()),
    ).toContain('viewport-fit=cover');
  });

  it('opens full screen at the gallery root with icons that exist', () => {
    expect(manifest.display).toBe('fullscreen');
    expect(manifest.start_url).toBe('/');
    // Chrome's install criteria; a maskable icon avoids a white Android frame.
    expect(manifest.icons.map(({ sizes }) => sizes)).toEqual(
      expect.arrayContaining(['192x192', '512x512']),
    );
    expect(manifest.icons.some(({ purpose }) => purpose === 'maskable')).toBe(
      true,
    );
    for (const icon of manifest.icons) {
      expect(existsSync(`${frontendRoot}/public${icon.src}`)).toBe(true);
    }
  });
});
