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
      if (path === undefined || (!fromRoot && ships(path))) return [];
      return [
        fromRoot
          ? `${file} line ${line} links ${target} from the filesystem root, which a reader of the release cannot resolve`
          : `${file} line ${line} links ${target}, a path that the release does not ship`,
      ];
    }),
  );
}

export function relativeReadmeLinks(readmes: readonly ShippedReadme[]): string[] {
  return readmes.flatMap(({ file, source }) =>
    markdownLinks(source).flatMap(({ line, target }) =>
      linkedPath(file, target) === undefined
        ? []
        : [
            `${file} line ${line} links ${target} by a relative path; link it by its https://github.com/StendarCorp/Stendar/blob/main address or its docs site address, because the release can ship this README without the file`,
          ],
    ),
  );
}
