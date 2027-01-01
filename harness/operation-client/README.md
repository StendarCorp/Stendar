# Operation client

`@stendar/operation-client` calls the daemon's operations. It releases an answer only after the operation's output contract and the request itself accept it.

```ts
import { openOperationClient } from '@stendar/operation-client';
import { operations } from '@stendar/operation-client/operations';

const result = await client.change(operations.connections.declineRequest, { requestId });
```

`read` takes only operations whose contract declares a read, and `change` takes every other operation. Both describe the operation, sign and send it, compare the answer's request ID with the one sent, parse the answer with the contract, compare it with the request, and only then say what happened.

| Result            | Meaning                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `succeeded`       | The operation answered, and the answer passed every check.                                    |
| `refused`         | The operation declined, and that answer passed every check.                                   |
| `rejected`        | The daemon turned the request away before the operation ran, or withheld a read's answer.     |
| `denied`          | The protocol refused the request, for example because of its credential.                      |
| `unavailable`     | The daemon doesn't offer the operation now. Nothing was sent.                                 |
| `not-sent`        | The request never left, and `because` says why.                                               |
| `unreadable`      | A read's answer was lost or failed a check.                                                   |
| `outcome-unknown` | A change was sent, and its answer was lost, withheld or failed a check. It may have happened. |

A change counts as `rejected` only when `rejectionChangedNothing` in `@stendar/control/contracts` lists the daemon's code. Any other code, also one this build doesn't know, makes it `outcome-unknown`.

An `outcome-unknown` result carries the request ID, the idempotency key if the operation is durable, and the fault. A client sends each change once. Asking for the same change again, typed or by name, returns the first result, unless that change was provably not made. A new key chosen by the caller makes it another change; a new challenge or signature doesn't. One client serves one command or one tool call.

Only the client can make an `Answered` value, and only the index can make an operation. Both classes have a private field, so a copy or a literal doesn't compile, and `isAnswered` tells a real answer from a cast at run time.

## Versions

The client compares the version and digests the daemon describes with the ones this build computes from the contract. A difference doesn't hold a request back. It goes out once, under the reference the daemon describes, and an answer that passes every check counts like any other. When the answer doesn't pass, the fault is `versions-differ` and carries both versions.

An operation this build doesn't know is sent by name too. Nothing here can read its answer, so its fault is always `operation-unknown-to-client`.

A typed read that the daemon describes as a change isn't sent.

`mismatchOf` puts such a fault into words for the user. They name the operation and both versions.

`OperationDescriptions` keeps what the daemon described, for a program that serves many commands. A client uses it only after it has read the daemon's capabilities, because a new catalog revision starts it over.

An emergency stop is always sent. Its entry in the index says so. It goes out when the lookup fails or says the operation is unavailable, when the caller's own record of it can't be made, and every time it is asked for. Only a request that can't be signed stays behind. When its answer can't be read, the result is `outcome-unknown`.

## Adding an operation

Each entry in `src/operations` pairs a contract with one check for every result kind. A check compares the request with the answer. Where there is nothing to compare, the entry gives one of three reasons:

- `asks-about-no-subject`: the request names nothing in particular.
- `names-no-subject`: this result carries nothing that names what was asked about.
- `names-another-subject`: this result names something else on purpose, such as the record it created.

An entry without a check for each result kind doesn't compile. The tests refuse an operation that the daemon publishes and the index leaves out, a check that accepts an answer about something else, and a field that the request and the answer both name but no check compares. Two lists hold the exact state for review: `tests/support/compared-answers.ts` has the fields each check compares, and `tests/support/unchecked-answers.ts` has every answer that isn't compared, with its reason.

## Calls by name

`queryByName` and `invokeByName` from `@stendar/operation-client/by-name` take an operation by name, for commands whose user names it. They run the same checks. `queryByName` always uses the daemon's query route, which refuses anything that isn't a read. Lint keeps this import to the commands listed as its owners.
