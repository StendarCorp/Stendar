import { getCollection, type CollectionEntry } from 'astro:content';

type Doc = CollectionEntry<'docs'>;

export type PublishedDoc = Doc & { body: string };

export function isPublishedDoc(entry: Doc): entry is PublishedDoc {
  const { body, data, filePath, id } = entry;
  return (
    !data.draft &&
    id !== '404' &&
    body !== undefined &&
    filePath !== undefined &&
    !/(?:^|[/\\])_/u.test(filePath)
  );
}

export async function getPublishedDocs(): Promise<PublishedDoc[]> {
  return (await getCollection('docs')).filter(isPublishedDoc);
}

export const markdownPath = (id: string) => `/${id || 'index'}.md`;
export const docsPath = (id: string) => (id === 'index' ? '/' : `/${id}/`);
