import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as control from '@stendar/control/contracts';
import * as relay from '@stendar/relay-protocol';

describe("control's copies of the relay wire rules", () => {
  it('are the 32-byte token rule and the refusal codes that the relay protocol owns', () => {
    expect(control.BYTES_32_BASE64URL.source).toBe(relay.BYTES_32_BASE64URL.source);
    expect(control.BYTES_32_BASE64URL.flags).toBe(relay.BYTES_32_BASE64URL.flags);
    expect(control.RelayRefusalCodeSchema.options).toEqual(relay.RelayRefusalCodeSchema.options);
    expect(z.toJSONSchema(control.RelayRefusalCodeSchema)).toEqual(
      z.toJSONSchema(relay.RelayRefusalCodeSchema),
    );
    expect(z.toJSONSchema(control.RelayTokenHashSchema)).toEqual(
      z.toJSONSchema(relay.RelayTokenHashSchema),
    );
  });
});
