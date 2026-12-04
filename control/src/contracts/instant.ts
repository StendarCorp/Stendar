import { z } from 'zod';

export const OffsetDateTimeSchema = z.iso.datetime({ offset: true });

export const canonicalInstant = (value: string): string => new Date(value).toISOString();

export const InstantSchema = OffsetDateTimeSchema.transform(canonicalInstant).pipe(
  z.iso.datetime({ precision: 3 }),
);
