/**
 * HTTP entry point: `node dist/main.js` (or `pnpm dev`). Serves the chat API and page on PORT.
 * Diagnostics go to stderr; API keys are never logged.
 */
import { createAssistant } from './assistant-factory.js';
import { loadAssistantConfig } from './config.js';
import { createApp } from './http/app.js';
import { startServer } from './http/server.js';
import { InMemorySessionStore } from './sessions/store.js';
import { Telemetry } from './telemetry/telemetry.js';

async function main(): Promise<void> {
  const config = loadAssistantConfig(process.env);
  const sessions = new InMemorySessionStore();
  const assistant = await createAssistant({ env: process.env, sessions });
  const telemetry = new Telemetry();
  const app = createApp({ assistant, telemetry, sessions, trustProxy: config.trustProxy });

  startServer(app, config.port, {
    onListen: (info) => {
      const host = info.family === 'IPv6' ? `[${info.address}]` : info.address;
      console.error(
        JSON.stringify({
          event: 'listening',
          url: `http://${host === '[::]' || host === '0.0.0.0' ? 'localhost' : host}:${info.port}`,
          provider: assistant.provider.name,
          model: assistant.provider.model,
          timezone: config.timezone,
        }),
      );
    },
    onShutdown: () => assistant.close(),
  });
}

main().catch((error: unknown) => {
  // Config and provider errors name the variable, never its value.
  console.error(error instanceof Error ? error.message : 'The assistant failed to start.');
  process.exitCode = 1;
});
