export type StoredValue<A> =
  | { readonly kind: 'read'; readonly value: A }
  | { readonly kind: 'unreadable' };
