import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class ForkPool {
  constructor({ size, device }) {
    this.size = size;
    this.device = device;
    this.entries = [];
    this.idle = [];
    this.queue = [];
    this.taskMap = new Map();
    this.nextTaskId = 1;
    this.closing = false;
    this.idCounter = 0;

    for (let i = 0; i < size; i++) this._spawn();
  }

  _spawn() {
    const child = fork(path.join(__dirname, 'fork-worker.mjs'), [], {
      stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
    });
    const entry = { child, busy: false, id: this.idCounter++ };

    child.on('message', (msg) => this._onMessage(entry, msg));
    child.on('error', (err) => console.error(`Fork ${entry.id} error:`, err));
    child.on('exit', (code) => {
      console.log(`Fork ${entry.id} exited (code ${code})`);
      const idx = this.entries.indexOf(entry);
      if (idx !== -1) this.entries.splice(idx, 1);
      const idleIdx = this.idle.indexOf(entry);
      if (idleIdx !== -1) this.idle.splice(idleIdx, 1);
      if (!this.closing) this._spawn();
    });

    this.entries.push(entry);
    this.idle.push(entry);
  }

  _onMessage(entry, msg) {
    if (msg.type === 'warmup_done' || msg.type === 'result' || msg.type === 'done' || msg.type === 'error') {
      const task = this.taskMap.get(msg.taskId);
      if (!task) return;

      entry.busy = false;
      this.taskMap.delete(msg.taskId);
      if (task.timer) clearTimeout(task.timer);
      if (task._cleanupSignal) task._cleanupSignal();
      this.idle.push(entry);
      this._dequeue();

      if (msg.type === 'error') task.reject(new Error(msg.message));
      else task.resolve(msg);
      return;
    }

    if (msg.type === 'chunk') {
      const task = this.taskMap.get(msg.taskId);
      if (task && task.onChunk) task.onChunk(msg);
      return;
    }

    if (msg.type === 'aborted') {
      const task = this.taskMap.get(msg.taskId);
      if (!task) return;
      entry.busy = false;
      this.taskMap.delete(msg.taskId);
      if (task.timer) clearTimeout(task.timer);
      if (task._cleanupSignal) task._cleanupSignal();
      this.idle.push(entry);
      this._dequeue();
    }
  }

  _assign(entry, task) {
    entry.busy = true;
    this.taskMap.set(task.taskId, { entry, ...task });

    if (task.signal) {
      if (task.signal.aborted) {
        this._abortQueued(task);
        return;
      }
      const onAbort = () => {
        entry.child.send({ type: 'abort' });
        this._cleanupTask(task);
        entry.busy = false;
        this.idle.push(entry);
        this._dequeue();
        task.reject(new Error('Request aborted by client'));
      };
      task.signal.addEventListener('abort', onAbort, { once: true });
      task._cleanupSignal = () => task.signal.removeEventListener('abort', onAbort);
    }

    entry.child.send({
      type: 'run',
      taskId: task.taskId,
      text: task.text,
      voice: task.voice,
      speed: task.speed,
      mode: task.mode,
      device: this.device,
      warmup: task.warmup || false,
    });
  }

  _cleanupTask(task) {
    if (task.timer) clearTimeout(task.timer);
    if (task._cleanupSignal) task._cleanupSignal();
    this.taskMap.delete(task.taskId);
  }

  _dequeue() {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const entry = this.idle.shift();
      const task = this.queue.shift();
      this._assign(entry, task);
    }
  }

  _abortQueued(task) {
    const idx = this.queue.indexOf(task);
    if (idx !== -1) this.queue.splice(idx, 1);
    if (task.timer) clearTimeout(task.timer);
    task.reject(new Error('Request aborted by client'));
  }

  runTask(taskDef) {
    return new Promise((resolve, reject) => {
      if (taskDef.signal && taskDef.signal.aborted) {
        reject(new Error('Request aborted by client'));
        return;
      }

      const task = {
        taskId: this.nextTaskId++,
        ...taskDef,
        resolve,
        reject,
        timer: null,
        _cleanupSignal: null,
      };

      if (taskDef.timeout) {
        task.timer = setTimeout(() => {
          this.abortTask(task.taskId);
          reject(new Error('Task timed out'));
        }, taskDef.timeout);
      }

      if (this.closing) {
        if (task.timer) clearTimeout(task.timer);
        reject(new Error('Server shutting down'));
        return;
      }

      const entry = this.idle.shift();
      if (entry) {
        this._assign(entry, task);
      } else {
        this.queue.push(task);
      }
    });
  }

  abortTask(taskId) {
    const task = this.taskMap.get(taskId);
    if (!task) return;
    task.entry.child.send({ type: 'abort' });
    this._cleanupTask(task);
    task.entry.busy = false;
    this.idle.push(task.entry);
    this._dequeue();
    task.reject(new Error('Request aborted'));
  }

  async drain(graceMs) {
    this.closing = true;
    for (const task of this.queue) {
      if (task.timer) clearTimeout(task.timer);
      task.reject(new Error('Server shutting down'));
    }
    this.queue = [];

    const busy = () => this.entries.some(e => e.busy);
    if (!busy()) return;

    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        for (const e of this.entries) {
          if (e.busy) e.child.kill('SIGKILL');
        }
        resolve();
      }, graceMs);

      const poll = () => {
        if (!busy()) { clearTimeout(timer); return resolve(); }
        setTimeout(poll, 100);
      };
      poll();
    });
  }

  async destroy() {
    this.closing = true;
    for (const entry of this.entries) entry.child.kill('SIGTERM');
    this.entries = [];
    this.idle = [];
    this.queue = [];
    this.taskMap.clear();
  }
}

export { ForkPool as WorkerPool };
