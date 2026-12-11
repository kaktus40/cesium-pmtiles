/**
 * @module worker/cog-worker
 *
 * Purpose:
 *   Dedicated Web Worker entry point for off-main-thread COG decoding
 *   (Phase 3). Built by tsup as a standalone classic-worker script
 *   (`dist/cog-worker.js`, IIFE) — no imports are resolved at runtime, so
 *   static hosting only needs to serve that one file next to the demo.
 *
 * Data flow:
 *     main thread posts a `CogWorkerDecodeRequest`
 *       -> this entry runs `runCogWorkerJob` (core/cog-worker.ts) with a
 *          worker-local `RangeFetcher` (bounded concurrency, retries,
 *          206-only Range reads — same guarantees as the main thread)
 *       -> the response is posted back with its `data` ArrayBuffer (plus
 *          its `bitmap` ImageBitmap for `preferBitmap` rgba jobs, 2.1)
 *          in the transfer list (zero-copy handover to the main thread).
 *
 * Key design decisions / invariants:
 *   - Thin entry only: all protocol types and decode logic live in
 *     `src/core/cog-worker.ts` so they are unit-testable in Node with a
 *     fake worker; this file only wires `self.onmessage`.
 *   - The worker never touches the DOM/CesiumJS; Range fetches go directly
 *     to the COG origin (same CORS/Range requirements as the main thread).
 *   - A failed job still gets a response (`ok: false` + error message), so
 *     the main-thread promise for that tile rejects instead of hanging.
 */

import {
  CogWorkerDecodeRequest,
  runCogWorkerJob,
} from '../core/cog-worker';
import { RangeFetcher } from '../core/range-fetcher';

/** Structural view of the dedicated-worker global scope used by this entry. */
interface CogWorkerScope {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

const scope = self as unknown as CogWorkerScope;
const rangeFetcher = new RangeFetcher();

scope.onmessage = (event: { data: unknown }): void => {
  const request = event.data as CogWorkerDecodeRequest;
  void runCogWorkerJob(request, rangeFetcher)
    .then((response) => {
      const transfer: Transferable[] = [];
      if (response.data) transfer.push(response.data);
      if (response.bitmap) transfer.push(response.bitmap);
      // Item 3: returned sample-tile copies ride along zero-copy.
      if (response.samples) {
        for (const sample of response.samples) transfer.push(sample.data);
      }
      scope.postMessage(response, transfer);
    })
    .catch((err: unknown) => {
      // runCogWorkerJob is designed not to throw; this is a last-resort guard.
      scope.postMessage({
        id: request?.id ?? -1,
        ok: false,
        kind: request?.kind ?? 'samples',
        error: err instanceof Error ? err.message : String(err),
      });
    });
};
