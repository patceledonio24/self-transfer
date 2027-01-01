/**
 * Limits failed sign-ins per username and overall. Client addresses are not used: behind
 * Tailscale Serve and Docker, every request seems to come from the same one.
 */
export class LoginLimiter {
  private attempts = new Map<string, number[]>()

  constructor(
    private perUser = 8,
    private overall = 60,
    private windowMs = 15 * 60 * 1000,
  ) {}

  /** Counts the attempt up front, so parallel guesses cannot slip through. */
  tryAcquire(username: string, now = Date.now()): boolean {
    for (const [key, times] of this.attempts) {
      const recent = times.filter((t) => now - t < this.windowMs)
      if (recent.length) this.attempts.set(key, recent)
      else this.attempts.delete(key)
    }
    const mine = this.attempts.get(username) ?? []
    const total = [...this.attempts.values()].reduce((n, times) => n + times.length, 0)
    if (mine.length >= this.perUser || total >= this.overall) return false
    this.attempts.set(username, [...mine, now])
    return true
  }

  succeeded(username: string): void {
    this.attempts.delete(username)
  }
}
