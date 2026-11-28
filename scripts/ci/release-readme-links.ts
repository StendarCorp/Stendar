import { linkedPath, markdownLinks } from '../security/markdown.ts';

export interface ShippedReadme {
  readonly file: string;
  readonly source: string;
}

export function unshippedReadmeLinks({
  readmes,
  ships,
}: {
  readonly readmes: readonly ShippedReadme[];
  readonly ships: (path: string) => boolean;
}): string[] {
  return readmes.flatMap(({ file, source }) =>
    markdownLinks(source).flatMap(({ line, target }) => {
      const path = linkedPath(file, target);
      const fromRoot = target.startsWith('/') && !target.startsWith('//');
      return path === undefined || (!fromRoot && ships(path))
        ? []
        : [`${file} line ${line} links ${target}, a path that the release does not ship`];
    }),
  );
}
