// Optional file logging. Console output still goes to stdout/stderr (docker logs); when LOG_DIR is set it
// is also appended to LOG_DIR/teleflac.log, rotated by size and kept for a fixed number of files.
import fs from "node:fs";
import path from "node:path";

export function installFileLogging({ dir, maxBytes = 10 * 1024 * 1024, maxFiles = 5 } = {}) {
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "teleflac.log");
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* new file */ }
  let stream = fs.createWriteStream(file, { flags: "a" });
  stream.on("error", () => {}); // never let logging take the service down

  const rotate = () => {
    stream.end();
    for (let i = maxFiles - 1; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`;
      try { if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i}`); } catch { /* ignore */ }
    }
    stream = fs.createWriteStream(file, { flags: "a" });
    stream.on("error", () => {});
    size = 0;
  };

  const write = (level, args) => {
    const text = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a))).join(" ");
    const line = `${new Date().toISOString()} ${level} ${text}\n`;
    if (maxFiles > 1 && size + line.length > maxBytes) rotate();
    size += Buffer.byteLength(line);
    stream.write(line);
  };

  for (const [method, level] of [["log", "INFO"], ["info", "INFO"], ["warn", "WARN"], ["error", "ERROR"]]) {
    const original = console[method].bind(console);
    console[method] = (...args) => { original(...args); write(level, args); };
  }
  return { file, close: () => new Promise((resolve) => stream.end(resolve)) };
}
