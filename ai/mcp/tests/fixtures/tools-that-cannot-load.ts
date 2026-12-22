import { registerHooks } from 'node:module';

registerHooks({
  load: (url, context, nextLoad) => {
    if (url.endsWith('/mcp/dist/server.js')) {
      throw new Error(process.env.TOOL_LOAD_FAILURE);
    }
    return nextLoad(url, context);
  },
});
