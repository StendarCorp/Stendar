import { warmUpBrowser } from './chrome.js';

export default async function setup(): Promise<void> {
  const failure = await warmUpBrowser();
  if (failure !== undefined) {
    process.stderr.write(
      `The browser warm-up could not start Chrome, so the first browser test starts it cold: ${failure}\n`,
    );
  }
}
