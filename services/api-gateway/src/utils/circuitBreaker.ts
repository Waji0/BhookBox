export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold?: number;
  resetTimeoutMs?: number;
}

/**
 * 3-State Circuit Breaker protecting downstream microservices:
 * - CLOSED: normal traffic flows; consecutive 5xx/network errors increment counter.
 * - OPEN: trips when failures >= failureThreshold; rejects immediately with 503.
 * - HALF_OPEN: after resetTimeoutMs, allows a probe request; success closes circuit, failure re-opens it.
 */
export class CircuitBreaker {
  public readonly name: string;
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private openedAt = 0;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 15_000;
  }

  getState(): CircuitState {
    if (this.state === "OPEN" && Date.now() - this.openedAt >= this.resetTimeoutMs) {
      this.state = "HALF_OPEN";
    }
    return this.state;
  }

  canRequest(): boolean {
    const current = this.getState();
    return current === "CLOSED" || current === "HALF_OPEN";
  }

  recordSuccess(): void {
    this.failureCount = 0;
    this.state = "CLOSED";
  }

  recordFailure(): void {
    this.failureCount += 1;
    if (this.state === "HALF_OPEN" || this.failureCount >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = Date.now();
    }
  }

  snapshot() {
    return {
      name: this.name,
      state: this.getState(),
      failureCount: this.failureCount,
    };
  }
}
