export interface EarlierBuildMigrationUnit {
  readonly unitId: string;
  readonly factId: string;
}

export const EARLIER_BUILD_MIGRATION_UNITS: readonly EarlierBuildMigrationUnit[] = [
  { unitId: 'production-composition-1', factId: 'lifecycle.migration-history' },
  { unitId: 'production-composition-2', factId: 'lifecycle.admission-epochs' },
  { unitId: 'production-composition-3', factId: 'lifecycle.execution-generations' },
  { unitId: 'production-composition-4', factId: 'lifecycle.activation-records' },
  { unitId: 'production-composition-5', factId: 'lifecycle.capability-activations' },
  { unitId: 'production-composition-6', factId: 'lifecycle.trusted-time-checkpoints' },
  { unitId: 'production-composition-7', factId: 'lifecycle.installation-identity-generations' },
  { unitId: 'production-composition-8', factId: 'identity.humans' },
  { unitId: 'production-composition-9', factId: 'identity.workspaces' },
  { unitId: 'production-composition-10', factId: 'identity.workspaces' },
  { unitId: 'production-composition-11', factId: 'identity.authenticators' },
  { unitId: 'production-composition-12', factId: 'identity.authentication-throttle' },
  { unitId: 'production-composition-13', factId: 'identity.authentication-settings' },
  { unitId: 'production-composition-14', factId: 'identity.enrollment-attempts' },
  { unitId: 'production-composition-15', factId: 'identity.enrollment-attempts' },
  { unitId: 'production-composition-16', factId: 'identity.non-human-principals' },
  { unitId: 'production-composition-17', factId: 'identity.credentials' },
  { unitId: 'production-composition-18', factId: 'identity.credentials' },
  { unitId: 'production-composition-19', factId: 'identity.recovery-code-sets' },
  { unitId: 'production-composition-20', factId: 'identity.recovery-code-sets' },
  { unitId: 'production-composition-21', factId: 'identity.recovery-code-sets' },
  { unitId: 'production-composition-22', factId: 'identity.recovery-code-sets' },
  { unitId: 'production-composition-23', factId: 'identity.recovery-code-sets' },
  { unitId: 'production-composition-24', factId: 'identity.recovery-code-sets' },
  { unitId: 'production-composition-25', factId: 'authority.grants' },
  { unitId: 'production-composition-26', factId: 'authority.routes' },
  { unitId: 'production-composition-27', factId: 'authority.routes' },
  { unitId: 'production-composition-28', factId: 'authority.control-change-requests' },
  { unitId: 'production-composition-29', factId: 'authority.idempotency-bindings' },
  { unitId: 'production-composition-30', factId: 'authority.assignments' },
  { unitId: 'production-composition-31', factId: 'authority.decisions' },
  { unitId: 'production-composition-32', factId: 'governance.acknowledgment-records' },
  { unitId: 'production-composition-33', factId: 'governance.acknowledgment-records' },
  { unitId: 'production-composition-34', factId: 'audit.chain-records' },
  { unitId: 'production-composition-35', factId: 'audit.chain-records' },
  { unitId: 'production-composition-36', factId: 'audit.chain-records' },
  { unitId: 'production-composition-37', factId: 'audit.evidence-signing-lineage' },
  { unitId: 'production-composition-38', factId: 'audit.evidence-manifests' },
  { unitId: 'production-composition-39', factId: 'audit.evidence-manifests' },
  { unitId: 'production-composition-40', factId: 'lifecycle.lineage-posture' },
  { unitId: 'production-composition-41', factId: 'authority.control-change-requests' },
  { unitId: 'production-composition-42', factId: 'authority.idempotency-bindings' },
  { unitId: 'production-composition-43', factId: 'authority.assignments' },
  { unitId: 'production-composition-44', factId: 'authority.decisions' },
  { unitId: 'production-composition-45', factId: 'authority.control-change-requests' },
  { unitId: 'production-composition-46', factId: 'authority.idempotency-bindings' },
  { unitId: 'production-composition-47', factId: 'authority.assignments' },
  { unitId: 'production-composition-48', factId: 'authority.decisions' },
  { unitId: 'production-composition-49', factId: 'authority.policy-revisions' },
  { unitId: 'production-composition-50', factId: 'authority.policy-revisions' },
  { unitId: 'production-composition-51', factId: 'authority.standing-authorizations' },
  { unitId: 'production-composition-52', factId: 'authority.reservations' },
  { unitId: 'production-composition-53', factId: 'authority.reservations' },
  { unitId: 'production-composition-54', factId: 'authority.usage' },
  { unitId: 'production-composition-55', factId: 'authority.emergency-restrictions' },
  { unitId: 'production-composition-56', factId: 'authority.emergency-restrictions' },
  { unitId: 'production-composition-57', factId: 'authority.emergency-grants' },
  { unitId: 'production-composition-58', factId: 'authority.emergency-grants' },
  { unitId: 'production-composition-59', factId: 'authority.emergency-grants' },
  { unitId: 'production-composition-60', factId: 'authority.approval-settings' },
  { unitId: 'production-composition-61', factId: 'authority.proposal-assignments' },
  { unitId: 'production-composition-62', factId: 'authority.proposal-assignments' },
  { unitId: 'production-composition-63', factId: 'authority.proposal-decisions' },
  { unitId: 'production-composition-64', factId: 'actions.plans' },
  { unitId: 'production-composition-65', factId: 'actions.records' },
  { unitId: 'production-composition-66', factId: 'actions.records' },
  { unitId: 'production-composition-67', factId: 'actions.records' },
  { unitId: 'production-composition-68', factId: 'actions.records' },
  { unitId: 'production-composition-69', factId: 'actions.idempotency-bindings' },
  { unitId: 'production-composition-70', factId: 'actions.attempts' },
  { unitId: 'production-composition-71', factId: 'actions.outcome-evidence' },
  { unitId: 'production-composition-72', factId: 'actions.cancellation-requests' },
  { unitId: 'production-composition-73', factId: 'actions.cancellation-requests' },
  { unitId: 'production-composition-74', factId: 'actions.claims' },
  { unitId: 'production-composition-75', factId: 'actions.restart-hold' },
  { unitId: 'production-composition-76', factId: 'books.accounts' },
  { unitId: 'production-composition-77', factId: 'books.instruments' },
  { unitId: 'production-composition-78', factId: 'books.orders' },
  { unitId: 'production-composition-79', factId: 'books.fills' },
  { unitId: 'production-composition-80', factId: 'books.acquisitions' },
  { unitId: 'production-composition-81', factId: 'books.fees' },
  { unitId: 'production-composition-82', factId: 'books.observations' },
  { unitId: 'production-composition-83', factId: 'books.observations' },
  { unitId: 'production-composition-84', factId: 'books.contradictions' },
];

