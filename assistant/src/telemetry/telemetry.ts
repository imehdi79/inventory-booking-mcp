/**
 * Per-turn telemetry: one JSON line per person message, plus an in-memory aggregate for
 * GET /metrics and the evals.
 *
 * Privacy rule: a log line is built field by field from an allowlist, so nothing that is not
 * listed here can reach the logs, whatever a trace object happens to carry. Message text, tool
 * arguments, guest names, replies and secrets are never logged. Session ids are hashed, because a
 * session id is enough to continue someone's conversation.
 */
import { createHash } from 'node:crypto';
import type { LlmCallTrace, ToolCallTrace, TurnTrace } from '../types.js';

/** Receives one finished line, without the trailing newline. */
export type LogWriter = (line: string) => void;

export interface TurnLogLine {
  event: 'turn';
  requestId: string;
  sessionHash: string;
  provider: string;
  /** Model of the last LLM call, or null when the turn made none. */
  model: string | null;
  startedAt: string;
  latencyMs: number;
  llmCalls: LlmCallTrace[];
  toolCalls: ToolCallTrace[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number | null;
  stoppedBecause: TurnTrace['stoppedBecause'] | null;
}

export interface FailureLogLine {
  event: 'turn_failed';
  requestId: string;
  sessionHash: string;
  latencyMs: number;
  /** A fixed category, never an error message (those can echo input). */
  errorKind: 'assistant_error';
}

export interface TurnFailure {
  requestId: string;
  sessionId: string;
  latencyMs: number;
}

export interface LatencyStats {
  p50: number | null;
  p95: number | null;
  mean: number | null;
  max: number | null;
}

export interface MetricsSnapshot {
  turns: number;
  failedTurns: number;
  latencyMs: LatencyStats;
  cost: {
    totalUsd: number;
    meanUsd: number | null;
    /** Turns whose cost is unknown (model not in the price table); left out of the totals. */
    turnsWithUnknownCost: number;
  };
  tokens: { input: number; output: number };
  llmCalls: number;
  toolCalls: { total: number; errors: number; errorRate: number | null };
  stoppedBecause: Record<string, number>;
  /** How many recent turns the percentiles cover. */
  latencyWindow: number;
}

/** Nearest-rank percentile of unsorted values; null for an empty list. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(Math.max(p, 0), 100) / 100) * sorted.length);
  return sorted[Math.max(rank, 1) - 1] ?? null;
}

/** Short, stable, one-way id for a session, so log lines can be grouped without the real id. */
export function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

function llmCallLine(c: LlmCallTrace): LlmCallTrace {
  return {
    model: c.model,
    inputTokens: c.inputTokens,
    outputTokens: c.outputTokens,
    cacheReadTokens: c.cacheReadTokens,
    cacheWriteTokens: c.cacheWriteTokens,
    latencyMs: c.latencyMs,
    costUsd: c.costUsd,
    stopReason: c.stopReason,
  };
}

function toolCallLine(c: ToolCallTrace): ToolCallTrace {
  const line: ToolCallTrace = { name: c.name, latencyMs: c.latencyMs, ok: c.ok };
  if (c.errorKind !== undefined) line.errorKind = c.errorKind;
  return line;
}

/** The log line for a trace: only allowlisted fields, copied one by one. */
export function toLogLine(trace: TurnTrace): TurnLogLine {
  const last = trace.llmCalls.at(-1);
  return {
    event: 'turn',
    requestId: trace.requestId,
    sessionHash: hashSessionId(trace.sessionId),
    provider: trace.provider,
    model: last ? last.model : null,
    startedAt: trace.startedAt,
    latencyMs: trace.latencyMs,
    llmCalls: trace.llmCalls.map(llmCallLine),
    toolCalls: trace.toolCalls.map(toolCallLine),
    totalInputTokens: trace.totalInputTokens,
    totalOutputTokens: trace.totalOutputTokens,
    totalCostUsd: trace.totalCostUsd,
    stoppedBecause: trace.stoppedBecause ?? null,
  };
}

/** Running totals over turns. Percentiles use a bounded window of the most recent turns. */
export class MetricsAggregator {
  private readonly latencies: number[] = [];
  private turns = 0;
  private failedTurns = 0;
  private latencySum = 0;
  private latencyMax: number | null = null;
  private costUsd = 0;
  private costedTurns = 0;
  private unknownCost = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private llmCalls = 0;
  private toolCalls = 0;
  private toolErrors = 0;
  private readonly stopped = new Map<string, number>();

