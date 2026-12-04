import type { APIRoute, GetStaticPaths, InferGetStaticPropsType } from 'astro';

import { markdownMirror } from '../lib/markdown-mirror';
import { getPublishedDocs } from '../lib/published-docs';

export const getStaticPaths = (async () => {
  const docs = await getPublishedDocs();
  const docsIds = docs.map(({ id }) => id);
  return docs.map((doc) => ({ params: { page: doc.id }, props: { doc, docsIds } }));
}) satisfies GetStaticPaths;

export const GET: APIRoute<InferGetStaticPropsType<typeof getStaticPaths>> = ({
  props,
  site,
  url,
}) =>
  new Response(markdownMirror({ ...props, site: site ?? url }), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
