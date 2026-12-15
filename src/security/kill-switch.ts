/**
 * Tracks emergency stop signals outside the session LaneQueue so active
 * agent loops can be halted immediately without waiting in line.
 */
export class KillSwitch {
  private readonly stoppedSessions = new Set<string>();
  private readonly childToParent = new Map<string, string>();
  private globalStop = false;

  registerParent(childSessionId: string, parentSessionId: string): void {
    this.childToParent.set(childSessionId, parentSessionId);
  }

  unregisterChild(childSessionId: string): void {
    this.childToParent.delete(childSessionId);
  }

  trigger(sessionId?: string): void {
    if (sessionId) {
      this.stoppedSessions.add(sessionId);
    } else {
      this.globalStop = true;
    }
  }

  isActive(sessionId: string): boolean {
    if (this.globalStop || this.stoppedSessions.has(sessionId)) {
      return true;
    }
    const parentId = this.childToParent.get(sessionId);
    return parentId ? this.isActive(parentId) : false;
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
