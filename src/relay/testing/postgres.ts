// A real Postgres for the relay tests. It uses CERASE_RELAY_TEST_DATABASE_URL
// when set, otherwise it starts postgres:17-alpine in Docker. Every test file
// gets its own database, dropped at the end, and every connection goes through
// a TCP proxy that can refuse connections or drop notifications.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect as connectSocket, createServer, type Server, type Socket } from "node:net";
import { Client, Pool, type QueryResultRow } from "pg";

export interface PostgresProxy {
  readonly url: string;
  readonly droppedNotifications: number;
  stop(): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface TestPostgres {
  readonly databaseName: string;
  readonly directUrl: string;
  readonly url: string;
  readonly droppedNotifications: number;
  proxy(options?: { blockNotifications?: boolean }): Promise<PostgresProxy>;
  stop(): Promise<void>;
  start(): Promise<void>;
  query<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]>;
  allRowsAsText(): Promise<string[]>;
  close(): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function withHostPort(url: string, host: string, port: number): string {
  const parsed = new URL(url);
  parsed.hostname = host;
  parsed.port = String(port);
  return parsed.toString();
}

async function connectAdmin(url: string): Promise<Client> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  await client.connect();
  return client;
}

async function waitForPostgres(url: string, timeoutMs: number): Promise<Client> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      return await connectAdmin(url);
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) {
        throw new Error("postgres did not accept queries in time", { cause: lastError });
      }
      await delay(100);
    }
  }
}

function startContainer(): { adminUrl: string; containerName: string } {
  const containerName = `cerase-relay-test-${randomBytes(6).toString("hex")}`;
  const password = randomBytes(24).toString("base64url");
  try {
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "-d",
        "-p",
        "127.0.0.1::5432",
        "-e",
        "POSTGRES_PASSWORD",
        "--name",
        containerName,
        "postgres:17-alpine",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, POSTGRES_PASSWORD: password },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const portOutput = execFileSync("docker", ["port", containerName, "5432/tcp"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const match = /127\.0\.0\.1:(\d+)/.exec(portOutput);
    if (!match) throw new Error("docker did not publish a local port for postgres");
    const port = Number(match[1]);
    const adminUrl = `postgres://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres`;
    return { adminUrl, containerName };
  } catch (error) {
    removeContainer(containerName);
    throw error;
  }
}

function removeContainer(containerName: string): void {
  try {
    execFileSync("docker", ["rm", "-f", "-v", containerName], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // The container is already gone.
  }
}

async function createProxy(targetUrl: string, options: { blockNotifications?: boolean }): Promise<PostgresProxy> {
  const target = new URL(targetUrl);
  const targetHost = target.hostname;
  const targetPort = Number(target.port || "5432");
  const blockNotifications = options.blockNotifications ?? false;
  const sockets = new Set<Socket>();
  let listening = false;
  let closed = false;
  let dropped = 0;

  const server: Server = createServer((client) => {
    if (!listening || closed) {
      client.destroy();
      return;
    }
    sockets.add(client);
    const upstream = connectSocket({ host: targetHost, port: targetPort });
    sockets.add(upstream);

    const destroyBoth = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", destroyBoth);
    upstream.on("error", destroyBoth);
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      client.destroy();
    });

    client.on("data", (chunk) => {
      if (!upstream.destroyed) upstream.write(chunk);
    });

    if (!blockNotifications) {
      upstream.on("data", (chunk) => {
        if (!client.destroyed) client.write(chunk);
      });
      return;
    }

    let buffered = Buffer.alloc(0);
    upstream.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 5) {
        const type = buffered[0]!;
        const length = buffered.readInt32BE(1);
        if (length < 4) {
          if (!client.destroyed) client.write(buffered);
          buffered = Buffer.alloc(0);
          return;
        }
        const total = 1 + length;
        if (buffered.length < total) return;
        const message = buffered.subarray(0, total);
        buffered = buffered.subarray(total);
        if (type === 0x41) {
          dropped += 1;
          continue;
        }
        if (!client.destroyed) client.write(message);
      }
    });
  });

  let port = 0;

  async function listen(requestedPort: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        listening = true;
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, "127.0.0.1");
    });
  }

  await listen(0);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("proxy did not get a port");
  port = address.port;
  const proxyUrl = withHostPort(targetUrl, "127.0.0.1", port);

  async function stop(): Promise<void> {
    if (!listening) return;
    listening = false;
    for (const socket of [...sockets]) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  async function start(): Promise<void> {
    if (closed) throw new Error("postgres proxy is closed");
    if (listening) return;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await listen(port);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 19) throw error;
        await delay(25);
      }
    }
  }

  return {
    url: proxyUrl,
    get droppedNotifications() {
      return dropped;
    },
    stop,
    start,
    async close() {
      if (closed) return;
      closed = true;
      await stop();
    },
  };
}

