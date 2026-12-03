import { logger } from './logger';

interface QueueTask {
  name: string;
  run: () => Promise<void>;
  retriesLeft: number;
}

/**
 * Lightweight bounded-concurrency async background queue with exponential retry.
 * Keeps heavy media downloads, Supabase Storage uploads, and Gemini Vision calls
 * off the hot WhatsApp message-processing path.
 */
export class AsyncJobQueue {
  private readonly concurrency: number;
  private running = 0;
  private readonly queue: QueueTask[] = [];

  constructor(concurrency = 2) {
    this.concurrency = Math.max(1, concurrency);
  }

  enqueue(name: string, run: () => Promise<void>, retries = 2): void {
    this.queue.push({ name, run, retriesLeft: retries });
    this.drain();
  }

  getStats(): { pending: number; running: number } {
    return { pending: this.queue.length, running: this.running };
  }

  private drain(): void {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.running++;
      void this.execute(task);
    }
  }

  private async execute(task: QueueTask): Promise<void> {
    try {
      await task.run();
    } catch (err) {
      if (task.retriesLeft > 0) {
        const delayMs = (3 - task.retriesLeft) * 3000;
        logger.warn({ task: task.name, retriesLeft: task.retriesLeft, delayMs, err }, 'Background job failed; retrying');
        setTimeout(() => {
          this.queue.push({ ...task, retriesLeft: task.retriesLeft - 1 });
          this.drain();
        }, delayMs);
      } else {
        logger.error({ task: task.name, err }, 'Background job permanently failed');
      }
    } finally {
      this.running--;
      this.drain();
    }
  }
}

export const backgroundQueue = new AsyncJobQueue(2);
