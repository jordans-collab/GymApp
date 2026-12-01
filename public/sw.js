/* Workout — service worker.
 *
 * Pass-through only. There is deliberately NO offline caching here: the
 * app must always show fresh training data, never a stale copy, so the
 * fetch handler is a plain pass-through (it exists so the app counts
 * as installable on the home screen).
 */
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', () => { /* pass-through — the network answers */ });
