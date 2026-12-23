/** The logging calls the modules use. Fastify's logger fits it, and so does consoleLogger below. */
export interface Logger {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

/** JSON lines on stdout and stderr, for processes that run without Fastify. */
export function consoleLogger(): Logger {
  const write = (level: string) => (details: object, message: string) => {
    const { err, ...rest } = details as { err?: unknown };
    const line = { level, time: new Date().toISOString(), message, ...rest, ...(err ? { err: String(err) } : {}) };
    (level === "info" ? console.log : console.error)(JSON.stringify(line));
  };
  return { info: write("info"), warn: write("warn"), error: write("error") };
}
