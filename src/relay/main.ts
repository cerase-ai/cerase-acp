// The relay process: read settings, start both servers, and shut down cleanly
// on SIGTERM or SIGINT.

import { makeLogger } from "../logger.js";
import { startRelay } from "./app.js";
import { readSettings, SettingsError } from "./settings.js";

const logger = makeLogger("cerase-acp.relay");

function safeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) return code;
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(error.name)) return error.name;
  }
  return "unknown";
}

function loadSettings(): ReturnType<typeof readSettings> {
  try {
    return readSettings(process.env);
  } catch (error) {
    if (error instanceof SettingsError) {
      process.stderr.write(`invalid relay settings: ${error.names.join(", ")}\n`);
      process.exit(2);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const settings = loadSettings();
  const app = await startRelay({ settings, apis: {}, log: logger });
  logger.info({ copy: settings.copy, port: app.port, adminPort: app.adminPort }, "relay started");

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      process.exit(1);
    }
    shuttingDown = true;
    logger.info({ signal }, "relay shutting down");
    try {
      await app.drain();
      await app.stop();
      process.exit(0);
    } catch (error) {
      logger.error({ error: safeError(error) }, "relay shutdown failed");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error) => {
  if (error instanceof SettingsError) {
    process.stderr.write(`invalid relay settings: ${error.names.join(", ")}\n`);
    process.exit(2);
  }
  logger.error({ error: safeError(error) }, "relay failed to start");
  process.exit(1);
});
