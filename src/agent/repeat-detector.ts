export class RepeatDetector {
  private lastSignature: string | null = null;
  private count = 0;

  constructor(private readonly threshold = 3) {}

  
  record(toolName: string, args: unknown): boolean {
    const signature = `${toolName}:${JSON.stringify(args ?? {})}`;

    if (signature === this.lastSignature) {
      this.count += 1;
    } else {
      this.lastSignature = signature;
      this.count = 1;
    }

    return this.count >= this.threshold;
  }

  reset(): void {
    this.lastSignature = null;
    this.count = 0;
  }
}