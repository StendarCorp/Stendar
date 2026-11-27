# pstack

`.agents/LICENSE` is pstack's MIT licence from https://github.com/cursor/plugins (`pstack/`). It covers the files and skills that `.agents/pstack.json` lists, which `pnpm skills:refresh-pstack` copies from upstream, and Stendar's edits to them in `.agents/patches/`. It does not cover the other skills in `.agents/skills/`.

`no-comments` is also from pstack. Stendar copied it by hand before pstack was vendored and has rewritten it since, so the refresh does not manage it. It is used under the same MIT licence. Stendar's edits to pstack files, in the patches and in `no-comments`, are released under that MIT licence too.

`.agents/pstack.json` records the vendored pstack skills, and `.agents/skill-sources.json` records the source of every other skill in `.agents/skills/`.
