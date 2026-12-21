import {
  ReadBuffer,
  serializeMessage,
  type JSONRPCMessage,
  type Transport,
} from '@modelcontextprotocol/client';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * An MCP client transport over a server process that the test starts itself. The SDK's own stdio
 * transport hides the process, so a test could neither read the raw stdout nor close stderr.
 */
export class ProcessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  /** Everything the process wrote, as it arrived. */
  stdout = '';
  stderr = '';
  private readonly buffer = new ReadBuffer();
  private child: ChildProcessWithoutNullStreams | undefined;
  private status: Promise<number | null> | undefined;
  private readonly args: string[];
  private readonly env: Record<string, string>;

  constructor(args: string[], env: Record<string, string>) {
    this.args = args;
    this.env = env;
  }

  start(): Promise<void> {
    const child = spawn(process.execPath, this.args, { env: this.env });
    this.child = child;
    this.status = new Promise((resolve) => {
      child.on('close', (status) => {
        resolve(status);
        this.onclose?.();
      });
    });
    child.stderr.setEncoding('utf8').on('data', (c: string) => {
      this.stderr += c;
    });
    child.stdout.on('data', (chunk: Buffer) => {
      this.stdout += chunk.toString('utf8');
      this.buffer.append(chunk);
      for (
        let m = this.buffer.readMessage();
        m;
        m = this.buffer.readMessage()
      ) {
        this.onmessage?.(m);
      }
    });
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    this.child?.stdin.write(serializeMessage(message));
    return Promise.resolve();
  }

  /** Closes the reading end of the server's stderr, as a client that is gone does. */
  closeStderr(): void {
    this.child?.stderr.destroy();
  }

  /** Ends stdin, and waits until the process has stopped. */
  async close(): Promise<void> {
    this.child?.stdin.end();
    await this.status;
  }

  /** The exit status, once the process has stopped. */
  async exitStatus(): Promise<number | null> {
    return (await this.status) ?? null;
  }
}