export async function startPostgres(): Promise<TestPostgres> {
  const externalUrl = process.env.CERASE_RELAY_TEST_DATABASE_URL;
  let adminUrl: string;
  let containerName: string | null = null;
  let admin: Client | undefined;
  let pool: Pool | undefined;
  let databaseName: string | null = null;
  const proxies: PostgresProxy[] = [];
  let defaultProxy: PostgresProxy | undefined;
  let closed = false;

  try {
    if (externalUrl) {
      adminUrl = externalUrl;
      admin = await connectAdmin(adminUrl);
    } else {
      const started = startContainer();
      adminUrl = started.adminUrl;
      containerName = started.containerName;
      admin = await waitForPostgres(adminUrl, 30000);
    }

    databaseName = `cerase_relay_test_${randomBytes(6).toString("hex")}`;
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
    const directUrl = withDatabase(adminUrl, databaseName);
    pool = new Pool({ connectionString: directUrl, max: 2 });

    defaultProxy = await createProxy(directUrl, {});
    proxies.push(defaultProxy);

    async function query<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]> {
      if (!pool) throw new Error("postgres test helper is closed");
      const result = await pool.query<T>(sql, params as unknown[] | undefined);
      return result.rows;
    }

    async function allRowsAsText(): Promise<string[]> {
      const tables = await query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
         ORDER BY table_name`,
      );
      const rows: string[] = [];
      for (const { table_name } of tables) {
        const tableRows = await query<{ row: string }>(
          `SELECT row_to_json(t)::text AS row FROM "public".${quoteIdentifier(table_name)} t`,
        );
        for (const { row } of tableRows) rows.push(row);
      }
      return rows;
    }

    const helper: TestPostgres = {
      databaseName,
      directUrl,
      get url() {
        return defaultProxy!.url;
      },
      get droppedNotifications() {
        return defaultProxy!.droppedNotifications;
      },
      async proxy(options) {
        const proxy = await createProxy(directUrl, options ?? {});
        proxies.push(proxy);
        return proxy;
      },
      stop: () => defaultProxy!.stop(),
      start: () => defaultProxy!.start(),
      query,
      allRowsAsText,
      async close() {
        if (closed) return;
        closed = true;
        const errors: unknown[] = [];
        for (const proxy of proxies) {
          try {
            await proxy.close();
          } catch (error) {
            errors.push(error);
          }
        }
        if (pool) {
          try {
            await pool.end();
          } catch (error) {
            errors.push(error);
          }
        }
        if (admin && databaseName) {
          try {
            await admin.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
               WHERE datname = $1 AND pid <> pg_backend_pid()`,
              [databaseName],
            );
            await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)} WITH (FORCE)`);
          } catch (error) {
            errors.push(error);
          }
        }
        if (admin) {
          try {
            await admin.end();
          } catch (error) {
            errors.push(error);
          }
        }
        if (containerName) removeContainer(containerName);
        if (errors.length > 0) throw errors[0];
      },
    };
    return helper;
  } catch (error) {
    if (pool) await pool.end().catch(() => {});
    if (admin) await admin.end().catch(() => {});
    if (containerName) removeContainer(containerName);
    throw error;
  }
}