  constructor(private readonly window = 1000) {}

  add(trace: TurnTrace): void {
    this.turns += 1;
    this.addLatency(trace.latencyMs);
    if (trace.totalCostUsd === null) {
      this.unknownCost += 1;
    } else {
      this.costUsd += trace.totalCostUsd;
      this.costedTurns += 1;
    }
    this.inputTokens += trace.totalInputTokens;
    this.outputTokens += trace.totalOutputTokens;
    this.llmCalls += trace.llmCalls.length;
    this.toolCalls += trace.toolCalls.length;
    this.toolErrors += trace.toolCalls.filter((c) => !c.ok).length;
    if (trace.stoppedBecause) {
      this.stopped.set(trace.stoppedBecause, (this.stopped.get(trace.stoppedBecause) ?? 0) + 1);
    }
  }

  addFailure(latencyMs: number): void {
    this.failedTurns += 1;
    this.addLatency(latencyMs);
  }

  snapshot(): MetricsSnapshot {
    const timed = this.turns + this.failedTurns;
    return {
      turns: this.turns,
      failedTurns: this.failedTurns,
      latencyMs: {
        p50: percentile(this.latencies, 50),
        p95: percentile(this.latencies, 95),
        mean: timed === 0 ? null : this.latencySum / timed,
        max: this.latencyMax,
      },
      cost: {
        totalUsd: this.costUsd,
        meanUsd: this.costedTurns === 0 ? null : this.costUsd / this.costedTurns,
        turnsWithUnknownCost: this.unknownCost,
      },
      tokens: { input: this.inputTokens, output: this.outputTokens },
      llmCalls: this.llmCalls,
      toolCalls: {
        total: this.toolCalls,
        errors: this.toolErrors,
        errorRate: this.toolCalls === 0 ? null : this.toolErrors / this.toolCalls,
      },
      stoppedBecause: Object.fromEntries(this.stopped),
      latencyWindow: this.latencies.length,
    };
  }

  private addLatency(ms: number): void {
    this.latencySum += ms;
    this.latencyMax = this.latencyMax === null ? ms : Math.max(this.latencyMax, ms);
    this.latencies.push(ms);
    if (this.latencies.length > this.window) this.latencies.shift();
  }
}

export interface TelemetryOptions {
  /** Where lines go. Defaults to stderr (stdout may be a protocol channel). */
  write?: LogWriter;
  aggregator?: MetricsAggregator;
}

const stderrWriter: LogWriter = (line) => {
  process.stderr.write(`${line}\n`);
};

/**
 * The sink the edges (HTTP API, CLI, evals) call once per turn. The agent loop only builds the
 * TurnTrace; it does not record it, so a turn is never counted twice.
 */
export class Telemetry {
  readonly aggregator: MetricsAggregator;
  private readonly write: LogWriter;

  constructor(options: TelemetryOptions = {}) {
    this.write = options.write ?? stderrWriter;
    this.aggregator = options.aggregator ?? new MetricsAggregator();
  }

  record(trace: TurnTrace): void {
    this.aggregator.add(trace);
    this.emit(toLogLine(trace));
  }

  recordFailure(failure: TurnFailure): void {
    this.aggregator.addFailure(failure.latencyMs);
    const line: FailureLogLine = {
      event: 'turn_failed',
      requestId: failure.requestId,
      sessionHash: hashSessionId(failure.sessionId),
      latencyMs: failure.latencyMs,
      errorKind: 'assistant_error',
    };
    this.emit(line);
  }

  metrics(): MetricsSnapshot {
    return this.aggregator.snapshot();
  }

  private emit(line: TurnLogLine | FailureLogLine): void {
    try {
      this.write(JSON.stringify(line));
    } catch {
      // Logging must never break a turn.
    }
  }
}
