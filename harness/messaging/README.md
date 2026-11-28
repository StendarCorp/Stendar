# @stendar/messaging

Private module that holds the Telegram Bot API mechanics for messaging channels: request builders, response schemas, update classification, and message rendering.

Import `@stendar/messaging` to build the `getMe`, `getWebhookInfo`, and `getUpdates` requests and to parse their responses. `getUpdates` long-polls with a 30-second timeout and receives only `message` and `callback_query` updates. Every response and update stays `unknown` until the module's schemas parse it.

It also builds the `sendMessage`, `editMessageText`, and `answerCallbackQuery` requests and parses their responses. A sent message is plain text with no parse mode. `sendMessage` sets `link_preview_options` to `{"is_disabled": true}` and `protect_content` to `true`, and never sends the removed `disable_web_page_preview` parameter. Every `editMessageText` request sends `reply_markup` explicitly: the inline keyboard the message keeps, or an empty inline keyboard to remove the buttons. The module never uses `ReplyKeyboardRemove` or a custom reply keyboard.

The module owns the message templates. A proposal notice shows a heading, the decision material title, every `terms` line, the plan's expiry, and `stendar proposals list`. It never shows an `identifier` line. The renderer measures text in UTF-16 code units. When the notice with every `terms` line would exceed 4,096 units, it drops every `terms` line and shows a fixed line saying that the terms are too long to show here. It never truncates a value or shows a subset of `terms` lines. The result notice that replaces a proposal notice shows the title and a fixed result line. Request builders accept only text that the renderer produced.

Update classification returns a start-code message only for a `message` in a private chat whose sender ID equals the chat ID and whose text is `/start` followed by a start code. Every other update, including a group deep link such as `/start@bot <code>`, classifies as ignored.

A decision notice carries one button for each outcome it offers. Each button's `callback_data` is `v1:` followed by a 22-character base64url decision reference, which is 25 ASCII bytes, inside the 1 to 64 bytes that the Bot API allows. Approve appears only on a notice that shows every `terms` line. A shortened notice never carries Approve, and it keeps Reject when the offer includes it. A notice above the approval cap says why Approve is missing and names `stendar proposals list`. An edit can replace an old notice with a fixed line saying that a newer message replaces it.

A `callback_query` classifies as a decision tap only when it has a sender, an accessible message, and data in the `v1:` reference format. The Bot API marks an inaccessible message with a `date` of 0. A callback query without a valid sender classifies as ignored. Every other callback query classifies as an unusable tap that names only its query ID and sender, so the caller can answer it. The module builds `answerCallbackQuery` requests from a fixed set of answers of at most 200 characters, and one fixed answer covers every refused tap.

A start-code message's display name and an error's description are text that Telegram users or Telegram wrote. The module removes their control characters, the Unicode `Cc` category of C0, DEL, and C1, so a caller that prints or logs them cannot have its terminal rewritten. It keeps every other character and does not bound their length.

The module performs no I/O, reads no environment values, and imports nothing from control. A request names only the Bot API method and its parameters, never the bot token. The caller that sends a request adds the token to the request path.

See the [Telegram Bot API](https://core.telegram.org/bots/api), and [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md).