export interface FrozenMigrationUnit {
  readonly unitId: string;
  readonly factId: string;
  readonly definitionChecksum: string;
}

const APPEND_ROUTE =
  'Put the released definition back as it was and append a new migration unit at the end of PRODUCTION_PERSISTENCE_DEFINITIONS.';

export const frozenMigrationDrift = (input: {
  readonly frozen: readonly FrozenMigrationUnit[];
  readonly current: readonly FrozenMigrationUnit[];
}): readonly string[] => [
  ...input.frozen.flatMap((frozen, index) => {
    const current = input.current[index];
    if (current === undefined) {
      return [
        `Released migration unit ${frozen.unitId} (${frozen.factId}) was removed. ${APPEND_ROUTE}`,
      ];
    }
    return current.unitId === frozen.unitId &&
      current.factId === frozen.factId &&
      current.definitionChecksum === frozen.definitionChecksum
      ? []
      : [
          `Released migration unit ${frozen.unitId} (${frozen.factId}) changed in place. ${APPEND_ROUTE}`,
        ];
  }),
  ...input.current
    .slice(input.frozen.length)
    .map(
      (unit) =>
        `Migration unit ${unit.unitId} (${unit.factId}) is not frozen yet. Append ${JSON.stringify(unit)} to FROZEN_MIGRATION_UNITS in apps/local-runtime/tests/fixtures/redesign/released-migration-sequence.ts.`,
    ),
];

