/**
 * Tracks emergency stop signals outside the session LaneQueue so active
 * agent loops and in-flight tool calls can be halted immediately without waiting in line.
 */
export class KillSwitch {
  private readonly stoppedSessions = new Set<string>();
  private readonly childToParent = new Map<string, string>();
  private readonly controllers = new Map<string, AbortController>();
  private globalStop = false;

  registerParent(childSessionId: string, parentSessionId: string): void {
    this.childToParent.set(childSessionId, parentSessionId);
  }

  unregisterChild(childSessionId: string): void {
    this.childToParent.delete(childSessionId);
  }

  startTurn(sessionId: string): AbortController {
    const controller = new AbortController();
    if (this.isActive(sessionId)) {
      controller.abort();
    }
    this.controllers.set(sessionId, controller);
    return controller;
  }

  getSignal(sessionId: string): AbortSignal | undefined {
    return this.controllers.get(sessionId)?.signal;
  }

  endTurn(sessionId: string): void {
    this.controllers.delete(sessionId);
    this.stoppedSessions.delete(sessionId);
  }

  trigger(sessionId?: string): void {
    if (sessionId) {
      this.stoppedSessions.add(sessionId);
      for (const [id, controller] of this.controllers) {
        if (id === sessionId || this.isActive(id)) {
          controller.abort();
        }
      }
    } else {
      this.globalStop = true;
      for (const controller of this.controllers.values()) {
        controller.abort();
      }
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
