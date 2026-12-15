/**
 * Tracks emergency stop signals outside the session LaneQueue so active
 * agent loops can be halted immediately without waiting in line.
 */
export class KillSwitch {
  private readonly stoppedSessions = new Set<string>();
  private globalStop = false;

  trigger(sessionId?: string): void {
    if (sessionId) {
      this.stoppedSessions.add(sessionId);
    } else {
      this.globalStop = true;
    }
  }

  isActive(sessionId: string): boolean {
    return this.globalStop || this.stoppedSessions.has(sessionId);
  }

  clear(sessionId?: string): void {
    if (sessionId) {
      this.stoppedSessions.delete(sessionId);
    } else {
      this.globalStop = false;
      this.stoppedSessions.clear();
    }
  }
}