export const FROZEN_MIGRATION_UNITS: readonly FrozenMigrationUnit[] = [
  {
    unitId: 'production-composition-1',
    factId: 'lifecycle.migration-history',
    definitionChecksum: '2f43b46be12f4bf0130838bdfd110a43a190bbd62b2931e98e283a3d1820fb5d',
  },
  {
    unitId: 'production-composition-2',
    factId: 'lifecycle.admission-epochs',
    definitionChecksum: 'b61bb230edce7b27eb7ecdba86f5dd2d0c9de0a997b27703f0b58b100a3687f4',
  },
  {
    unitId: 'production-composition-3',
    factId: 'lifecycle.execution-generations',
    definitionChecksum: 'f7d2b2756e2925be8296b4277e84299729d38806e771750c77e5de718b8e90c0',
  },
  {
    unitId: 'production-composition-4',
    factId: 'lifecycle.activation-records',
    definitionChecksum: 'f64909264c7cef14a0c0234ec5fedf62f7643773c0f8248835e6870aa2316c4c',
  },
  {
    unitId: 'production-composition-5',
    factId: 'lifecycle.capability-activations',
    definitionChecksum: '93b5966c43f53d1d09a83bfd2abde97dc48ef54ef098ac1617db113e61789e84',
  },
  {
    unitId: 'production-composition-6',
    factId: 'lifecycle.trusted-time-checkpoints',
    definitionChecksum: 'b09cbbaab7a71af70a4ac30fb53134078537c2eff0d144d5fc02dfcc805ac8ce',
  },
  {
    unitId: 'production-composition-7',
    factId: 'lifecycle.installation-identity-generations',
    definitionChecksum: '0af727f8e62407c72e22adab3e588dbcaee37783627e07becc9ab3872e296425',
  },
  {
    unitId: 'production-composition-8',
    factId: 'identity.humans',
    definitionChecksum: '6a3c302f65217304c84cb3236e23cd41bf1a8190bbd6336e21e954743545b86a',
  },
  {
    unitId: 'production-composition-9',
    factId: 'identity.workspaces',
    definitionChecksum: 'b62fab6a768398b1763d48b556d8eaf3f941781c6258c09200c002dc56a23c21',
  },
  {
    unitId: 'production-composition-10',
    factId: 'identity.workspaces',
    definitionChecksum: '1c16fad4f3548d8982301fa27efe64a6a71598a26c6bfa13383a6f252dc83a68',
  },
  {
    unitId: 'production-composition-11',
    factId: 'identity.authenticators',
    definitionChecksum: 'f53d54c1f52af241f9bd0a270503e8673c8d32a14ffebec81b19d38eb1694845',
  },
  {
    unitId: 'production-composition-12',
    factId: 'identity.authentication-throttle',
    definitionChecksum: '500c4f7113f6f06ae342532a319f948a962cc6ebeea475b0eb27da6f7e10f2c3',
  },
  {
    unitId: 'production-composition-13',
    factId: 'identity.authentication-settings',
    definitionChecksum: '02317868d17b9693b091d0269b19a09a4e633bbc398452ddfa2390d97b4c003f',
  },
  {
    unitId: 'production-composition-14',
    factId: 'identity.enrollment-attempts',
    definitionChecksum: '5dc49d502763efd32c28cbe9b33bf70e778d3a6094a7850559b9094168628b73',
  },
  {
    unitId: 'production-composition-15',
    factId: 'identity.enrollment-attempts',
    definitionChecksum: 'd6d946dbc37aa8cb5869875bd35510bad2b6a8fda713167c18adcb3f19b54129',
  },
  {
    unitId: 'production-composition-16',
    factId: 'identity.non-human-principals',
    definitionChecksum: '535d16e3b6174b53c85bf95133611c76a1850245ef3f2e3fde4b174897864c0d',
  },
  {
    unitId: 'production-composition-17',
    factId: 'identity.credentials',
    definitionChecksum: '60ee63a235c0e209668cde07322266be166a06d6ffaca74f1e7d76f6238fb4b0',
  },
  {
    unitId: 'production-composition-18',
    factId: 'identity.credentials',
    definitionChecksum: 'c93fa90d77f6cbef052088cecc215ab3a8c75e8a37b48850693698934226e566',
  },
  {
    unitId: 'production-composition-19',
    factId: 'identity.recovery-code-sets',
    definitionChecksum: 'd59965aaddfb98b894d6bdc4052610c80d70fd06a92db85dc0924b7baac335fc',
  },
  {
    unitId: 'production-composition-20',
    factId: 'identity.recovery-code-sets',
    definitionChecksum: '7e3b39e17a65b8e011d104ee8a2b28600c63023d32e73f7b842e1953cf250279',
  },
  {
    unitId: 'production-composition-21',
    factId: 'identity.recovery-code-sets',
    definitionChecksum: 'b852ec9c2185a3ca01b4228facc7d7cebd61a67eddd44a511d547f38757defd2',
  },
  {
    unitId: 'production-composition-22',
    factId: 'identity.recovery-code-sets',
    definitionChecksum: 'a33925de09d905a60934f4c62d1562a70fef8d78fb70995e55e4df8da4072e54',
  },
  {
    unitId: 'production-composition-23',
    factId: 'identity.recovery-code-sets',
    definitionChecksum: 'c9f368f69a04bb3d1fc9e8ae4848506832a5747a92aa0c7f5401f5ca83a02100',
  },
  {
    unitId: 'production-composition-24',
    factId: 'identity.recovery-code-sets',
    definitionChecksum: '159b8bcb881fa0e5867773f923c6173d3ad97306c2e6cc994451a7cafadd1ace',
  },
  {
    unitId: 'production-composition-25',
    factId: 'authority.grants',
    definitionChecksum: '1c2bde1a46d7f1088855e585dc4187b9a31e64178d27f7cb033fc16768b44fee',
  },
  {
    unitId: 'production-composition-26',
    factId: 'authority.routes',
    definitionChecksum: 'f7993e3b0ad37a9506b129bb5f852036b7671cc8824a9ce7a283e73ff8b75a93',
  },
  {
    unitId: 'production-composition-27',
    factId: 'authority.routes',
    definitionChecksum: '8e5b118fde5b76337a9698986408f898b4cb5e825fc2a3ffb842bc157b83289f',
  },
  {
    unitId: 'production-composition-28',
    factId: 'governance.acknowledgment-records',
    definitionChecksum: 'faef3b24a300cd2c7244ae32de8afaf42214f3ce6490a424099c69ec26ff27d9',
  },
  {
    unitId: 'production-composition-29',
    factId: 'governance.acknowledgment-records',
    definitionChecksum: '4403c8d17a27928750372661669078acebf51f9a10c5ee604f81c55725c24874',
  },
  {
    unitId: 'production-composition-30',
    factId: 'audit.chain-records',
    definitionChecksum: 'a15ea788402d734f3d1dfe2fdf90c238e199222a7252a74d6b013ed66c8becdd',
  },
  {
    unitId: 'production-composition-31',
    factId: 'audit.chain-records',
    definitionChecksum: 'b8e7e1b16e3fff4629fa10d8e22469a3336b5c908a3f7943f1f8e1b2502431c2',
  },
  {
    unitId: 'production-composition-32',
    factId: 'audit.chain-records',
    definitionChecksum: '96a39280689db17d967610cb5fd690633af72e6f061a7f9e4fc52701ebd06e12',
  },
  {
    unitId: 'production-composition-33',
    factId: 'audit.evidence-signing-lineage',
    definitionChecksum: 'cf96d4f235512912d311b115759f5e87a33a624b08e3d5321b021023077b14e6',
  },
  {
    unitId: 'production-composition-34',
    factId: 'audit.evidence-manifests',
    definitionChecksum: '524a0f5915432a48d90b438d87a042da302baf0e6e282702436170a62d26d077',
  },
  {
    unitId: 'production-composition-35',
    factId: 'audit.evidence-manifests',
    definitionChecksum: '665f7ef5e392caab5f323f3c22de836ede9b3c0de380ea8f3630302eb3909965',
  },
  {
    unitId: 'production-composition-36',
    factId: 'lifecycle.lineage-posture',
    definitionChecksum: '9d6e4e7b5b34c29a4e63e5ad21ad7d8dbd55bf1dede35d3934f99526aa15f3c7',
  },
  {
    unitId: 'production-composition-37',
    factId: 'authority.control-change-requests',
    definitionChecksum: '16095ccbd77b6a4d2071b5bb486d13c474ddd7db1bca20b99cd2065e567936a4',
  },
  {
    unitId: 'production-composition-38',
    factId: 'authority.idempotency-bindings',
    definitionChecksum: 'b11b04b27856f4fa046fc4ffbc9b703e589b72c29bf406d2fca070ef9c6bfad9',
  },
  {
    unitId: 'production-composition-39',
    factId: 'authority.assignments',
    definitionChecksum: 'f6289f72549f4218c9075fcd401d5da9b2c5b994de6f0695d688d4415b82a408',
  },
  {
    unitId: 'production-composition-40',
    factId: 'authority.decisions',
    definitionChecksum: '7a2238fc08a35f18f3b32a0501449f555df93b21f0af2db244591105dc0eb96e',
  },
  {
    unitId: 'production-composition-41',
    factId: 'authority.policy-revisions',
    definitionChecksum: '7910a6f47d375053d760cb9c263a29837cc16b1332dd7cca8c3d55f2767117a7',
  },
  {
    unitId: 'production-composition-42',
    factId: 'authority.policy-revisions',
    definitionChecksum: 'f89caa9fb59431242d5fab78c054c094632fd176f62ac5e138140d7198438ab3',
  },
  {
    unitId: 'production-composition-43',
    factId: 'authority.standing-authorizations',
    definitionChecksum: 'a9caa9fba3e60ce9c9155babee5cdef0c3053f7b18de8f56e447fff032802ff5',
  },
  {
    unitId: 'production-composition-44',
    factId: 'authority.reservations',
    definitionChecksum: '70600b245680589344f56c788a108fff7d618313dae6d8b2fcb4733a5fcb291b',
  },
  {
    unitId: 'production-composition-45',
    factId: 'authority.reservations',
    definitionChecksum: 'aab7db2f28998177b3f65669be4c546c822ea3f719c7b4e8fcb8e934af33db8e',
  },
  {
    unitId: 'production-composition-46',
    factId: 'authority.usage',
    definitionChecksum: '5dea1846a8081a17108cd0af8346051e5fea5ca5b830282f8d7f9ad8b0fb7f0f',
  },
  {
    unitId: 'production-composition-47',
    factId: 'authority.emergency-restrictions',
    definitionChecksum: 'e6e51c82c1ba914bbbf891198441663b39ca3f7ad6f62b708a671925c1ce09f8',
  },
  {
    unitId: 'production-composition-48',
    factId: 'authority.emergency-restrictions',
    definitionChecksum: '86d6708a7d4a59b2da4436a4f2f9057eae5df2ec11e855dddb7abd5e3ffc4a5b',
  },
  {
    unitId: 'production-composition-49',
    factId: 'authority.emergency-grants',
    definitionChecksum: 'b21aaae9928f8064c95141dea9b67d5926f319dc81f3641f1081e9ce230e2bb1',
  },
  {
    unitId: 'production-composition-50',
    factId: 'authority.emergency-grants',
    definitionChecksum: '9e0298d50381441242e4bf0dfeb81930275da942f3cc174ee02f0d605906651a',
  },
  {
    unitId: 'production-composition-51',
    factId: 'authority.emergency-grants',
    definitionChecksum: 'b0441f70048110885e2ad670a3b7e305e07644b69d140f5e246b12c2ae873a8f',
  },
  {
    unitId: 'production-composition-52',
    factId: 'authority.approval-settings',
    definitionChecksum: '5b28a68d3633151e1c0e34fc7730b1cc0f68a796ef814c4708f2cc24775556f1',
  },
  {
    unitId: 'production-composition-53',
    factId: 'authority.proposal-assignments',
    definitionChecksum: '08703b6fe3ad5e79db5a2b32cef181ee2edb26ee8170adba4cd0b9bbd86c3064',
  },
  {
    unitId: 'production-composition-54',
    factId: 'authority.proposal-assignments',
    definitionChecksum: '7c6c4f83b9780b286af14ab251e37d379b90a484f1910c43b1c9d9c455f2c0da',
  },
  {
    unitId: 'production-composition-55',
    factId: 'authority.proposal-decisions',
    definitionChecksum: '3732e749a18356e7ae3699257b7b5a41c91296f4012412375ff9e575d14214cc',
  },
  {
    unitId: 'production-composition-56',
    factId: 'actions.plans',
    definitionChecksum: '75eb6197ddae8607cdb21252c4007da1e5aa8d1a017dac4a76666139da4b7da3',
  },
  {
    unitId: 'production-composition-57',
    factId: 'actions.records',
    definitionChecksum: '4e906c353ad0a689313a50cc0c8dc60b4206d733ecb4c6881cab22aacc5e91ce',
  },
  {
    unitId: 'production-composition-58',
    factId: 'actions.records',
    definitionChecksum: 'a72ed58e26e8c0a16972bb99d6d84b9525236178a020273bad8155775f05d22a',
  },
  {
    unitId: 'production-composition-59',
    factId: 'actions.records',
    definitionChecksum: '44f9679ebd2fce7b2937937218e6c521ea6c65f1229714f0bcbb1fa37616b502',
  },
  {
    unitId: 'production-composition-60',
    factId: 'actions.idempotency-bindings',
    definitionChecksum: '81cd63cac23451a959864692576f8cf443cdee2bf859407ad8d169c351cb911e',
  },
  {
    unitId: 'production-composition-61',
    factId: 'actions.attempts',
    definitionChecksum: 'c304ca84fa753cb704402b8059d0e72a9b67292609b45e115e624e38aed93606',
  },
  {
    unitId: 'production-composition-62',
    factId: 'actions.outcome-evidence',
    definitionChecksum: '7d61f2820bf9f9cee7ee05201ef15493e1893dd1ef31e9e1c4206a15f39a97a4',
  },
  {
    unitId: 'production-composition-63',
    factId: 'actions.cancellation-requests',
    definitionChecksum: 'faab93555b64839ef21b975fc4b7f3d9574741cdb310be19b7fba697b902c428',
  },
  {
    unitId: 'production-composition-64',
    factId: 'actions.cancellation-requests',
    definitionChecksum: 'e089d43f935b2b9bac4d493daaf7e485dbba8c5196e5fa45edb9c7c070f40abe',
  },
  {
    unitId: 'production-composition-65',
    factId: 'actions.claims',
    definitionChecksum: 'f1f4d2de8b1d264d31e71b7f517c70566fe04388b3174b1f2d8fd349cf12545a',
  },
  {
    unitId: 'production-composition-66',
    factId: 'actions.restart-hold',
    definitionChecksum: 'caa43c4a333253cbb5ca0b0a1e096a53ef5ca29764f35a740e138def0866d513',
  },
  {
    unitId: 'production-composition-67',
    factId: 'books.accounts',
    definitionChecksum: '92942d0363fb8297ad04a3b74591453f88f011dcebfda0ece4daf25568b3447c',
  },
  {
    unitId: 'production-composition-68',
    factId: 'books.instruments',
    definitionChecksum: 'e069bb60452641d3e61cdd8425b2df8a25110b74faee010e0b2f6f83f2c2b766',
  },
  {
    unitId: 'production-composition-69',
    factId: 'books.orders',
    definitionChecksum: 'cd6518939c02e3e66091866b61b035c16b96e0d999d4aa6895c6c7f72ac4b572',
  },
  {
    unitId: 'production-composition-70',
    factId: 'books.fills',
    definitionChecksum: '42f7a865b379b798b96ff73149c0c979e667205c68555ca9e4679a556407989c',
  },
  {
    unitId: 'production-composition-71',
    factId: 'books.acquisitions',
    definitionChecksum: '46dac3ce11dd76636a128f863b15f2aaf5f4ef26d2ca58258480f02149d9c1f2',
  },
  {
    unitId: 'production-composition-72',
    factId: 'books.fees',
    definitionChecksum: 'd65008f00da0af024add0048e6ae1f8c0a0efa67f68217d242504682bca5b7c6',
  },
  {
    unitId: 'production-composition-73',
    factId: 'books.observations',
    definitionChecksum: '36170a11e0263194e341962e232fd4b8e08420da14d7812b8aeddcd8517f4556',
  },
  {
    unitId: 'production-composition-74',
    factId: 'books.observations',
    definitionChecksum: 'fcd375eeb387e2014bd00dfba4a780ad43607217ded4b8781e5bc2187cdcd0a1',
  },
  {
    unitId: 'production-composition-75',
    factId: 'books.contradictions',
    definitionChecksum: '0ac780a732f11976f30f9cf9f6de1930eba43556b85da14e9aec9e748f529163',
  },
  {
    unitId: 'production-composition-76',
    factId: 'lifecycle.installation-identity-staging',
    definitionChecksum: 'b16b2c05b5fef5543f44d8939c292102b8857b80d5c1e5c0ec416966856febb4',
  },
  {
    unitId: 'production-composition-77',
    factId: 'authority.messaging-channels',
    definitionChecksum: '90d1c824bc423bbe6034d787cd0fa09078f1b51c7c477bf8568e319b7cf3e136',
  },
  {
    unitId: 'production-composition-78',
    factId: 'authority.messaging-channels',
    definitionChecksum: '51cd9c40ea39b22e9adae794c9f80eb7833bcbfe7b7a33536bdbe6e12f41c3e5',
  },
  {
    unitId: 'production-composition-79',
    factId: 'authority.messaging-poll-positions',
    definitionChecksum: '752f68c952162bddbe0ff0d82fb5bb7728d210a09f2aeb563998723cfbabd7b3',
  },
  {
    unitId: 'production-composition-80',
    factId: 'authority.messaging-secret-effects',
    definitionChecksum: '6c49e8647ca9ae5d92a3ba19d7fbddce0b0be8026b2d8398b5fbf6418a6c2213',
  },
  {
    unitId: 'production-composition-81',
    factId: 'authority.messaging-deliveries',
    definitionChecksum: 'b00a01df0f7a59ac62eb4242fee7f50f3c403092d88a25e94bd3c9ef2a887a35',
  },
  {
    unitId: 'production-composition-82',
    factId: 'authority.messaging-references',
    definitionChecksum: '41373d778f8d30b0c997a2a6874fdf5f0514b0355f1bb0e8967136228d914c78',
  },
  {
    unitId: 'production-composition-83',
    factId: 'authority.messaging-references',
    definitionChecksum: '9363a127e2b1c8470adc8d5eaa8fe17e5113b33029067d4cfc69d81f2e5ece9f',
  },
  {
    unitId: 'production-composition-84',
    factId: 'authority.messaging-refused-taps',
    definitionChecksum: '6ec775f5678bdfc9389883f2f236019c6c7c45749d4a5bf0eeae1e49a959c4f0',
  },
  {
    unitId: 'production-composition-85',
    factId: 'connectors.revisions',
    definitionChecksum: 'f37d2f8fb617bdb1b22b9cc474938aca3839a6bfeb386507b47a56a2937f2117',
  },
  {
    unitId: 'production-composition-86',
    factId: 'connections.enrollment-requests',
    definitionChecksum: '676156adbf2df288991896c9324cb31aad8feaab91938c4fd7f965b8df51f3b5',
  },
  {
    unitId: 'production-composition-87',
    factId: 'connections.enrollment-claims',
    definitionChecksum: '8e22a5accb40a44f1cf4d926529caf5701fb9fd2c8fd36339320d136ca2a9e70',
  },
  {
    unitId: 'production-composition-88',
    factId: 'connections.enrollment-claims',
    definitionChecksum: '44cb3fa27454b55ca03d6b3bb77d32f0685a17ad8ccbe61aa7d00c4d2049d441',
  },
  {
    unitId: 'production-composition-89',
    factId: 'connections.idempotency-bindings',
    definitionChecksum: '71f4d0cd77badc6f5ff849abb092866dcea999d135224a980e15fde778642898',
  },
  {
    unitId: 'production-composition-90',
    factId: 'connections.records',
    definitionChecksum: '8b9897091a54adba2b6457c626332ce3e65db2a6568b93e3a2456bfe67f48059',
  },
  {
    unitId: 'production-composition-91',
    factId: 'connections.records',
    definitionChecksum: '9a7f9d793114ec663157ca90b9f1c6f190ffb21d6786a40b6bfa13340fb16819',
  },
  {
    unitId: 'production-composition-92',
    factId: 'connections.secret-effects',
    definitionChecksum: 'bdd940aac10f75b3878adf2e76bd1335b9e2f74e5cda9c41277eb8d329a8289f',
  },
  {
    unitId: 'production-composition-93',
    factId: 'connections.observation-status',
    definitionChecksum: 'a4cffa34d4bcd7320ddcc2cd3fc91ddb43ff7c1f0c869b58f7d1f0dcdada2835',
  },
  {
    unitId: 'production-composition-94',
    factId: 'books.observations',
    definitionChecksum: 'c9ec88142fa088e95ba83c8121343be4a8c7c7201100ecb96661e78aca79c5b0',
  },
  {
    unitId: 'production-composition-95',
    factId: 'authority.capability-controls',
    definitionChecksum: '1196befce4139ccfb01b7f7eb6b6545ae2ae448ac7cd935969f10971829b24fc',
  },
  {
    unitId: 'production-composition-96',
    factId: 'authority.valuation-settings',
    definitionChecksum: '5bf5303d079ef02df21d0ed766d9ea7787052940c31543d6b51bf13680ac8158',
  },
  {
    unitId: 'production-composition-97',
    factId: 'authority.card-approval-cap',
    definitionChecksum: '73ebd8fbde59ff211c79848ffd048a2bf92350fcb7bf2c788f570571683a76a9',
  },
  {
    unitId: 'production-composition-98',
    factId: 'authority.proposal-card-decisions',
    definitionChecksum: '34ea98b31f402df18c0329d5c31f72a72dd46d8d19a5e4395a8009952afeff3c',
  },
  {
    unitId: 'production-composition-99',
    factId: 'identity.credentials',
    definitionChecksum: 'cc45a304a02b1ca4662fb9ec5537aa8b1da4ffe655110178aedd4a74a7815977',
  },
  {
    unitId: 'production-composition-100',
    factId: 'authority.relay-settings',
    definitionChecksum: '49bca54039cd72b7955fe8aac57ac0369aa919d9955be3cce30b22d52373442f',
  },
  {
    unitId: 'production-composition-101',
    factId: 'authority.paired-phone-challenges',
    definitionChecksum: 'd1f6afd49d18ca8c2bfc526d2bce7f5b45723b9f6007487b93bea085a489c957',
  },
  {
    unitId: 'production-composition-102',
    factId: 'authority.paired-phone-challenges',
    definitionChecksum: 'b0db64604c407760ebdbb08195a2ebe65ed6783f9a5d66bd4b0b3dc2d0379069',
  },
  {
    unitId: 'production-composition-103',
    factId: 'authority.control-change-requests',
    definitionChecksum: 'f2b973ef75f9995554ccb4ee5a6e2d030b15f00c9adc740b231a5471e6c51ab4',
  },
  {
    unitId: 'production-composition-104',
    factId: 'authority.control-change-requests',
    definitionChecksum: '011922ae24cf791694c0cbfb5ff3cf29e163d61a2bc7d741a3142940817d381c',
  },
  {
    unitId: 'production-composition-105',
    factId: 'identity.non-human-principals',
    definitionChecksum: 'cdba1e326a2e4852c5049af1f0a999e7fc58995f280e6fa8c12b9533ff0ab9e8',
  },
  {
    unitId: 'production-composition-106',
    factId: 'authority.agent-card-approvals',
    definitionChecksum: '704c2463882b2c906c26819d31acbfaaa9955df477a486e675682b3709258477',
  },
  {
    unitId: 'production-composition-107',
    factId: 'authority.emergency-restrictions',
    definitionChecksum: '81e1cc70fba3f79e36c133b5efe0b813e80eba791ff4e24b4e4019f689d4f642',
  },
  {
    unitId: 'production-composition-108',
    factId: 'authority.control-change-requests',
    definitionChecksum: 'c2a279b580a3f8f48f37319a3e19bf62e3a61ce4eb0fad4e1bdd1494989f7dbe',
  },
  {
    unitId: 'production-composition-109',
    factId: 'identity.owner',
    definitionChecksum: 'c46379102b8ffe58574ffe398e71907c927c8bdd3ece1754bc9db086a535affc',
  },
  {
    unitId: 'production-composition-110',
    factId: 'identity.owner',
    definitionChecksum: 'd6257ea96ac99875363bf9d1cea2fb2de0b6393b4b7849e0746eeabeef4549e1',
  },
  {
    unitId: 'production-composition-111',
    factId: 'identity.owner',
    definitionChecksum: '71bd3b6631819208fde5c9de7ebd73d04e9440aa5599ffdcba09724b64139565',
  },
  {
    unitId: 'production-composition-112',
    factId: 'identity.owner',
    definitionChecksum: '1216aceee98fa4979d6a03666136533bf793d1f196d9a0701bcc265ba47795a0',
  },
  {
    unitId: 'production-composition-113',
    factId: 'identity.owner',
    definitionChecksum: 'fcd733ef93a318d556c6305abdaa5009680ce5248651481d899519767e2e9d95',
  },
  {
    unitId: 'production-composition-114',
    factId: 'identity.owner',
    definitionChecksum: 'f2c6aea4f20995914d54a7399ff999ad583a97d8d7091872c55760b33edc7848',
  },
  {
    unitId: 'production-composition-115',
    factId: 'identity.owner',
    definitionChecksum: '4023f3f491f9455d6168410e625679ac9626f925933089897e0d474447d51ed5',
  },
  {
    unitId: 'production-composition-116',
    factId: 'identity.credential-associations',
    definitionChecksum: '0fe0f1b2dc774b67f38815cfc62908c5be7dd4a060f2736916f4e2f68c1be301',
  },
  {
    unitId: 'production-composition-117',
    factId: 'identity.credential-associations',
    definitionChecksum: '436c79b62e7abcb8d8ecba0c56d1ebef804187c7f8903b28a6dbd0f7d461b88e',
  },
  {
    unitId: 'production-composition-118',
    factId: 'identity.credential-associations',
    definitionChecksum: '412ed0e3964651dce3ba4fa94bd3846714819b71d3881974c04d8b60e03dbcb1',
  },
  {
    unitId: 'production-composition-119',
    factId: 'identity.credential-associations',
    definitionChecksum: '4b2ab796fa936488ee5584acfeb6668d37e4a4f3e0e85a3319c0d4c5ede5e4b6',
  },
  {
    unitId: 'production-composition-120',
    factId: 'identity.credential-associations',
    definitionChecksum: 'f62646cfbce809b2354b91c175c346f2b603926d446a990945c694f2eff5c5bc',
  },
  {
    unitId: 'production-composition-121',
    factId: 'identity.credential-associations',
    definitionChecksum: '80bf2c19a387f0484a5fbd64c3a765c524e651762a562468c4c1f695fdd209fa',
  },
  {
    unitId: 'production-composition-122',
    factId: 'identity.owner-association-offers',
    definitionChecksum: '55ae3e89643dd81c8bb573c2a0deb7d0ad13f7d5019b1387f61602b6112bf79a',
  },
  {
    unitId: 'production-composition-123',
    factId: 'identity.owner-association-offers',
    definitionChecksum: '126bebb25dae278b3e663e1131bc0f69a77797a62ef9499b0a5386379c4af530',
  },
  {
    unitId: 'production-composition-124',
    factId: 'identity.owner-association-offers',
    definitionChecksum: '84360c3428181fe6f6fadc27b21bc8d03d5de98f528a183a0490d2314f4d9836',
  },
  {
    unitId: 'production-composition-125',
    factId: 'identity.owner-association-offers',
    definitionChecksum: '6c4ccb8b96841784340b58c665028f1378c56fe60d70a2d3bf71b71a184a83ec',
  },
  {
    unitId: 'production-composition-126',
    factId: 'identity.owner-association-offers',
    definitionChecksum: '1c30d1df44212d0b7811669d3f3863f7e9a7c2c8419fbe50b05e08690aec2e4d',
  },
  {
    unitId: 'production-composition-127',
    factId: 'identity.owner-association-offers',
    definitionChecksum: '84d4ca094673f4c6b6402d865c2ecaddf80a2d80cd0e3eb38b47e71a2daa0320',
  },
  {
    unitId: 'production-composition-128',
    factId: 'identity.owner-association-offers',
    definitionChecksum: 'f74f3e57a69f89a0564e7695837b282dec06e9c54c8243b9073dcda845b3425c',
  },
  {
    unitId: 'production-composition-129',
    factId: 'authority.proposal-assignments',
    definitionChecksum: '56931a0883b777cb8a5e8ad64ce2d68ac7bbdd5e0334dc0de10c3c6617492e84',
  },
  {
    unitId: 'production-composition-130',
    factId: 'authority.proposal-assignments',
    definitionChecksum: '809aaedef195a768d069154a06bbf2d21bd2cedb85a1810d20293ca9d871cee7',
  },
  {
    unitId: 'production-composition-131',
    factId: 'authority.proposal-decisions',
    definitionChecksum: '5bfaa1bf819490ae243f852aaa7b5ff5a03c8e2c1d7422fae942fbc13fbab2c6',
  },
  {
    unitId: 'production-composition-132',
    factId: 'authority.proposal-decisions',
    definitionChecksum: '50eca73018093707db0812ba1f5f55fd0c21f18439323e074cfd1e2a48a32959',
  },
  {
    unitId: 'production-composition-133',
    factId: 'authority.proposal-card-decisions',
    definitionChecksum: '9ee5ced0ec9c73adb255024cda29fabf76e93f28d1f634bf5d4f1ee9b9312fa3',
  },
  {
    unitId: 'production-composition-134',
    factId: 'authority.proposal-card-decisions',
    definitionChecksum: '0a7de080c7571946f7f2e2cf9cbe0b12a2ccb9e0f09efa07156d3e829640085e',
  },
  {
    unitId: 'production-composition-135',
    factId: 'identity.owner-confirmations',
    definitionChecksum: '035da0168de5e62c11b97aa68407bb0134a16f9fd00d4c8e51dfc555483c927e',
  },
  {
    unitId: 'production-composition-136',
    factId: 'identity.owner-confirmations',
    definitionChecksum: '1382e96342b08e1e0ddcc8c6ec8b1e1ac9b1c3f94952f74fce76d26c5b26fd94',
  },
  {
    unitId: 'production-composition-137',
    factId: 'identity.owner-confirmations',
    definitionChecksum: '909d52d9465eef5c74dc6fbe74953a34eabba90a3e8750d7c3884f9c293ef13e',
  },
  {
    unitId: 'production-composition-138',
    factId: 'identity.owner-confirmations',
    definitionChecksum: 'abda0a9923bb3906d23d5c574802cc92cddf9f192aeb696cc909fbb5912bda3b',
  },
  {
    unitId: 'production-composition-139',
    factId: 'identity.owner-confirmations',
    definitionChecksum: '92590907f0da3ea1b9c9dfc356581814c1bc8e54904e729e2a095edaa95b9c75',
  },
  {
    unitId: 'production-composition-140',
    factId: 'identity.owner-confirmations',
    definitionChecksum: 'f1c03bdd821c2bc6a10aecfce8fdb31b85ccca52ccf01fb055e9ebcd0025006f',
  },
  {
    unitId: 'production-composition-141',
    factId: 'authority.approval-settings',
    definitionChecksum: '831e93a2f0fc76805608734045c0ecbdd26958c991fef0241341192738b4e83f',
  },
  {
    unitId: 'production-composition-142',
    factId: 'authority.card-approval-cap',
    definitionChecksum: '5f785fd93ca9183c396085cdbf6b95d03c54daba0129c1913acff4d9b527b9c8',
  },
  {
    unitId: 'production-composition-143',
    factId: 'authority.agent-card-approvals',
    definitionChecksum: '0465df0afe0f055b0e065c84ba9aab384afeaf4fa4a98a07c4536a05c401c67a',
  },
  {
    unitId: 'production-composition-144',
    factId: 'authority.emergency-grants',
    definitionChecksum: '982bb473de6484d47a669769ecb7ccc93ca5a8c2a234130d76b4b03581215093',
  },
  {
    unitId: 'production-composition-145',
    factId: 'actions.restart-hold',
    definitionChecksum: '23ddd6d152634f7f76b79cec74eb8cb3ca073e53ebd5c246f0bc4d85e25ecba2',
  },
  {
    unitId: 'production-composition-146',
    factId: 'identity.owner-confirmations',
    definitionChecksum: 'd288e9af77cf20c9d007a35b113af18a0d56079f7fc4d710a11d862dcad09641',
  },
  {
    unitId: 'production-composition-147',
    factId: 'identity.owner-confirmations',
    definitionChecksum: '4a6828c2a73c4165cf47182812a089000267d3c66375d11bccc4ddcf28221836',
  },
  {
    unitId: 'production-composition-148',
    factId: 'identity.owner-confirmations',
    definitionChecksum: '0afea28b133596289b2de739c5b725b68ac607b3f6562b651abd83d9c8580cc3',
  },
  {
    unitId: 'production-composition-149',
    factId: 'identity.owner-confirmations',
    definitionChecksum: '40898f36fdf73f8dc667c5a8c6d389efe46e4fb0a8b4ba47613ddcc5797da775',
  },
];
