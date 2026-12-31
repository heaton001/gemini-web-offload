export class JobScheduler {
  constructor({ maxQueue = 16, now = Date.now } = {}) {
    this.maxQueue = maxQueue;
    this.now = now;
    this.queue = [];
    this.active = null;
    this.completed = new Map();
    this.generation = 0;
  }

  enqueue(id, run, timeoutMs, deadline = Date.now() + timeoutMs) {
    if (this.active?.id === id || this.queue.some((job) => job.id === id) || this.completed.has(id)) {
      throw new Error('Duplicate job id.');
    }
    if (this.queue.length + Number(Boolean(this.active)) >= this.maxQueue + 1) {
      throw new Error('Gemini job queue is full.');
    }
    if (deadline <= Date.now()) return Promise.reject(new Error(`Gemini job timed out (${id}).`));
    return new Promise((resolve, reject) => {
      const job = { id, run, resolve, reject, timeoutMs, deadline, queuedAt: this.now() };
      job.timer = setTimeout(() => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        this.complete(id, 'error');
        reject(new Error(`Gemini job timed out (${id}).`));
      }, Math.max(0, deadline - Date.now()));
      this.queue.push(job);
      this.pump();
    });
  }

  pump() {
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) return;
    clearTimeout(job.timer);
    const remainingMs = Math.max(0, job.deadline - Date.now());
    const entry = {
      ...job,
      leaseId: `lease_${++this.generation}`,
      startedAt: this.now(),
      controller: new AbortController(),
      settled: false,
    };
    this.active = entry;
    entry.timer = setTimeout(() => {
      const error = new Error(`Gemini job timed out (${entry.id}).`);
      entry.controller.abort(error);
      entry.rejectAfterAbort = error;
    }, remainingMs);
    Promise.resolve().then(() => entry.run({ id: entry.id, leaseId: entry.leaseId, signal: entry.controller.signal })).then(
      (value) => this.finish(entry, entry.rejectAfterAbort ? 'reject' : 'resolve', entry.rejectAfterAbort || value),
      (error) => this.finish(entry, 'reject', entry.rejectAfterAbort || error),
    );
  }

  complete(id, status, leaseId) {
    this.completed.set(id, { leaseId, status, at: this.now() });
    while (this.completed.size > 128) this.completed.delete(this.completed.keys().next().value);
  }

  finish(entry, method, value) {
    if (entry.settled || this.active !== entry) return false;
    entry.settled = true;
    clearTimeout(entry.timer);
    this.active = null;
    this.complete(entry.id, method === 'resolve' ? 'done' : 'error', entry.leaseId);
    entry[method](value);
    this.pump();
    return true;
  }

  cancel(id, leaseId, error = new Error('Gemini job canceled.')) {
    if (this.active?.id === id) {
      const entry = this.active;
      if (leaseId && leaseId !== entry.leaseId) return false;
      entry.controller.abort(error);
      entry.rejectAfterAbort = error;
      return true;
    }
    const index = this.queue.findIndex((job) => job.id === id);
    if (index < 0) return false;
    const [job] = this.queue.splice(index, 1);
    clearTimeout(job.timer);
    this.complete(id, 'canceled');
    job.reject(error);
    return true;
  }


  snapshot() {
    return { active: this.active?.id || null, queue: this.queue.map((job) => job.id), completed: this.completed.size };
  }
}
