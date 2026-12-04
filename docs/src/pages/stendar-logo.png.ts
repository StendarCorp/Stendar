import type { APIRoute } from 'astro';

import logo from '../../../.github/stendar-logo.png?inline';

export const GET: APIRoute = () => fetch(logo);
