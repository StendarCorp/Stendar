import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const THROWN_BY_THE_TOOL_CODE = {
  error: 'throw new Error(process.env.TOOL_LOAD_FAILURE);',
  'no-text': 'throw Object.create(null);',
};

const { TOOL_LOAD_THROWS: thrown = 'error', LOGGER_THROWS: loggerThrows } = process.env;
if (!(thrown === 'error' || thrown === 'no-text')) throw new Error(`Unknown failure ${thrown}`);

registerHooks({
  load: (url, context, nextLoad) => {
    if (url.endsWith('/mcp/dist/tool-code.js')) {
      return { format: 'module', shortCircuit: true, source: THROWN_BY_THE_TOOL_CODE[thrown] };
    }
    if (loggerThrows === undefined || !url.endsWith('/mcp/dist/programs/logger.js')) {
      return nextLoad(url, context);
    }
    const logger = readFileSync(fileURLToPath(url), 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: `${logger}\nlogger.error = () => { throw new Error('No log'); };`,
    };
  },
});
