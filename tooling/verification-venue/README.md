# @stendar/verification-venue

This package is verification machinery for integration tests and the [`verify-stendar` verifier](https://github.com/StendarCorp/Stendar/blob/main/tooling/verify-stendar/README.md). It holds a deterministic exchange venue and the verification daemon entrypoint that composes it. It is not a paper venue, not a product trading feature, and not evidence that any provider works.

## Launch

The bin `stendar-verification-daemon` runs `dist/entrypoint.js`, which the workspace build produces. Set `STENDAR_VERIFICATION_VENUE_CONFIG` to the absolute path of a JSON configuration file of at most 65,536 bytes.

The entrypoint reads the file before the daemon starts. It fails with `VenueConfigurationInvalid` and one of these reasons:

- `missing`: the variable is unset or does not hold an absolute path.
- `unreadable`: the file cannot be read or is larger than 65,536 bytes.
- `malformed`: the file content is not JSON.
- `schema`: the JSON does not match `VerificationVenueConfigurationSchema`. The error carries the schema issues.

With a valid configuration, the entrypoint calls the production daemon composition, `productionDaemonProgram` from `local-runtime/composition`, with the venue as the only execution binding.

## Programmatic host

`dist/entrypoint.js` exports `runVerificationEntry`. No package export names that file, so a host in this repository imports it by path. It accepts optional `env`, `signal`, `protectedSecretCustody`, `enrollmentAdmission`, and `logger` inputs, and passes the last three to the daemon composition. The custody factory has the type `ProductionDaemonInput['protectedSecretCustody']` and passes through to the [daemon composition](https://github.com/StendarCorp/Stendar/blob/main/apps/local-runtime/README.md#composition-custody-input). A host can decorate the existing custody port while retaining the configured encrypted-file adapter and its `filePath` for occupancy locking.

Without the custody input, the host uses the daemon's existing configured custody selection. The `stendar-verification-daemon` executable supplies no factory override. The input is programmatic and adds no environment variable.

## Package exports

The `.` export holds the venue: `openVerificationVenue`, the configuration schema and its digest, `venueCapabilityFacts`, the store's `openVenueStore`, `readVenueExternalRecord`, and `VenueStoreError`, and `listVerificationCustodyHandles`, which opens a stopped installation's encrypted secret file with its unlock passphrase and lists the custody handles, so a scenario can check what custody holds. `./coinbase` and `./telegram` hold the two protocol fixtures below.

## Configuration

`VerificationVenueConfigurationSchema` validates the configuration file and rejects unknown keys. It has these fields:

- `revision`: required. The value must be `verification-venue-config.v1`.
- `bindingId`: default `verification-venue`. It starts with a lowercase letter, then has up to 63 lowercase letters, digits, or hyphens.
- `bindingRevision`: positive integer, default `1`.
- `deduplicationWindowMilliseconds`: positive integer, default `600000`, which is ten minutes. A repeated submission with the same correlation inside the window returns the recorded outcome and places no second order. The venue does not replay a `failure_before_acceptance` outcome, so a repeat after that fault is a new submission.
- `accounts`: required, 1 to 8 accounts with unique `accountId` values. Each account has `cash`, a list of `asset` and `amount` entries, and `holdings`, a list of `asset` and `quantity` entries. An asset appears at most once in each list.
- `instruments`: required, 1 to 32 instruments. Each instrument has `baseAsset`, `quoteAsset`, `bid`, and `ask`. Its instrument ID is `<baseAsset>-<quoteAsset>`, such as `BTC-USD`, and each ID appears once. The quote asset must be `USD`, and `bid` must not exceed `ask`.
- `feePerFill`: required decimal. The venue charges it in `USD` on every fill.
- `maximumFillsPerOrder`: required integer from 1 to 16.
- `faults`: default `[]`, at most 16 entries. Each entry has a `trigger` and a `point`.

A `trigger` selects orders in one of two ways:

- `{ "kind": "instrument", "instrumentId": "<id>" }` selects every order for that instrument.
- `{ "kind": "submission_ordinal", "ordinal": <n> }` selects the order at position `n` in the venue's submission sequence.

A `point` has a `kind` that names one of nine fault points. Two entries with the same `trigger` cannot name the same fault point.

- `failure_before_acceptance`: the submission fails before the venue accepts the order. It applies to `occurrences` submissions, default `1`.
- `lost_or_delayed_response`: the venue accepts the order. With `mode` `lost`, it loses the response. With `mode` `delayed`, it returns the response after `delayMilliseconds`, at most 600,000. It applies to `occurrences` submissions, default `1`.
- `partial_completion`: when the listed `fills` add up to less than the order quantity, the venue records them at acceptance and leaves the order working. A `completion` of kind `on_lookup` fills the rest at `price` on lookup number `lookupCount`. A `completion` of kind `none` leaves the order working. The fills, with any completion fill, must not exceed `maximumFillsPerOrder`.
- `late_fill_after_cancellation`: when `quantity` is less than the remaining quantity, a cancellation request first records a fill of `quantity` at `price`, then cancels the remainder.
- `cancellation_rejected`: the venue rejects the cancellation request.
- `cancellation_pending_then_confirmed`: the venue reports the first cancellation request for the order as pending and confirms it on lookup number `confirmAfterLookups`, default `1`. It rejects another cancellation request while one is pending.
- `contradictory_observations`: the first lookup of the order records a `working` status and a `filled` status at the same source sequence.
- `duplicate_observations`: the venue returns each evidence item for the order twice. While any entry names this fault point, it also returns each item of an observation batch twice.
- `reconciliation_unavailable`: lookups of the order report the venue as unavailable. It applies to `occurrences` lookups, default `always`.

Faults come only from this file, never from a request.

## State and records

The venue keeps its durable state and request log in `<stateDirectory>/verification-venue.sqlite`, outside the product database.

`readVenueExternalRecord({ stateDirectory })` opens that file read-only and returns the venue's external record, with these fields:

- `opens`: each venue open, with `sequence`, `configurationDigest`, and `openedAt`.
- `cash`: `accountId`, `asset`, and `amount`.
- `holdings`: `accountId`, `asset`, and `quantity`.
- `orders`: `orderRef`, `submissionOrdinal`, `correlationId`, `accountId`, `instrumentId`, `side`, `orderType`, `quantity`, `limitPrice`, `worstPrice`, `timeInForce`, `status`, `filledQuantity`, and `acceptedAt`.
- `fills`: `fillRef`, `orderRef`, `quantity`, `price`, `fee`, `feeAsset`, `sourceSequence`, and `filledAt`.
- `cancellations`: `correlationId`, `orderRef`, `status`, `cancelledQuantity`, `requestedAt`, and `resolvedAt`.
- `evidence`: `evidenceId`, `sourceSequence`, `correlationId`, `orderRef`, `kind`, `payload`, and `observedAt`.
- `requests`: `sequence`, `kind`, `correlationId`, `request`, `outcome`, and `recordedAt`.
- `faultUses`: `faultIndex` and `uses`.

## Posture and lineage

Every record the venue path produces carries the `verification_fixture` execution posture. The entrypoint refuses an ordinary lineage with `LineagePostureMismatch` and changes no file. The production daemon entry refuses a verification lineage with `LineagePostureMismatch` and changes no file. The release excludes this package, as the content checks in [`tests/integration/publish-hardening.test.ts`](https://github.com/StendarCorp/Stendar/blob/main/tests/integration/publish-hardening.test.ts) prove: the package stays private, no workspace package outside `tooling` depends on it, only this package declares the verification daemon bin, and the built runtime and CLI hold no verification-venue text apart from the comparator module ID. The verifier starts this package's daemon from `tooling/verification-venue/dist/entrypoint.js` in the checkout, including when it tests an installed release, so the release it tests never holds this code. The threat assumption behind this separation is in [Execution posture separation](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md#execution-posture-separation).

## Coinbase protocol fixture

The `./coinbase` export, `@stendar/verification-venue/coinbase`, holds a Coinbase protocol fixture. It implements `ProviderHttpTransport` for the `verification_fixture` rail, so tests and scenarios can run the production Coinbase adapter with no network and no real key. Its request handling and response bodies follow Coinbase's published Advanced Trade API documentation. It imports no production Coinbase, connections, or local-runtime code.

`COINBASE_FIXTURE_CONFIGURATION_VARIABLE` holds the variable name `STENDAR_VERIFICATION_COINBASE_CONFIG`. `CoinbaseFixtureConfigurationSchema` validates a strict JSON object with these fields:

- `keys`: 1 to 4 entries of `keyName` and `publicKeyPem`, a P-256 public key that the test generates at run time. Key names are unique.
- `portfolio`: `uuid` and `type`, plus `changedPortfolioUuid` for the `portfolio_change` fault. UUIDs are canonical and lower-case.
- `permissions`: `canView`, `canTrade`, and `canTransfer`.
- `balances`: one or more snapshots. Each snapshot is a list of `currency`, `available`, and `hold`, with each currency at most once. Amounts are non-negative decimal strings, and the fixture returns them unchanged.
- `pageSize`: accounts per page, from 1 to 250, default 250.
- `faults`: default `[]`. Each entry has `endpoint`, `key_permissions`, `accounts`, `create_order`, or `search_orders`. A `key_permissions` or `accounts` entry has `occurrence`, `kind`, and, for `accounts` only, `page`. A `create_order` entry has `occurrence` and `kind`. A `search_orders` entry has `kind` `hide_from_search`, `createOccurrence`, and `searches`.
- `products`: default `[]`. Each entry has `productId`, such as `BTC-USD`, `baseIncrement`, `baseMinimumSize`, `quoteIncrement`, and `priceIncrement`. The product read serves `quoteIncrement` as `quote_increment` and `quote_min_size`, and `priceIncrement` as `price_increment`. Product IDs are unique.
- `feeRates`: optional `maker` and `taker` decimal rates.
- `tickers`: default `{}`. An object keyed by product ID, each value with `bid` and `ask`.
- `orders`: default `[]`. Order outcomes, applied in the order the fixture creates orders. Each outcome has `fills`, a list of `size`, `price`, `commission`, and `tradeType`, which defaults to `FILL`, and `finalStatus`, `FILLED`, `OPEN`, or `CANCELLED`. An `OPEN` outcome may add `lateFillAfterCancel`, one fill in the same shape. An order created after the outcomes run out stays `OPEN` with no fills.
- `cancellation`: `confirm`, `hold`, `already_done`, or `reject`, default `confirm`.

`openCoinbaseExchange({ stateDirectory, configuration, clock })` returns `serve` and `close`. `serve` takes a request as `host`, `method`, `path`, `query`, `headers` and `body`, and answers `respond`, `hold` or `reset`, so a caller that owns its own wire, such as the verifier's fake Coinbase exchange over HTTPS, can serve the same fixture. The exchange model below is that function's behaviour.

`openCoinbaseFixture({ stateDirectory, configuration, clock })` wraps it as a `ProviderHttpTransport` for a daemon composed with the fixture. Each request is handled this way:

- A request for another rail fails with `ProviderTransportNotSent` `rail_not_allowed`. A request for a host other than `coinbase.verification.invalid` fails with `host_not_allowed`. Neither appears in the record. Those two checks belong to the transport wrapper, not to `serve`.
- The `authorization` header carries an ES256 JWT. The fixture verifies the signature with the key whose `keyName` equals the token's `kid`. The `uri` claim must be the method, a space, then the host and path, with no query string. `nbf` must be at or before the fixture clock and `exp` after it. A failed check returns 401.
- `GET /api/v3/brokerage/key_permissions` and `GET /api/v3/brokerage/accounts` answer in Coinbase's format.
- The order endpoints answer in the order record's format: `POST /api/v3/brokerage/orders/preview`, `POST /api/v3/brokerage/orders`, `GET /api/v3/brokerage/orders/historical/{order_id}`, `GET /api/v3/brokerage/orders/historical/batch`, `GET /api/v3/brokerage/orders/historical/fills`, `POST /api/v3/brokerage/orders/batch_cancel`, `GET /api/v3/brokerage/transaction_summary`, and `GET /api/v3/brokerage/products/{product_id}`. The ticker is `GET /market-data/products/{product_id}/ticker` and needs no JWT. Any other request returns 404.
- Every accounts request without a `cursor` reads page 1 of the next snapshot. A snapshot starts only when its page 1 is answered with 200. After the last snapshot, the last one repeats. The first page's `cursor` is `789100`, each later page's is one higher, and the last page's is empty.
- The 401, 404, and 500 bodies use the v3 error shape: `error`, `code`, `message`, and `details`. The documentation gives no values for those fields, so the fixture uses its own: `authentication_error`, `not_found`, and `internal_server_error`, with the HTTP status as `code`.

`occurrence` counts every request routed to an endpoint, from 1, including a request whose token fails. A fault fires only on a verified request at that occurrence, and on that `page` when one is set. The kinds are:

- `hold`: the fixture records the request and never answers until the caller interrupts it.
- `reset_after_write`: the fixture records the request, then fails with `ProviderTransportUncertain` `reset`.
- `status_401` and `status_500`: the fixture answers with that status.
- `portfolio_change`: from that occurrence on, key-permissions responses name `changedPortfolioUuid`.

The create faults fire on the create request at that occurrence:

- `drop_response`: the fixture creates the order, then fails with `ProviderTransportUncertain` `reset`.
- `drop_request`: the fixture records the request, creates nothing, and fails the same way.
- `reject`: the fixture answers `success` `false` with the reason `INSUFFICIENT_FUND` and creates nothing.
- `hold`: the fixture creates the order and never answers until the caller interrupts it.

`hide_from_search` hides the order that create call `createOccurrence` created from the next `searches` order searches whose filters match it. The historical read by ID always returns the order.

Orders behave this way:

- A create echoes the request's `client_order_id`, records the order, and applies the next outcome. Its fills appear at once, each with a fresh `entry_id` and `trade_id` and no commission currency. A second create with the same `client_order_id` returns the existing order and takes no outcome. Order and fill IDs are canonical UUIDs.
- The order totals come from the fills: `filled_size`, `filled_value`, `average_filled_price`, `total_fees`, `total_value_after_fees`, and a whole-number `completion_percentage`.
- The search filters by `product_ids`, an inclusive `start_date`, and an exclusive `end_date`, in creation order, and pages by `limit` and `cursor`. The fills read filters by `order_ids` and pages the same way, with 100 fills per page by default.
- Batch cancel follows `cancellation`. `confirm` makes an open order `CANCELLED` with its fills kept. `hold` reports success and keeps the order open with `pending_cancel` through the next historical read, then the read after that confirms it. `already_done` answers `ORDER_IS_FULLY_FILLED`, and `reject` answers `COMMANDER_REJECTED_CANCEL_ORDER`, and neither changes the order. In every mode an order that is not open answers `ORDER_IS_FULLY_FILLED`, and an unknown order answers `UNKNOWN_CANCEL_ORDER`.
- After a confirmed cancellation, the next fills read that covers the order posts its `lateFillAfterCancel` fill once.
- The preview prices a limit order at its limit price with the maker rate, and a market buy at the ask or a market sell at the bid with the taker rate. A preview, product, ticker, or transaction summary answers 404 when the configuration has no ticker, product, or fee rates for it.
- A create, preview, or cancel body that is not in the record's request format answers 400 with the error shape and the fixture's `invalid_request` value.

The fixture keeps its state in `<stateDirectory>/verification-coinbase.sqlite`, outside the product database. `readCoinbaseFixtureRecord(stateDirectory)` returns `requests` and `counters`. Each request row has `sequence`, `endpoint`, `method`, `path`, `query`, `kid`, `jwtVerified`, `status`, `fault`, and `receivedAt`. The counters are `keyPermissions`, `accounts`, and `snapshotsStarted`. They continue after a restart on the same state directory.

`readCoinbaseFixtureOrders(stateDirectory)` returns `orders`, one row per created order with `orderId`, `clientOrderId`, `productId`, `side`, `size`, and `createdAt`, and `createRequests`, the number of create requests the fixture received. Tests use them to prove an order was created once and never resubmitted.

The fixture proves Stendar's handling of Coinbase's documented formats. It does not prove compatibility with Coinbase's live API, keys that Coinbase issues, live rate limits, or production TLS.

### In the verification entrypoint

Set `STENDAR_VERIFICATION_COINBASE_CONFIG` to the absolute path of a fixture configuration file to compose the fixture. The entrypoint reads the file before the daemon starts, with the same 65,536-byte bound as the venue configuration. An invalid file fails with `CoinbaseConfigurationInvalid` and the reason `missing`, `unreadable`, `malformed`, or `schema`, which mean what they mean for the venue configuration, and changes no file.

With a valid file, the entrypoint passes the fixture's transport to the composition as the verification transport for `coinbase-advanced-trade`, so `verification_fixture` connections reach the fixture. Without the variable, the composition still includes connections, and a `verification_fixture` provider request fails as `provider_unreachable`. The production entry never reads the variable and never composes the fixture.

The entrypoint opens the fixture on the first `verification_fixture` request, in the daemon's state directory, and closes it after the daemon stops. A start that the daemon refuses, such as one against an ordinary lineage, therefore writes no fixture state. If the fixture cannot open, that request fails with `ProviderTransportNotSent` `connect`, and the next request tries again.

Until the first `verification_fixture` request, `<stateDirectory>/verification-coinbase.sqlite` does not exist and `readCoinbaseFixtureRecord` fails with `CoinbaseFixtureUnavailable`. A test or scenario that polls the record must treat that failure as "no request yet".

## Telegram Bot API fixture

The `./telegram` export, `@stendar/verification-venue/telegram`, holds a Telegram Bot API fixture. It implements `ProviderHttpTransport` for the `telegram` destination, so the verification entry can run the messaging composition with no network and no real bot. Its request and response shapes follow the [Bot API reference](https://core.telegram.org/bots/api), version 10.3. It imports nothing from `@stendar/messaging`, `harness/messaging`, or local-runtime, so it stays independent evidence. Only the verification entry composes it. The production entry never does. Set `STENDAR_VERIFICATION_TELEGRAM_CONFIG` to the absolute path of a fixture configuration file to compose it. An invalid file fails with `TelegramConfigurationInvalid` and the same reasons as the Coinbase configuration, and changes no file.

`TELEGRAM_FIXTURE_CONFIGURATION_VARIABLE` holds the variable name `STENDAR_VERIFICATION_TELEGRAM_CONFIG`. `TelegramFixtureConfigurationSchema` validates a strict JSON object with these fields:

- `bot`: `id`, `firstName`, `username`, and `tokenSha256`, a list of 1 to 4 unique lower-case SHA-256 hex digests of the tokens the bot accepts. The configuration holds digests only, never a token. Each digest stands for a token the test generates at run time.
- `users`: 1 to 8 named Telegram users. Each has a `name` that tests use to act as the user, an `id`, a `firstName`, and an optional `lastName` and `username`. Names and IDs are unique, and no user has the bot ID.
- `faults`: default `[]`, at most 32 entries. Each entry has a Bot API `method`, an `occurrence`, and a `kind`. Each method and occurrence pair selects at most one entry.

`openTelegramFixture({ stateDirectory, configuration, clock, bearerReader })` returns the `transport` and `close`. The verification entry passes the same `ProtectedBearerReadPort` that the production transport receives. The fixture has no other custody access. It handles each request this way:

- Before it reads custody, the fixture refuses a request with `ProviderTransportNotSent` and host `api.telegram.org`, in the order the production transport uses. A destination other than `telegram` fails with `host_not_allowed`. A path that is not printable or carries `?` or `#`, a request timeout that is not a positive integer, an invalid header, no credential, or an `Authorization` header fails with `request_invalid`. A caller-signed credential fails with `credential_host_not_allowed`.
- It then reads the `messaging-credential` entry for the request's handle. A missing entry fails with `credential_unavailable`, an entry bound to another destination fails with `credential_host_not_allowed`, and a token that is not safe in a URL path, such as one with a slash, fails with `request_invalid`. A request that carries the token in its path, query, headers, or body also fails with `request_invalid`, so the token never reaches the log or the state. None of these appear in the record.
- It hashes the token in memory and compares the hash with `tokenSha256`. A token with no matching digest gets 401 `Unauthorized`.
- The path must be `/` followed by one of the served methods, such as `/getMe`: `getMe`, `getWebhookInfo`, `getUpdates`, `sendMessage`, `editMessageText`, and `answerCallbackQuery`. Any other path gets 404 `Not Found`.
- Parameters come from a JSON object body. A request with query parameters or a body that is not a JSON object gets 400.

Every response uses the Bot API envelope: `ok`, then `result`, or `error_code`, `description`, and for a 429 `parameters.retry_after`. The Bot API page does not document error descriptions, so the descriptions are the fixture's own values, written in the form Telegram uses. The methods behave this way:

- `getMe` returns the bot as a `User` with `is_bot` set to `true`.
- `getWebhookInfo` returns `url`, empty when no webhook is set, `has_custom_certificate` set to `false`, and `pending_update_count`.
- `getUpdates` returns pending updates in order, up to `limit`. An `offset` confirms every earlier update, and a confirmed update is never delivered again. With no pending update and a positive `timeout`, it holds the request until an update arrives or the timeout passes. A request timeout shorter than the poll fails with `ProviderTransportUncertain` `timeout`. It answers 409 while a webhook is set or a competing poller runs. The fixture accepts `allowed_updates` but does not filter by it, and it refuses a negative `offset`.
- `sendMessage` returns the sent `Message`. It needs a chat whose user has sent a start message. It answers 403 for a configured user who never started the bot and 400 for an unknown chat. Text must hold 1 to 4,096 UTF-16 code units. The only accepted reply markup is an inline keyboard of callback buttons, and each `callback_data` must hold 1 to 64 UTF-8 bytes. `protect_content` and `link_preview_options.is_disabled` appear in the returned message as `has_protected_content` and `link_preview_options`.
- `editMessageText` replaces the text and the buttons of a sent message and returns it with `edit_date`. An empty inline keyboard removes the buttons. The Bot API page does not say what an edit without `reply_markup` does, so the fixture keeps the buttons. An adapter that leaves out `reply_markup` then leaves the old buttons visible, which breaks the messaging rule that every edit sends `reply_markup`. An edit that changes neither text nor buttons gets 400 `message is not modified`.
- `answerCallbackQuery` records the answer `text` once and returns `true`. A second answer or an unknown query ID gets 400.

`openTelegramFixtureControl({ stateDirectory, configuration, clock })` returns the inputs that come from a Telegram user, or from another holder of the bot token, during a run. It works on the same state file, so a scenario can drive it from another process.

- `sendStart({ user, payload })` sends `/start <payload>` from the named user in that user's private chat, with a `bot_command` entity. Without a payload, it sends `/start`.
- `tapButton({ user, message, button, deliveredOn })` taps the button with that text as the named user and delivers a `callback_query` with the button's `callback_data`. The button can come from the message's current keyboard or an earlier one, as a phone with a stale view sends it. The query's `message` is `deliveredOn`, which defaults to `message`, as the message stands when `getUpdates` delivers it.
- `setWebhook({ url })` sets a webhook on the bot, as another integration that holds the token would. From then on, `getUpdates` answers 409 and `getWebhookInfo` reports the URL. `deleteWebhook()` removes it. A scenario calls them at the phase it chooses.
- Each user input fails with `TelegramFixtureInputRefused` and the reason `user_unknown`, `message_not_found`, or `button_not_found`, and stores nothing.

Faults come only from the configuration, and conditions come from the configuration or the two webhook inputs. `occurrence` counts every request routed to a method, from 1, including a request whose token fails. The kinds are:

- `status_429`: the request at that occurrence gets 429 with `retryAfterSeconds` as `retry_after`, and the fixture applies nothing for it.
- `drop_response`: the fixture applies the request at that occurrence, then fails with `ProviderTransportUncertain` `reset`.
- `webhook_set` with a `url`, and `webhook_delete`: set or clear the webhook that `getWebhookInfo` reports and that makes `getUpdates` answer 409.
- `competing_poller_start` and `competing_poller_stop`: start or stop a competing poller that makes `getUpdates` answer 409.

A response fault fires only when the request at its occurrence passes the token check. A condition fires once, on the first request that passes the token check at or after its occurrence. It takes effect before that request is answered, and its state lasts until another condition changes it.

The fixture keeps its state and request log in `<stateDirectory>/verification-telegram.sqlite`, outside the product database. It never writes a bot token to that file or to its errors. The state holds button `callback_data`, because a later tap needs it. `readTelegramFixtureRecord(stateDirectory)` returns these fields and leaves out `callback_data` and message text that users send:

- `requests`: `sequence`, `method`, `httpMethod`, `path`, `authorized`, `status`, `fault`, and `receivedAt`. A long poll has no status until the fixture answers it, and a request whose response was dropped never has one.
- `counters`: the occurrence count of each method.
- `faultUses`: `faultIndex` and `requestSequence` for each fault or condition that fired.
- `conditions`: `webhookUrl` and `competingPoller`.
- `messages`: `chatId`, `messageId`, `text`, `buttons` as rows of button text, `protectContent`, `linkPreviewDisabled`, `sentAt`, and `editedAt`.
- `updates`: `updateId`, `kind`, `userId`, `chatId`, `messageId`, and `confirmed`.
- `callbackQueries`: `callbackQueryId`, `userId`, `chatId`, `messageId`, `answered`, and `answerText`.

Counters, messages, pending updates, conditions, and fired faults continue after a restart on the same state directory.

The fixture proves Stendar's handling of the Bot API formats the reference documents. It does not prove compatibility with Telegram's live servers, real bot tokens, live flood limits, what an edit without `reply_markup` or with an empty inline keyboard does to live buttons, or production TLS. Only a live smoke against real Telegram proves the real Bot API path.

## What it does not prove

A passing run against the venue does not prove any of these:

- Paper and live rails.
- Provider protocols and reconciliation.
- Wallet signing.
- Chain submission.
- Desktop and helper decision surfaces.
