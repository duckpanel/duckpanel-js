import { expect, test } from 'vitest';
import { locationPath, routeName } from '../../internal/route';

test.each([
  ['/orders/8841', '/orders/*'],
  ['/orders/8841?tab=items', '/orders/*'],
  ['/docs/v1/intro#top', '/docs/v1/intro'],
  ['/settings/profile', '/settings/profile'],
  ['/u/3f2a9c1e-8b7d-4c6a-9e5f-1a2b3c4d5e6f/edit', '/u/*/edit'],
  ['/blog/2024/12/my-post', '/blog/*/*/my-post'],
  ['/level_1', '/level_1'],
  ['/', '/'],
  ['', '/'],
  ['?a=1', '/'],
  ['#x', '/'],
  ['/deadbeefcafe/abcdef012345/abcDEF123456ghiJKL', '/deadbeefcafe/*/*'],
])('route name for %s', (path, expected) => {
  expect(routeName(path)).toBe(expected);
});

test.each([
  ['file:///Users/x/app/index.html', '/index.html'],
  ['file:///Users/x/app/', '/'],
  ['file:///C:/Users/x/app/index.html', '/index.html'],
  ['file:///Users/x/app/my%20page.html', '/my%20page.html'],
  ['file:///Users/x/app/index.html#/users/42', '/index.html'],
])('location path for %s', (url, expected) => {
  expect(locationPath(new URL(url))).toBe(expected);
});

test.each(['http:', 'https:'])('keeps the full %s pathname', protocol => {
  expect(locationPath({ protocol, pathname: '/a/b' })).toBe('/a/b');
});
