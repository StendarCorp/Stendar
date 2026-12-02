export const queryWithInputElements = (elements: number) => ({
  name: 'stendar_query',
  arguments: {
    kind: 'action.list',
    arguments: { samples: Array.from({ length: elements - 3 }, () => null) },
  },
});

export const inputElementLimitMessage = (maximum: number) =>
  `arguments contain more than the maximum of ${maximum} elements`;
