import { redact } from "../redact.ts";
import { startWakeServer } from "./server.ts";

try {
  const wake = await startWakeServer({ env: process.env });
  process.stderr.write(`t3-mcp-events-wake server listening on http://${wake.host}:${wake.port}\n`);
  const stop = (signal: string) => {
    process.stderr.write(`received ${signal}; shutting down\n`);
    wake.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
} catch (error) {
  process.stderr.write(`t3-mcp-events-wake server failed to start: ${error instanceof Error ? redact(error.message, []) : "unknown error"}\n`);
  process.exit(1);
}
