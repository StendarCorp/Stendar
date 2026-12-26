import type { McpServer } from '@modelcontextprotocol/server';

export const APP_CARD_URI = 'ui://stendar/approval-card';

export const APP_CARD_MIME_TYPE = 'text/html;profile=mcp-app';

export const registerApprovalCard = (
  server: McpServer,
  html: () => string | Promise<string>,
): void => {
  server.registerResource(
    'stendar_approval_card',
    APP_CARD_URI,
    {
      title: 'Stendar approval card',
      description:
        "Shows Stendar's terms for a proposal that waits for the human, with Approve and Reject.",
      mimeType: APP_CARD_MIME_TYPE,
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: APP_CARD_MIME_TYPE,
          text: await html(),
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );
};
