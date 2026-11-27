import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Data, Effect } from 'effect';
import { z } from 'zod';
import {
  TELEGRAM_FIXTURE_FAULT_KINDS,
  TELEGRAM_FIXTURE_METHODS,
  TELEGRAM_FIXTURE_STATE_FILE,
  type TelegramFixtureFaultKind,
  type TelegramFixtureMethod,
} from './configuration.js';

export class TelegramFixtureUnavailable extends Data.TaggedError('TelegramFixtureUnavailable')<{
  readonly operation: 'open' | 'read';
  readonly databasePath: string;
  readonly cause: unknown;
}> {}

const busyTimeoutMilliseconds = 5_000;

const TELEGRAM_FIXTURE_UPDATE_KINDS = ['message', 'callback_query'] as const;

const callbackQueryIdBase = 4_000_000_000_000;

const sqlTextList = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

const schemaStatements = [
  `CREATE TABLE IF NOT EXISTS telegram_requests (
    sequence INTEGER PRIMARY KEY,
    method TEXT CHECK (method IN (${sqlTextList(TELEGRAM_FIXTURE_METHODS)})),
    http_method TEXT NOT NULL,
    path TEXT NOT NULL,
    authorized INTEGER NOT NULL CHECK (authorized IN (0, 1)),
    status INTEGER,
    fault TEXT CHECK (fault IN (${sqlTextList(TELEGRAM_FIXTURE_FAULT_KINDS)})),
    received_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_chats (
    chat_id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    last_message_id INTEGER NOT NULL CHECK (last_message_id > 0)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_messages (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    protect_content INTEGER NOT NULL CHECK (protect_content IN (0, 1)),
    link_preview_disabled INTEGER CHECK (link_preview_disabled IN (0, 1)),
    keyboard_revision INTEGER NOT NULL CHECK (keyboard_revision > 0),
    sent_at TEXT NOT NULL,
    edited_at TEXT,
    PRIMARY KEY (chat_id, message_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_buttons (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    row_index INTEGER NOT NULL,
    column_index INTEGER NOT NULL,
    text TEXT NOT NULL,
    callback_data TEXT NOT NULL,
    PRIMARY KEY (chat_id, message_id, revision, row_index, column_index)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_updates (
    update_id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN (${sqlTextList(TELEGRAM_FIXTURE_UPDATE_KINDS)})),
    user_id INTEGER NOT NULL,
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    text TEXT,
    callback_query_id TEXT,
    created_at TEXT NOT NULL,
    confirmed INTEGER NOT NULL CHECK (confirmed IN (0, 1))
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_callback_queries (
    callback_query_id TEXT PRIMARY KEY,
    update_id INTEGER NOT NULL UNIQUE,
    user_id INTEGER NOT NULL,
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    data TEXT NOT NULL,
    answered INTEGER NOT NULL CHECK (answered IN (0, 1)),
    answer_text TEXT,
    answered_at TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_conditions (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    webhook_url TEXT,
    competing_poller INTEGER NOT NULL CHECK (competing_poller IN (0, 1))
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_fault_uses (
    fault_index INTEGER PRIMARY KEY,
    request_sequence INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS telegram_counters (
    name TEXT PRIMARY KEY CHECK (name IN (${sqlTextList(TELEGRAM_FIXTURE_METHODS)})),
    value INTEGER NOT NULL CHECK (value >= 0)
  ) STRICT`,
];

const count = z.number().int().nonnegative();
const flag = z
  .union([z.literal(0), z.literal(1)])
  .transform((value) => value === 1)
  .pipe(z.boolean());

const requestRow = z
  .object({
    sequence: count,
    method: z.enum(TELEGRAM_FIXTURE_METHODS).nullable(),
    httpMethod: z.string(),
    path: z.string(),
    authorized: flag,
    status: z.number().int().nullable(),
    fault: z.enum(TELEGRAM_FIXTURE_FAULT_KINDS).nullable(),
    receivedAt: z.string(),
  })
  .strict();

