// Terminal output buffer for Agent context reading (DO-side)

export class TerminalContext {
  private chunks: string[] = [];
  private head = 0;
  private length = 0;

  appendOutput(chunk: string): void {
    if (!chunk) return;
    const limit = 50_000;
    if (chunk.length >= limit) {
      this.chunks = [chunk.slice(-limit)];
      this.head = 0;
      this.length = limit;
      return;
    }
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.length > limit) {
      const first = this.chunks[this.head];
      const excess = this.length - limit;
      if (first.length > excess) {
        this.chunks[this.head] = first.slice(excess);
        this.length = limit;
      } else {
        this.length -= first.length;
        this.chunks[this.head++] = '';
      }
    }
    if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  snapshot(lastLines: number = 200, maxChars: number = 16000): string {
    const lines = this.chunks.join('').split('\n');
    const start = Math.max(0, lines.length - lastLines);
    const content = lines.slice(start).join('\n').trimEnd();
    if (content.length <= maxChars) return content;
    return '... [终端前序输出已省略] ...\n' + content.slice(-maxChars);
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.length = 0;
  }
}
