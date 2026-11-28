import { z } from 'zod';
import {
  canonicalJsonSha256,
  ExecutionPostureSchema,
  type ExecutionPosture,
} from '../contracts/index.js';

export const CONNECTOR_EVIDENCE_MAP_STATUSES = [
  'sandbox_validated',
  'tiny_live_validated',
  'not_validated',
] as const;
export const CONNECTOR_CREDENTIAL_KINDS = [
  'ecdsa_p256_signing_key',
  'ed25519_wallet_key',
  'opaque_bearer',
] as const;
export const CONNECTOR_OBSERVATION_CAPABILITIES = ['balance_snapshot'] as const;
export const CONNECTOR_HOST_ROLES = [
  'brokerage',
  'public_market_data',
  'chain_rpc',
  'verification_fixture',
] as const;

const CONNECTOR_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PROCEDURE_ID_PATTERN = /^[a-z0-9]+(_[a-z0-9]+)*$/;
const HOST_PATTERN =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*(?=[a-z0-9-]*[a-z])[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const CANONICAL_IPV4_OCTET = /^(?:0|[1-9][0-9]{0,2})$/;
const PATH_PREFIX_PATTERN = /^(\/[A-Za-z0-9._~-]+)*$/;
const HEADER_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const hostnameIsIpv4Address = (hostname: string): boolean => {
  const labels = hostname.split('.');
  return (
    labels.length === 4 &&
    labels.every((label) => CANONICAL_IPV4_OCTET.test(label) && Number(label) <= 255)
  );
};

type UrlHost =
  | { readonly kind: 'hostname'; readonly hostname: string }
  | { readonly kind: 'unparsable' };

const urlHost = (host: string): UrlHost => {
  try {
    return { kind: 'hostname', hostname: new URL(`https://${host}`).hostname };
  } catch {
    return { kind: 'unparsable' };
  }
};

const urlRewritesHostToIpv4Address = (host: string): boolean => {
  const parsed = urlHost(host);
  return parsed.kind === 'hostname' && hostnameIsIpv4Address(parsed.hostname);
};

type ConnectorHostRole = (typeof CONNECTOR_HOST_ROLES)[number];

const CREDENTIAL_BEARING_HOST_ROLES: ReadonlySet<ConnectorHostRole> = new Set([
  'brokerage',
  'verification_fixture',
]);

const procedureIdSchema = z.string().regex(PROCEDURE_ID_PATTERN);

const flagRepeatedValues = (
  context: z.RefinementCtx,
  values: readonly string[],
  pathTo: (index: number) => readonly (string | number)[],
  message: string,
): void => {
  values.forEach((value, index) => {
    if (values.indexOf(value) !== index) {
      context.addIssue({ code: 'custom', path: [...pathTo(index)], message });
    }
  });
};

export const ConnectorRailHostSchema = z
  .object({
    host: z
      .string()
      .min(1)
      .max(253)
      .regex(HOST_PATTERN)
      .superRefine((host, context) => {
        if (HOST_PATTERN.test(host) && urlRewritesHostToIpv4Address(host)) {
          context.addIssue({
            code: 'custom',
            message: 'a host is a lowercase DNS name',
          });
        }
      }),
    pathPrefix: z.string().regex(PATH_PREFIX_PATTERN),
    role: z.enum(CONNECTOR_HOST_ROLES),
    credentials: z.enum(['allowed', 'forbidden']),
    maximumResponseBytes: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((host, context) => {
    if (host.credentials === 'allowed' && !CREDENTIAL_BEARING_HOST_ROLES.has(host.role)) {
      context.addIssue({
        code: 'custom',
        path: ['credentials'],
        message: 'credentials are allowed only on brokerage or verification fixture hosts',
      });
    }
  });

export type ConnectorRailHost = z.infer<typeof ConnectorRailHostSchema>;

export const ConnectorCredentialSlotSchema = z.discriminatedUnion('kind', [
  z
    .object({
      slot: procedureIdSchema,
      kind: z.enum(CONNECTOR_CREDENTIAL_KINDS).exclude(['opaque_bearer']),
    })
    .strict(),
  z
    .object({
      slot: procedureIdSchema,
      kind: z.literal('opaque_bearer'),
      insertion: z
        .object({ kind: z.literal('header'), name: z.string().regex(HEADER_NAME_PATTERN) })
        .strict(),
    })
    .strict(),
]);

export type ConnectorCredentialSlot = z.infer<typeof ConnectorCredentialSlotSchema>;

export const ConnectorRailSchema = z
  .object({
    rail: ExecutionPostureSchema.exclude(['local_simulation']),
    hosts: z.array(ConnectorRailHostSchema).readonly(),
    credentialSlots: z.array(ConnectorCredentialSlotSchema).min(1).readonly(),
  })
  .strict()
  .superRefine((rail, context) => {
    flagRepeatedValues(
      context,
      rail.credentialSlots.map((slot) => slot.slot),
      (index) => ['credentialSlots', index, 'slot'],
      'a credential slot name appears only once on a rail',
    );
    const isFixtureRail = rail.rail === 'verification_fixture';
    for (const [index, host] of rail.hosts.entries()) {
      if ((host.role === 'verification_fixture') !== isFixtureRail) {
        context.addIssue({
          code: 'custom',
          path: ['hosts', index, 'role'],
          message: 'the verification fixture role belongs only to the verification fixture rail',
        });
      }
    }
  });

export type ConnectorRail = z.infer<typeof ConnectorRailSchema>;

const SETUP_GUIDE_AUTHORITY_PATTERN = /^https:\/\/[^/?#@]+(?:[/?#]|$)/u;

export const ConnectorSetupGuideUrlSchema = z
  .url({ protocol: /^https$/u, error: 'a setup guide URL is an https URL' })
  .max(512, { error: 'a setup guide URL has at most 512 characters' })
  .regex(SETUP_GUIDE_AUTHORITY_PATTERN, {
    error: 'a setup guide URL carries no user credentials',
  });

export const ConnectorDefinitionSchema = z
  .object({
    connectorId: z.string().min(3).max(64).regex(CONNECTOR_ID_PATTERN),
    revision: z.number().int().positive(),
    displayName: z.string().min(1).max(80),
    setupGuideUrl: ConnectorSetupGuideUrlSchema.optional(),
    rails: z.array(ConnectorRailSchema).min(1).readonly(),
    enrollmentVerification: z.object({ procedureId: procedureIdSchema }).strict(),
    observationCapabilities: z.array(z.enum(CONNECTOR_OBSERVATION_CAPABILITIES)).readonly(),
    liveCapabilityEvidence: z
      .array(
        z
          .object({
            capability: procedureIdSchema,
            status: z.enum(CONNECTOR_EVIDENCE_MAP_STATUSES),
          })
          .strict(),
      )
      .readonly(),
  })
  .strict()
  .superRefine((definition, context) => {
    flagRepeatedValues(
      context,
      definition.rails.map((rail) => rail.rail),
      (index) => ['rails', index, 'rail'],
      'a rail appears only once',
    );
    flagRepeatedValues(
      context,
      definition.observationCapabilities,
      (index) => ['observationCapabilities', index],
      'an observation capability appears only once',
    );
    flagRepeatedValues(
      context,
      definition.liveCapabilityEvidence.map((entry) => entry.capability),
      (index) => ['liveCapabilityEvidence', index, 'capability'],
      'a live capability appears only once',
    );
  });

export type ConnectorDefinition = z.infer<typeof ConnectorDefinitionSchema>;

export interface ConnectorDefinitionDescriptor {
  readonly connectorId: string;
  readonly revision: number;
  readonly definitionDigest: string;
}

export const connectorDefinitionDigest = (definition: ConnectorDefinition): string =>
  canonicalJsonSha256(ConnectorDefinitionSchema.parse(definition));

export const connectorDefinitionDescriptor = (
  definition: ConnectorDefinition,
): ConnectorDefinitionDescriptor => {
  const definitionDigest = connectorDefinitionDigest(definition);
  return { connectorId: definition.connectorId, revision: definition.revision, definitionDigest };
};

export const connectorRailFor = (
  definition: ConnectorDefinition,
  rail: ExecutionPosture,
): ConnectorRail | null => definition.rails.find((entry) => entry.rail === rail) ?? null;
