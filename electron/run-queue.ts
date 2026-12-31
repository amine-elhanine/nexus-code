// Sequential FIFO run queue shared by background work (scheduled jobs today,
// channel/gateway runs later). Pure Node — no Electron imports so the
// headless daemon and unit tests can use it directly.
//
// One run at a time by default: unattended agent runs are expensive and
// touch the same workspace/store, so they must not stampede each other.
// Each task receives an AbortSignal; cancel() aborts a running task and
// removes a queued one, rejecting its promise with RunQueueCancelledError.

export class RunQueueCancelledError extends Error {
  constructor(message = "Run cancelled") {
    super(message);
    this.name = "RunQueueCancelledError";
  }
}

export type RunQueueItemStatus = "queued" | "running";

export type RunQueueItemInfo = {
  id: string;
  label?: string;
  status: RunQueueItemStatus;
  enqueuedAt: string;
  startedAt?: string;
};

export type RunQueueEvent =
  | { type: "queued"; id: string; label?: string }
  | { type: "started"; id: string; label?: string }
  | { type: "completed"; id: string; label?: string }
  | { type: "failed"; id: string; label?: string; error: string }
  | { type: "cancelled"; id: string; label?: string };

export type RunQueueTask<T> = {
  id: string;
  label?: string;
  run: (context: { id: string; signal: AbortSignal }) => Promise<T>;
};

type InternalItem = {
  id: string;
  label?: string;
  status: RunQueueItemStatus;
  enqueuedAt: string;
  startedAt?: string;
  cancelEmitted?: boolean;
  controller: AbortController;
  run: (context: { id: string; signal: AbortSignal }) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

export class RunQueue {
  private readonly concurrency: number;
  private readonly onEvent?: (event: RunQueueEvent) => void;
  private readonly items = new Map<string, InternalItem>();
  private readonly order: string[] = [];
  private readonly running = new Set<string>();
  private readonly idleWaiters: Array<() => void> = [];
  private _active = 0;

  constructor(options: { concurrency?: number; onEvent?: (event: RunQueueEvent) => void } = {}) {
    const concurrency = Number(options.concurrency ?? 1);
    this.concurrency = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
    this.onEvent = options.onEvent;
  }

  /** Number of tasks currently executing. */
  get activeCount(): number {
    return this._active;
  }

  /** Number of tasks waiting to start. */
  get queuedCount(): number {
    return this.order.length;
  }

  isActive(id: string): boolean {
    return this.items.has(id);
  }

  enqueue<T>(task: RunQueueTask<T>): Promise<T> {
    const id = String(task.id || "").trim();
    if (!id) return Promise.reject(new Error("RunQueue task id is required."));
    if (this.items.has(id)) {
      return Promise.reject(new Error(`Run "${id}" is already queued or running.`));
    }
    return new Promise<T>((resolve, reject) => {
      const item: InternalItem = {
        id,
        label: task.label,
        status: "queued",
        enqueuedAt: new Date().toISOString(),
        controller: new AbortController(),
        run: task.run as (context: { id: string; signal: AbortSignal }) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      this.items.set(id, item);
      this.order.push(id);
      this.emit({ type: "queued", id, label: item.label });
      void this.drain();
    });
  }

  private emitCancelledOnce(item: InternalItem): void {
    if (item.cancelEmitted) return;
    item.cancelEmitted = true;
    this.emit({ type: "cancelled", id: item.id, label: item.label });
  }

  /** Cancel a queued (removed immediately) or running (aborted) task. */
  cancel(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    if (item.status === "queued") {
      const idx = this.order.indexOf(id);
      if (idx >= 0) this.order.splice(idx, 1);
      this.items.delete(id);
      this.emitCancelledOnce(item);
      item.reject(new RunQueueCancelledError(`Run "${id}" was cancelled before it started.`));
      this.checkIdle();
      return true;
    }
    item.controller.abort();
    this.emitCancelledOnce(item);
    return true;
  }

  /** Cancel everything: queued tasks are rejected, running tasks are aborted. */
  cancelAll(): void {
    for (const id of [...this.order]) this.cancel(id);
    for (const item of this.items.values()) {
      if (item.status === "running") item.controller.abort();
    }
  }

  /** Resolves when the queue is empty and nothing is running. */
  idle(): Promise<void> {
    if (this._active === 0 && this.order.length === 0 && this.items.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  list(): RunQueueItemInfo[] {
    return [...this.items.values()].map((item) => ({
      id: item.id,
      label: item.label,
      status: item.status,
      enqueuedAt: item.enqueuedAt,
      startedAt: item.startedAt,
    }));
  }

  private emit(event: RunQueueEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Telemetry/listener failures must never break scheduling.
    }
  }

  private drain(): void {
    while (this._active < this.concurrency && this.order.length > 0) {
      const id = this.order.shift()!;
      const item = this.items.get(id);
      if (!item || item.status !== "queued") continue;
      item.status = "running";
      item.startedAt = new Date().toISOString();
      this.running.add(id);
      this._active += 1;
      this.emit({ type: "started", id, label: item.label });

      // Defer the actual invocation so enqueue() returns before user work runs.
      Promise.resolve()
        .then(() => item.run({ id, signal: item.controller.signal }))
        .then(
          (value) => {
            const aborted = item.controller.signal.aborted;
            this.finish(item);
            if (aborted) {
              this.emitCancelledOnce(item);
              item.reject(new RunQueueCancelledError(`Run "${id}" was cancelled.`));
            } else {
              this.emit({ type: "completed", id, label: item.label });
              item.resolve(value);
            }
          },
          (error) => {
            const aborted = item.controller.signal.aborted || (error as { name?: string })?.name === "RunQueueCancelledError";
            this.finish(item);
            if (aborted) {
              this.emitCancelledOnce(item);
              item.reject(error instanceof RunQueueCancelledError ? error : new RunQueueCancelledError(`Run "${id}" was cancelled.`));
            } else {
              this.emit({ type: "failed", id, label: item.label, error: error instanceof Error ? error.message : String(error) });
              item.reject(error);
            }
          },
        );
    }
  }

  private finish(item: InternalItem): void {
    this.items.delete(item.id);
    this.running.delete(item.id);
    this._active = Math.max(0, this._active - 1);
    this.checkIdle();
    // Continue draining any tasks that arrived while we were at capacity.
    void this.drain();
  }

  private checkIdle(): void {
    if (this._active === 0 && this.order.length === 0 && this.items.size === 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }
}
