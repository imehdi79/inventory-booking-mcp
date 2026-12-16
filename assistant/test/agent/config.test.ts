import { describe, expect, it } from 'vitest';
import {
  AssistantConfigError,
  DEFAULT_MCP_SERVER_COMMAND,
  loadAssistantConfig,
  PACKAGE_DIR,
} from '../../src/config.js';

describe('loadAssistantConfig', () => {
  it('has defaults for everything', () => {
    expect(loadAssistantConfig({})).toEqual({
      mcpServerCommand: DEFAULT_MCP_SERVER_COMMAND,
      mcpServerCwd: PACKAGE_DIR,
      timezone: 'Europe/Berlin',
      maxToolSteps: 8,
      port: 3000,
      toolTimeoutMs: 15_000,
      trustProxy: false,
    });
    expect(PACKAGE_DIR).toMatch(/assistant\/?$/);
  });

  it('reads the variables, treating blanks as unset', () => {
    expect(
      loadAssistantConfig({
        MCP_SERVER_COMMAND: 'node /app/dist/index.js',
        ASSISTANT_TIMEZONE: 'Asia/Tehran',
        MAX_TOOL_STEPS: '4',
        PORT: '8080',
        TOOL_TIMEOUT_MS: '5000',
        TRUST_PROXY: 'true',
      }),
    ).toMatchObject({
      mcpServerCommand: 'node /app/dist/index.js',
      timezone: 'Asia/Tehran',
      maxToolSteps: 4,
      port: 8080,
      toolTimeoutMs: 5000,
      trustProxy: true,
    });
    expect(loadAssistantConfig({ PORT: ' ', MAX_TOOL_STEPS: '' }).port).toBe(3000);
  });

  it('names the bad variables without echoing their values', () => {
    const run = () =>
      loadAssistantConfig({
        PORT: 'sk-ant-secret',
        ASSISTANT_TIMEZONE: 'Mars/Olympus',
        TRUST_PROXY: 'sometimes',
      });
    expect(run).toThrow(AssistantConfigError);
    expect(run).toThrow(/PORT must be a whole number/);
    expect(run).toThrow(/ASSISTANT_TIMEZONE must be an IANA timezone/);
    expect(run).toThrow(/TRUST_PROXY must be true or false/);
    expect(run).not.toThrow(/sk-ant|Mars|sometimes/);
  });
});
