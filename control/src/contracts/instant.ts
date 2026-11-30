import { z } from 'zod';

export const OffsetDateTimeSchema = z.iso.datetime({ offset: true });

export const InstantSchema = OffsetDateTimeSchema.transform((value) =>
  new Date(value).toISOString(),
).pipe(z.iso.datetime({ precision: 3 }));
