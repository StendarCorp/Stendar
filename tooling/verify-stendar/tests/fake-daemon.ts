import { createServer } from 'node:http';
import { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';

const port = Number(process.env.STENDAR_LOCAL_RUNTIME_PORT);
const startupNonce = process.env.STENDAR_LOCAL_RUNTIME_STARTUP_NONCE ?? '';
const override = process.env.STENDAR_VERIFY_HEALTH_NONCE;
const control = process.env.STENDAR_VERIFY_DAEMON_CONTROL;
const pidFile = process.env.STENDAR_VERIFY_DAEMON_PID_FILE;
const signalLog = process.env.STENDAR_VERIFY_DAEMON_SIGNAL_LOG;
const listenFile = process.env.STENDAR_VERIFY_LISTEN_FILE;
const listenDelayMs = Number(process.env.STENDAR_VERIFY_LISTEN_DELAY_MS ?? '0');
const unavailableHealthProbeFile = process.env.STENDAR_VERIFY_UNAVAILABLE_HEALTH_PROBE_FILE;
const enableHealthFile = process.env.STENDAR_VERIFY_ENABLE_HEALTH_FILE;
const endOnHealthFile = process.env.STENDAR_VERIFY_END_ON_HEALTH_FILE;
const endAfterHealthMs = process.env.STENDAR_VERIFY_END_AFTER_HEALTH_MS;
const ignoreTerm = process.env.STENDAR_VERIFY_IGNORE_SIGTERM === '1';
const termExitDelayMs = Number(process.env.STENDAR_VERIFY_SIGTERM_EXIT_DELAY_MS ?? '0');
const environmentLog = process.env.STENDAR_VERIFY_DAEMON_ENV_LOG;

if (environmentLog) {
  appendFileSync(
    environmentLog,
    `${process.pid} ${process.env.STENDAR_VERIFICATION_VENUE_CONFIG ?? ''} ${process.env.STENDAR_VERIFICATION_COINBASE_CONFIG ?? ''}\n`,
  );
}

function healthNonce() {
  if (control && existsSync(control) && readFileSync(control, 'utf8').trim() === 'mismatch') {
    return 'mismatch-nonce';
  }
  return override && override.length > 0 ? override : startupNonce;
}

function publishPid(path: string) {
  writeFileSync(`${path}.partial`, `${process.pid}\n`);
  renameSync(`${path}.partial`, path);
}

const server = createServer((request, response) => {
  if (request.url === '/local/health') {
    if (endOnHealthFile && existsSync(endOnHealthFile)) {
      if (endAfterHealthMs === undefined) process.exit(0);
      setTimeout(() => process.exit(0), Number(endAfterHealthMs));
    }
    if (enableHealthFile && !existsSync(enableHealthFile)) {
      response.writeHead(503).end();
      if (unavailableHealthProbeFile && !existsSync(unavailableHealthProbeFile)) {
        publishPid(unavailableHealthProbeFile);
      }
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: 'ok', startupNonce: healthNonce() }));
    return;
  }
  if (request.url === '/local/capabilities') {
    response.statusCode = 401;
    response.end('unauthorized');
    return;
  }
  response.statusCode = 404;
  response.end();
});

function listen() {
  server.listen(port, '127.0.0.1');
}

if (listenFile) {
  const wait = setInterval(() => {
    if (existsSync(listenFile)) {
      clearInterval(wait);
      if (listenDelayMs > 0) {
        setTimeout(listen, listenDelayMs);
        return;
      }
      listen();
    }
  }, 10);
} else {
  listen();
}

process.on('SIGTERM', () => {
  if (signalLog) appendFileSync(signalLog, `SIGTERM ${process.pid}\n`);
  if (ignoreTerm) return;
  setTimeout(() => {
    server.close(() => process.exit(0));
  }, termExitDelayMs);
});

if (pidFile) publishPid(pidFile);
