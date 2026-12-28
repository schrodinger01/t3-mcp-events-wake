import type { CfSqlStorage } from "../cf/cf-types.ts";
import type { SyncResult } from "../cf/worker-types.ts";
import type { Clock } from "../clock.ts";

export const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const DEFAULT_SYNC_INTERVAL_MS = 25 * 60_000;
const ALARM_KEY = "alarm_at";
const ALARM_RETRIES = 6;

/** Runs at most one sync at a time. Callers that arrive meanwhile share one trailing run. */
export class SyncQueue {
  private readonly run: () => Promise<SyncResult>;
  private active: Promise<SyncResult> | undefined;
  private trailing: Promise<SyncResult> | undefined;

  constructor(run: () => Promise<SyncResult>) {
    this.run = run;
  }

  request(): Promise<SyncResult> {
    if (this.trailing) return this.trailing;
    if (!this.active) return this.start();
    this.trailing = this.active
      .catch(() => undefined)
      .then(() => {
        this.trailing = undefined;
        return this.start();
      });
    return this.trailing;
  }

  async idle(): Promise<void> {
    while (this.active || this.trailing) {
      await (this.trailing ?? this.active)?.catch(() => undefined);
    }
  }

  private start(): Promise<SyncResult> {
    const current = (async () => this.run())().finally(() => {
      this.active = undefined;
    });
    this.active = current;
    return current;
  }
}

export type SchedulerOptions = {
  sql: CfSqlStorage;
  clock: Clock;
  tick: () => Promise<unknown>;
  periodicEnabled: () => boolean;
  intervalMs?: number;
  log: (line: string) => void;
};

/** Persisted single-slot alarm plus the periodic sync timer that replaces the Worker cron. */
export class SyncScheduler {
  private readonly options: SchedulerOptions;
  private alarmTimer: NodeJS.Timeout | undefined;
  private periodicTimer: NodeJS.Timeout | undefined;
  private generation = 0;
  private retries = 0;
  private started = false;
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.options = options;
    options.sql.exec("CREATE TABLE IF NOT EXISTS _node_runtime_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  alarmAt(): number | null {
    const row = this.options.sql.exec("SELECT value FROM _node_runtime_meta WHERE key = ?", ALARM_KEY).toArray()[0];
    if (!row) return null;
    const value = Number(row.value);
    return Number.isFinite(value) ? value : null;
  }

  scheduleAlarm(epochMs: number): void {
    if (!Number.isFinite(epochMs)) throw new Error("alarm time must be a finite number");
    this.retries = 0;
    this.setAlarm(epochMs);
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const saved = this.alarmAt();
    if (saved !== null) this.arm(saved);
    const interval = Math.min(this.options.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS, MAX_TIMER_DELAY_MS);
    this.periodicTimer = setInterval(() => {
      if (!this.options.periodicEnabled()) return;
      this.options.tick().catch(() => this.options.log("periodic sync failed"));
    }, interval);
  }

  /** Clears timers. A pending alarm stays in SQLite for the next start. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.alarmTimer);
    clearInterval(this.periodicTimer);
    this.alarmTimer = undefined;
    this.periodicTimer = undefined;
  }

  private setAlarm(epochMs: number): void {
    this.generation += 1;
    this.options.sql.exec(
      "INSERT INTO _node_runtime_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ALARM_KEY,
      String(epochMs),
    );
    if (this.started && !this.stopped) this.arm(epochMs);
  }

  private arm(epochMs: number): void {
    clearTimeout(this.alarmTimer);
    const delay = Math.max(0, epochMs - this.options.clock.now());
    this.alarmTimer = setTimeout(
      () => {
        this.alarmTimer = undefined;
        if (this.stopped) return;
        if (epochMs > this.options.clock.now()) this.arm(epochMs);
        else this.fire().catch(() => this.options.log("alarm bookkeeping failed"));
      },
      Math.min(delay, MAX_TIMER_DELAY_MS),
    );
  }

  private async fire(): Promise<void> {
    const generation = this.generation;
    let failed = false;
    try {
      await this.options.tick();
    } catch {
      failed = true;
      this.options.log("alarm sync failed");
    }
    // A sync that scheduled a new alarm owns the slot now.
    if (generation !== this.generation) return;
    if (failed && this.stopped) return;
    if (failed && this.retries < ALARM_RETRIES) {
      this.retries += 1;
      this.setAlarm(this.options.clock.now() + 1000 * 2 ** this.retries);
      return;
    }
    this.retries = 0;
    this.options.sql.exec("DELETE FROM _node_runtime_meta WHERE key = ?", ALARM_KEY);
  }
}
