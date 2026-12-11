/**
 * In-process fake COG worker double shared by the worker tests: runs the
 * genuine worker-side job handler (`runCogWorkerJob`) with its own
 * `RangeFetcher`, delivering responses to registered listeners —
 * exercising the exact client protocol without a browser Worker.
 * Every posted request is recorded for protocol assertions.
 */
import { CogWorkerDecodeRequest, CogWorkerLike, runCogWorkerJob } from '../../src/core/cog-worker';
import { RangeFetcher } from '../../src/core/range-fetcher';

export class FakeWorker implements CogWorkerLike {
  private readonly listeners = new Set<(event: { data: unknown }) => void>();
  terminated = false;
  /** Every request posted by the client, for protocol assertions. */
  readonly requests: CogWorkerDecodeRequest[] = [];

  constructor(private readonly fetcher: RangeFetcher) {}

  postMessage(message: unknown): void {
    const request = message as CogWorkerDecodeRequest;
    this.requests.push(request);
    void runCogWorkerJob(request, this.fetcher).then((response) => {
      queueMicrotask(() => {
        for (const listener of this.listeners) listener({ data: response });
      });
    });
  }

  addEventListener(
    _type: 'message',
    listener: (event: { data: unknown }) => void,
  ): void {
    this.listeners.add(listener);
  }

  removeEventListener(
    _type: 'message',
    listener: (event: { data: unknown }) => void,
  ): void {
    this.listeners.delete(listener);
  }

  terminate(): void {
    this.terminated = true;
  }
}
