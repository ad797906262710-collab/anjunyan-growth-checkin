/**
 * 安隽言一家 · 星光手账 PWA 离线缓存 Service Worker (v5)
 * 仅拦截同源 GET 静态壳资源；绝不拦截任何云端 API 或非 GET 请求
 */
'use strict';

const CACHE_NAME = 'family-starlight-v5-shell-2';
const NETWORK_TIMEOUT_MS = 3000;

const PRECACHE_URLS = [
  './',
  './index.html',
  './sync-engine.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png'
];

const BYPASS_HOST_PATTERN = /(tcb-api|tencentcloudapi|qcloud|cloudbase|myqcloud)/i;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          PRECACHE_URLS.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isSwrAsset(pathname) {
  return (
    pathname.endsWith('/icon.svg') ||
    pathname.endsWith('/icon-192.png') ||
    pathname.endsWith('/icon-512.png') ||
    pathname.endsWith('/icon-maskable-512.png') ||
    pathname.endsWith('/apple-touch-icon.png')
  );
}

function isShellDocumentOrScript(request, pathname) {
  return (
    request.mode === 'navigate' ||
    pathname.endsWith('/') ||
    pathname.endsWith('.html') ||
    pathname.endsWith('.js') ||
    pathname.endsWith('/manifest.webmanifest')
  );
}

async function putInCache(request, response) {
  if (!response || !response.ok || response.type !== 'basic') return;
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response.clone());
  } catch (e) {}
}

async function matchCachedFallback(request) {
  const cache = await caches.open(CACHE_NAME);
  const direct = await cache.match(request, { ignoreSearch: true });
  if (direct) return direct;
  if (request.mode === 'navigate') {
    return (await cache.match('./index.html')) || (await cache.match('./'));
  }
  return undefined;
}

async function networkFirstWithTimeout(request, event) {
  const networkPromise = fetch(request)
    .then((response) => {
      if (response && response.ok && response.type === 'basic') {
        const cloned = response.clone();
        event.waitUntil(putInCache(request, cloned));
      }
      return response;
    });

  const timeoutPromise = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('network_timeout')), NETWORK_TIMEOUT_MS);
  });

  try {
    return await Promise.race([networkPromise, timeoutPromise]);
  } catch (err) {
    /* 防止慢网络在超时后 reject 产生未捕获异常 */
    networkPromise.catch(() => {});
    const cached = await matchCachedFallback(request);
    if (cached) return cached;
    return networkPromise;
  }
}

async function staleWhileRevalidate(request, event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });

  const revalidatePromise = fetch(request)
    .then((response) => {
      if (response && response.ok && response.type === 'basic') {
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    })
    .catch(() => undefined);

  if (cached) {
    event.waitUntil(revalidatePromise);
    return cached;
  }

  const fresh = await revalidatePromise;
  if (fresh) return fresh;
  return new Response('', { status: 504, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (!request || request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (e) {
    return;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin !== self.location.origin) return;
  if (BYPASS_HOST_PATTERN.test(url.hostname)) return;

  if (isSwrAsset(url.pathname)) {
    event.respondWith(staleWhileRevalidate(request, event));
    return;
  }

  if (isShellDocumentOrScript(request, url.pathname)) {
    event.respondWith(networkFirstWithTimeout(request, event));
  }
});
