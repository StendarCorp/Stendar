# @stendar/core

A structured logger that redacts secrets before it writes, and the table of secret forms it shares with the disclosure scan in `@stendar/control`. The daemon composition and the MCP server use the logger.

## Structured logging

Use `ConsoleLogger` for redacted JSON logs. Browser and Worker callers should import from `@stendar/core/logger`. That subpath loads only the logger. Both entry points export `ConsoleLogger`, `ConsoleLoggerOptions`, `LogContext`, `LogLevel`, and `Logger`.

```ts
import { ConsoleLogger, type ConsoleLoggerOptions } from '@stendar/core/logger';

export const createServiceLogger = (options: ConsoleLoggerOptions) =>
  new ConsoleLogger({ service: 'worker' }, options);
```

The logger defaults to `info` and routes each emitted level to its matching `console.debug`, `console.info`, `console.warn`, or `console.error` channel. Pass `level` to change the threshold. Pass `pathPlaceholders`, a list of `prefix` and `placeholder` pairs, to replace each whole occurrence of a path prefix, such as a home or state directory, with its placeholder, so logs do not name local paths. The prefix also matches inside a `file://` or `file://localhost` URL, where its characters may be percent-encoded, and when its accented letters are composed or decomposed (Unicode NFC or NFD). The prefix that covers the most of the text wins. A Windows prefix, one that starts with a drive letter or `\\`, matches in any letter case and with forward slashes or repeated backslashes between its parts. Pass `write: (level, payload) => void` to replace console output with a host-owned transport. The callback receives the severity and serialized JSON only after filtering and redaction. Transport errors propagate to the caller.

Each JSON line contains `context`, `level`, `msg`, and an ISO timestamp. Child loggers inherit the transport and threshold, merge parent and child bindings, and allow call context to override bindings without changing the parent. The logger redacts sensitive field names, including normalized casing and punctuation, and key-shaped context string values. It redacts context keys the same way as string values. When two keys redact to the same text, it keeps both entries and appends ` (2)`, ` (3)` and so on to the later keys. It reuses the error-text sanitizer for credential assignments and secret-shaped text in messages and nested diagnostic strings. Context serialization does not invoke custom `toJSON` methods. Compound names such as `tokenMint` and `inputToken` stay visible. Keep arbitrary secrets out of free text; redaction does not recognize every secret format.

If JSON serialization fails, the transport receives the redacted message with `context: { serializationFailed: true }` instead of the original context. Non-sensitive typed arrays keep their usual JSON representation; sensitive byte fields redact as a whole. Logger construction reads no environment variables. Hosts own environment parsing and transport setup.

Node hosts that must answer while stderr is full write their log lines through `queuedStderr` from `@stendar/core/logger-node`. It writes after the current event-loop turn, so an answer that is ready goes out first. Each turn makes one write of up to 4 KiB, and when a pipe or socket is full the queue tries again later. It holds up to 1 MiB, counting each line with its line breaks until its last byte is written. It drops a line that does not fit, and every later one until it is empty, and then calls back with how many it dropped. A write that the system itself blocks, as on a paused terminal, still holds up the host's answers and its exit. At exit it starts a write only if the clock, read as the last step before that write, shows that less than one second has passed since it began. Whatever still waits then is lost, and so is whatever it holds when a write fails, dropped-line counts included. `writeDiagnosticLine` writes to a descriptor synchronously, handles partial writes, and waits up to one second for room. It returns `false` if delivery fails so a closed or stalled descriptor cannot prevent required shutdown. Pass both only already-redacted logger payloads. Neither persists lost diagnostics.

## Secret forms

`@stendar/core/secret-forms` exports `SECRET_FORMS`, the regular expressions for the secrets that both the log redactor and the disclosure scan in `@stendar/control` find in text: private key blocks, Stendar secrets, grouped and compact recovery codes, and Telegram bot tokens. It also exports `STENDAR_SECRET_PREFIXES` and `RECOVERY_CODE_ALPHABET`, which the code that issues those secrets reads, and `GROUPED_RECOVERY_CODE`, which matches a whole grouped recovery code and nothing around it. The `secret-form-policy/one-owner` lint rule refuses a copy of a form in other package source.

## Environment values

None. Logger construction reads no environment variables, and hosts own environment parsing and transport setup.

## Safety boundary

The logger redacts by key name and value shape. It cannot recognize every secret, so callers still pass secret material to the protected secret owners, never to a log call.