const buttonRow = z
  .object({
    rowIndex: count,
    columnIndex: count,
    text: z.string(),
    callbackData: z.string(),
  })
  .strict();

const keyboardFromRows = (
  rows: ReadonlyArray<z.output<typeof buttonRow>>,
): TelegramFixtureKeyboard => {
  const keyboard: Array<Array<TelegramFixtureButton>> = [];
  for (const { rowIndex, text, callbackData } of rows) {
    const row = keyboard[rowIndex] ?? [];
    row.push({ text, callbackData });
    keyboard[rowIndex] = row;
  }
  return keyboard.filter((row) => row.length > 0);
};

const messageRow = z
  .object({
    text: z.string(),
    protectContent: flag,
    linkPreviewDisabled: flag.nullable(),
    keyboardRevision: count,
    sentAt: z.string(),
    editedAt: z.string().nullable(),
  })
  .strict();

const messageRecordRow = messageRow.extend({ chatId: count, messageId: count });

const updateRecordRow = z
  .object({
    updateId: count,
    kind: z.enum(TELEGRAM_FIXTURE_UPDATE_KINDS),
    userId: count,
    chatId: count,
    messageId: count,
    confirmed: flag,
  })
  .strict();

const pendingUpdateRow = z
  .object({
    updateId: count,
    kind: z.enum(TELEGRAM_FIXTURE_UPDATE_KINDS),
    userId: count,
    chatId: count,
    messageId: count,
    text: z.string().nullable(),
    callbackQueryId: z.string().nullable(),
    data: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict();

const callbackQueryRecordRow = z
  .object({
    callbackQueryId: z.string(),
    userId: count,
    chatId: count,
    messageId: count,
    answered: flag,
    answerText: z.string().nullable(),
  })
  .strict();

export type TelegramFixturePendingUpdate = z.output<typeof pendingUpdateRow>;

export interface TelegramFixtureMessageKey {
  readonly chatId: number;
  readonly messageId: number;
}

export interface TelegramFixtureButton {
  readonly text: string;
  readonly callbackData: string;
}

export type TelegramFixtureKeyboard = ReadonlyArray<ReadonlyArray<TelegramFixtureButton>>;

export type TelegramFixtureStoredMessage = z.output<typeof messageRow> & {
  readonly keyboard: TelegramFixtureKeyboard;
};

const messageRecord = z.object({
  chatId: count,
  messageId: count,
  text: z.string(),
  buttons: z.array(z.array(z.string()).readonly()).readonly(),
  protectContent: z.boolean(),
  linkPreviewDisabled: z.boolean().nullable(),
  sentAt: z.string(),
  editedAt: z.string().nullable(),
});

const counterRows = z
  .array(z.object({ name: z.enum(TELEGRAM_FIXTURE_METHODS), value: count }).strict())
  .transform((rows) => Object.fromEntries(rows.map(({ name, value }) => [name, value])))
  .pipe(z.record(z.enum(TELEGRAM_FIXTURE_METHODS), count));

const conditionsRow = z
  .object({ webhookUrl: z.string().nullable(), competingPoller: flag })
  .strict();

export type TelegramFixtureConditions = z.output<typeof conditionsRow>;

const faultUseRow = z.object({ faultIndex: count, requestSequence: count }).strict();

const recordSchema = z
  .object({
    requests: z.array(requestRow).readonly(),
    counters: counterRows,
    faultUses: z.array(faultUseRow).readonly(),
    conditions: conditionsRow,
    messages: z.array(messageRecord).readonly(),
    updates: z.array(updateRecordRow).readonly(),
    callbackQueries: z.array(callbackQueryRecordRow).readonly(),
  })
  .strict();

export type TelegramFixtureRecord = z.output<typeof recordSchema>;

export interface TelegramFixtureLogEntry {
  readonly method: TelegramFixtureMethod | null;
  readonly httpMethod: string;
  readonly path: string;
  readonly authorized: boolean;
  readonly status: number | null;
  readonly fault: TelegramFixtureFaultKind | null;
  readonly receivedAt: string;
}

export interface TelegramFixtureTransaction {
  readonly nextOccurrence: (method: TelegramFixtureMethod) => number;
  readonly firedFaults: () => ReadonlySet<number>;
  readonly recordFaultUse: (input: {
    readonly faultIndex: number;
    readonly requestSequence: number;
  }) => void;
  readonly conditions: () => TelegramFixtureConditions;
  readonly setConditions: (conditions: TelegramFixtureConditions) => void;
  readonly nextMessageId: (input: { readonly chatId: number; readonly userId: number }) => number;
  readonly insertMessageUpdate: (
    input: TelegramFixtureMessageKey & {
      readonly userId: number;
      readonly text: string;
      readonly createdAt: string;
    },
  ) => number;
  readonly chatExists: (chatId: number) => boolean;
  readonly insertMessage: (
    input: TelegramFixtureMessageKey & {
      readonly text: string;
      readonly protectContent: boolean;
      readonly linkPreviewDisabled: boolean | null;
      readonly keyboard: TelegramFixtureKeyboard;
      readonly sentAt: string;
    },
  ) => void;
  readonly storedMessage: (key: TelegramFixtureMessageKey) => TelegramFixtureStoredMessage | null;
  readonly editMessage: (
    input: TelegramFixtureMessageKey & {
      readonly text: string;
      readonly keyboard: TelegramFixtureKeyboard;
      readonly editedAt: string;
    },
  ) => void;
  readonly buttonData: (
    input: TelegramFixtureMessageKey & {
      readonly text: string;
    },
  ) => string | null;
  readonly insertCallbackUpdate: (
    input: TelegramFixtureMessageKey & {
      readonly userId: number;
      readonly data: string;
      readonly createdAt: string;
    },
  ) => { readonly updateId: number; readonly callbackQueryId: string };
  readonly answerCallbackQuery: (input: {
    readonly callbackQueryId: string;
    readonly text: string | null;
    readonly answeredAt: string;
  }) => boolean;
  readonly confirmUpdatesBefore: (offset: number) => void;
  readonly pendingUpdates: (limit: number) => ReadonlyArray<TelegramFixturePendingUpdate>;
  readonly pendingUpdateCount: () => number;
  readonly logRequest: (entry: TelegramFixtureLogEntry) => number;
  readonly completeRequest: (input: { readonly sequence: number; readonly status: number }) => void;
}

export interface TelegramFixtureStore {
  readonly transaction: <A>(write: (transaction: TelegramFixtureTransaction) => A) => A;
  readonly close: () => void;
}

const messageColumns = `text, protect_content AS protectContent,
  link_preview_disabled AS linkPreviewDisabled, keyboard_revision AS keyboardRevision,
  sent_at AS sentAt, edited_at AS editedAt`;
const selectButtonsSql = `SELECT row_index AS rowIndex, column_index AS columnIndex, text,
    callback_data AS callbackData
  FROM telegram_buttons WHERE chat_id = ? AND message_id = ? AND revision = ?
  ORDER BY row_index, column_index`;
const selectConditionsSql = `SELECT webhook_url AS webhookUrl, competing_poller AS competingPoller
  FROM telegram_conditions WHERE singleton = 1`;

const readKeyboard = (
  selectButtons: Database.Statement,
  { chatId, messageId, revision }: TelegramFixtureMessageKey & { readonly revision: number },
): TelegramFixtureKeyboard =>
  keyboardFromRows(z.array(buttonRow).parse(selectButtons.all(chatId, messageId, revision)));

const fixtureDatabasePath = (stateDirectory: string): string =>
  path.join(stateDirectory, TELEGRAM_FIXTURE_STATE_FILE);

const openInitializedDatabase = (databasePath: string): Database.Database => {
  const database = new Database(databasePath);
  let initialized = false;
  try {
    const journalMode: unknown = database.pragma('journal_mode = DELETE', { simple: true });
    if (journalMode !== 'delete') {
      throw new Error(`fixture store requires the rollback journal, found ${String(journalMode)}`);
    }
    database.pragma('synchronous = FULL');
    database.pragma(`busy_timeout = ${busyTimeoutMilliseconds}`);
    database
      .transaction(() => {
        for (const statement of schemaStatements) {
          database.exec(statement);
        }
        const insertCounter = database.prepare(
          'INSERT INTO telegram_counters (name, value) VALUES (?, 0) ON CONFLICT (name) DO NOTHING',
        );
        for (const name of TELEGRAM_FIXTURE_METHODS) {
          insertCounter.run(name);
        }
        database
          .prepare(
            `INSERT INTO telegram_conditions (singleton, webhook_url, competing_poller)
              VALUES (1, NULL, 0) ON CONFLICT (singleton) DO NOTHING`,
          )
          .run();
      })
      .immediate();
    initialized = true;
    return database;
  } finally {
    if (!initialized) {
      database.close();
    }
  }
};

const makeStore = (database: Database.Database): TelegramFixtureStore => {
  const increment = database.prepare(
    'UPDATE telegram_counters SET value = value + 1 WHERE name = ? RETURNING value',
  );
  const insertRequest = database.prepare(
    `INSERT INTO telegram_requests
      (method, http_method, path, authorized, status, fault, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING sequence`,
  );
  const updateRequestStatus = database.prepare(
    'UPDATE telegram_requests SET status = ? WHERE sequence = ?',
  );
  const nextChatMessageId = database.prepare(
    `INSERT INTO telegram_chats (chat_id, user_id, last_message_id) VALUES (?, ?, 1)
      ON CONFLICT (chat_id) DO UPDATE SET last_message_id = last_message_id + 1
      RETURNING last_message_id`,
  );
  const insertUpdate = database.prepare(
    `INSERT INTO telegram_updates
      (kind, user_id, chat_id, message_id, text, created_at, confirmed)
      VALUES (?, ?, ?, ?, ?, ?, 0) RETURNING update_id`,
  );
  const selectButtonData = database.prepare(
    `SELECT callback_data FROM telegram_buttons
      WHERE chat_id = ? AND message_id = ? AND text = ?
      ORDER BY revision DESC, row_index, column_index LIMIT 1`,
  );
  const setUpdateCallbackQuery = database.prepare(
    'UPDATE telegram_updates SET callback_query_id = ? WHERE update_id = ?',
  );
  const insertCallbackQuery = database.prepare(
    `INSERT INTO telegram_callback_queries
      (callback_query_id, update_id, user_id, chat_id, message_id, data, answered)
      VALUES (?, ?, ?, ?, ?, ?, 0)`,
  );
  const answerQuery = database.prepare(
    `UPDATE telegram_callback_queries SET answered = 1, answer_text = ?, answered_at = ?
      WHERE callback_query_id = ? AND answered = 0`,
  );
  const confirmUpdates = database.prepare(
    'UPDATE telegram_updates SET confirmed = 1 WHERE update_id < ? AND confirmed = 0',
  );
  const selectPendingUpdates = database.prepare(
    `SELECT u.update_id AS updateId, u.kind, u.user_id AS userId, u.chat_id AS chatId,
        u.message_id AS messageId, u.text, u.callback_query_id AS callbackQueryId, q.data,
        u.created_at AS createdAt
      FROM telegram_updates u
      LEFT JOIN telegram_callback_queries q ON q.callback_query_id = u.callback_query_id
      WHERE u.confirmed = 0 ORDER BY u.update_id LIMIT ?`,
  );
  const countPendingUpdates = database.prepare(
    'SELECT COUNT(*) FROM telegram_updates WHERE confirmed = 0',
  );
  const selectChat = database.prepare('SELECT 1 FROM telegram_chats WHERE chat_id = ?');
  const insertMessageRow = database.prepare(
    `INSERT INTO telegram_messages
      (chat_id, message_id, text, protect_content, link_preview_disabled, keyboard_revision,
        sent_at, edited_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, NULL)`,
  );
  const insertButton = database.prepare(
    `INSERT INTO telegram_buttons
      (chat_id, message_id, revision, row_index, column_index, text, callback_data)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectMessage = database.prepare(
    `SELECT ${messageColumns} FROM telegram_messages WHERE chat_id = ? AND message_id = ?`,
  );
  const selectButtons = database.prepare(selectButtonsSql);
  const updateMessage = database.prepare(
    `UPDATE telegram_messages
      SET text = ?, keyboard_revision = keyboard_revision + 1, edited_at = ?
      WHERE chat_id = ? AND message_id = ? RETURNING keyboard_revision`,
  );
  const insertKeyboard = (
    input: TelegramFixtureMessageKey & {
      readonly revision: number;
      readonly keyboard: TelegramFixtureKeyboard;
    },
  ) => {
    input.keyboard.forEach((row, rowIndex) => {
      row.forEach(({ text, callbackData }, columnIndex) => {
        insertButton.run(
          input.chatId,
          input.messageId,
          input.revision,
          rowIndex,
          columnIndex,
          text,
          callbackData,
        );
      });
    });
  };
  const selectFaultIndexes = database.prepare('SELECT fault_index FROM telegram_fault_uses');
  const insertFaultUse = database.prepare(
    'INSERT INTO telegram_fault_uses (fault_index, request_sequence) VALUES (?, ?)',
  );
  const selectConditions = database.prepare(selectConditionsSql);
  const updateConditions = database.prepare(
    'UPDATE telegram_conditions SET webhook_url = ?, competing_poller = ? WHERE singleton = 1',
  );
  const transaction: TelegramFixtureTransaction = {
    firedFaults: () => new Set(z.array(count).parse(selectFaultIndexes.pluck().all())),
    recordFaultUse: ({ faultIndex, requestSequence }) => {
      insertFaultUse.run(faultIndex, requestSequence);
    },
    conditions: () => conditionsRow.parse(selectConditions.get()),
    setConditions: ({ webhookUrl, competingPoller }) => {
      updateConditions.run(webhookUrl, competingPoller ? 1 : 0);
    },
    chatExists: (chatId) => selectChat.get(chatId) !== undefined,
    insertMessage: ({
      chatId,
      messageId,
      text,
      protectContent,
      linkPreviewDisabled,
      keyboard,
      sentAt,
    }) => {
      insertMessageRow.run(
        chatId,
        messageId,
        text,
        protectContent ? 1 : 0,
        linkPreviewDisabled === null ? null : linkPreviewDisabled ? 1 : 0,
        sentAt,
      );
      insertKeyboard({ chatId, messageId, revision: 1, keyboard });
    },
    storedMessage: ({ chatId, messageId }) => {
      const row = selectMessage.get(chatId, messageId);
      if (row === undefined) return null;
      const message = messageRow.parse(row);
      return {
        ...message,
        keyboard: readKeyboard(selectButtons, {
          chatId,
          messageId,
          revision: message.keyboardRevision,
        }),
      };
    },
    editMessage: ({ chatId, messageId, text, keyboard, editedAt }) => {
      const revision = count.parse(updateMessage.pluck().get(text, editedAt, chatId, messageId));
      insertKeyboard({ chatId, messageId, revision, keyboard });
    },
    nextOccurrence: (method) => count.parse(increment.pluck().get(method)),
    nextMessageId: ({ chatId, userId }) =>
      count.parse(nextChatMessageId.pluck().get(chatId, userId)),
    insertMessageUpdate: ({ userId, chatId, messageId, text, createdAt }) =>
      count.parse(insertUpdate.pluck().get('message', userId, chatId, messageId, text, createdAt)),
    buttonData: ({ chatId, messageId, text }) => {
      const data: unknown = selectButtonData.pluck().get(chatId, messageId, text);
      return data === undefined ? null : z.string().parse(data);
    },
    insertCallbackUpdate: ({ userId, chatId, messageId, data, createdAt }) => {
      const updateId = count.parse(
        insertUpdate.pluck().get('callback_query', userId, chatId, messageId, null, createdAt),
      );
      const callbackQueryId = String(callbackQueryIdBase + updateId);
      setUpdateCallbackQuery.run(callbackQueryId, updateId);
      insertCallbackQuery.run(callbackQueryId, updateId, userId, chatId, messageId, data);
      return { updateId, callbackQueryId };
    },
    answerCallbackQuery: ({ callbackQueryId, text, answeredAt }) =>
      answerQuery.run(text, answeredAt, callbackQueryId).changes === 1,
    confirmUpdatesBefore: (offset) => {
      confirmUpdates.run(offset);
    },
    pendingUpdates: (limit) => z.array(pendingUpdateRow).parse(selectPendingUpdates.all(limit)),
    pendingUpdateCount: () => count.parse(countPendingUpdates.pluck().get()),
    completeRequest: ({ sequence, status }) => {
      updateRequestStatus.run(status, sequence);
    },
    logRequest: (entry) =>
      count.parse(
        insertRequest
          .pluck()
          .get(
            entry.method,
            entry.httpMethod,
            entry.path,
            entry.authorized ? 1 : 0,
            entry.status,
            entry.fault,
            entry.receivedAt,
          ),
      ),
  };
  return {
    transaction: (write) => database.transaction(() => write(transaction)).immediate(),
    close: () => {
      database.close();
    },
  };
};

export const openTelegramFixtureStore = (
  stateDirectory: string,
): Effect.Effect<TelegramFixtureStore, TelegramFixtureUnavailable> => {
  const databasePath = fixtureDatabasePath(stateDirectory);
  return Effect.try({
    try: () => makeStore(openInitializedDatabase(databasePath)),
    catch: (cause) => new TelegramFixtureUnavailable({ operation: 'open', databasePath, cause }),
  });
};

const readRecord = (databasePath: string): TelegramFixtureRecord => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    database.pragma(`busy_timeout = ${busyTimeoutMilliseconds}`);
    const selectButtons = database.prepare(selectButtonsSql);
    return database.transaction(() =>
      recordSchema.parse({
        requests: database
          .prepare(
            `SELECT sequence, method, http_method AS httpMethod, path, authorized, status, fault,
                received_at AS receivedAt
              FROM telegram_requests ORDER BY sequence`,
          )
          .all(),
        counters: database.prepare('SELECT name, value FROM telegram_counters').all(),
        faultUses: database
          .prepare(
            `SELECT fault_index AS faultIndex, request_sequence AS requestSequence
              FROM telegram_fault_uses ORDER BY request_sequence, fault_index`,
          )
          .all(),
        callbackQueries: database
          .prepare(
            `SELECT callback_query_id AS callbackQueryId, user_id AS userId, chat_id AS chatId,
                message_id AS messageId, answered, answer_text AS answerText
              FROM telegram_callback_queries ORDER BY update_id`,
          )
          .all(),
        conditions: database.prepare(selectConditionsSql).get(),
        messages: z
          .array(messageRecordRow)
          .parse(
            database
              .prepare(
                `SELECT chat_id AS chatId, message_id AS messageId, ${messageColumns}
                  FROM telegram_messages ORDER BY chat_id, message_id`,
              )
              .all(),
          )
          .map(({ keyboardRevision, ...message }) => ({
            ...message,
            buttons: readKeyboard(selectButtons, { ...message, revision: keyboardRevision }).map(
              (row) => row.map(({ text }) => text),
            ),
          })),
        updates: database
          .prepare(
            `SELECT update_id AS updateId, kind, user_id AS userId, chat_id AS chatId,
                message_id AS messageId, confirmed
              FROM telegram_updates ORDER BY update_id`,
          )
          .all(),
      }),
    )();
  } finally {
    database.close();
  }
};

export const readTelegramFixtureRecord = (
  stateDirectory: string,
): Effect.Effect<TelegramFixtureRecord, TelegramFixtureUnavailable> => {
  const databasePath = fixtureDatabasePath(stateDirectory);
  return Effect.try({
    try: () => readRecord(databasePath),
    catch: (cause) => new TelegramFixtureUnavailable({ operation: 'read', databasePath, cause }),
  });
};
