import { config } from 'zod';

config({ jitless: true });

await import('./page.js');
