import { annotateLog } from '@stendar/control/resources';

declare const failure: { readonly _tag: 'NewlyDeclaredError' };

export const annotated = annotateLog({ error: failure._tag });
