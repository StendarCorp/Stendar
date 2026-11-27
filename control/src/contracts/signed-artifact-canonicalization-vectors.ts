export interface SignedArtifactCanonicalizationVector {
  readonly name: string;
  readonly payload: unknown;
  readonly canonicalJson: string;
  readonly sha256: string;
}

export const SIGNED_ARTIFACT_V1_CANONICAL_VECTORS: readonly SignedArtifactCanonicalizationVector[] =
  [
    {
      name: 'object key sort',
      payload: { b: 1, a: 2, c: 3 },
      canonicalJson: '{"a":2,"b":1,"c":3}',
      sha256: 'e145110e712e3ed0a6b233551b27a90aa39b4c93ed67e111ba2002d16e5ed1fa',
    },
    {
      name: 'undefined object value dropped',
      payload: { a: undefined, b: 1, c: null },
      canonicalJson: '{"b":1,"c":null}',
      sha256: '2511570c466099007b1e183ba15c66f6f272b339013e6f37be7d983486da5637',
    },
    {
      name: 'undefined array element becomes null and nested keys sort',
      payload: { z: [3, undefined, 1], a: { d: 4, c: 5 } },
      canonicalJson: '{"a":{"c":5,"d":4},"z":[3,null,1]}',
      sha256: '31b3daf47d79fa157a3bb5a3fce05a9c37743f638bc26854ad64f3618c399ca0',
    },
    {
      name: 'unicode key code-unit sort',
      payload: { ['\u00e9']: 1, z: 2, A: 3, a: 4 },
      canonicalJson: '{"A":3,"a":4,"z":2,"\u00e9":1}',
      sha256: '5bed303ab65d461fdba6f1f905b2433b6462f29fc129d54498f86ba1aae07df4',
    },
    {
      name: 'array of objects each sorted',
      payload: [
        { b: 1, a: 2 },
        { d: 4, c: 3 },
      ],
      canonicalJson: '[{"a":2,"b":1},{"c":3,"d":4}]',
      sha256: '86f00429c433411c4088befdf9b81215d2ec6c8c1eba23bb9ac7b531c10aa565',
    },
    {
      name: 'deep undefined drop, null and zero kept',
      payload: { nested: { deep: { x: undefined, y: null, z: 0 } } },
      canonicalJson: '{"nested":{"deep":{"y":null,"z":0}}}',
      sha256: 'eae46627c1afa217f055fe69fd6c35c85f5779762f2fca652dfb372d6da9e5a8',
    },
    {
      name: 'primitive string',
      payload: 'plain string',
      canonicalJson: '"plain string"',
      sha256: '100e95befce5c34a8927f2359d07d340222625dd67a32ea9c96031c7f9b5f74a',
    },
    {
      name: 'primitive number',
      payload: 42,
      canonicalJson: '42',
      sha256: '73475cb40a568e8da8a045ced110137e159f890ac4da883b6b17dc651b3a8049',
    },
    {
      name: 'primitive boolean',
      payload: true,
      canonicalJson: 'true',
      sha256: 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
    },
    {
      name: 'primitive null',
      payload: null,
      canonicalJson: 'null',
      sha256: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
    },
    {
      name: 'unicode value and empty containers',
      payload: { unicode: 'caf\u00e9 \u00e9 \ud83d\ude00', empty: {}, emptyArr: [] },
      canonicalJson: '{"empty":{},"emptyArr":[],"unicode":"caf\u00e9 \u00e9 \ud83d\ude00"}',
      sha256: '9c2a69a015f31d0eb200690cb0cc6d05322e988c3c40005298ea3f5646067c24',
    },
    {
      name: 'punctuation key code-unit sort',
      payload: { 'key with spaces': 1, 'key-with-dashes': 2, key_with_underscores: 3 },
      canonicalJson: '{"key with spaces":1,"key-with-dashes":2,"key_with_underscores":3}',
      sha256: 'bc0b1cd4ae8c7c54f09de9f88217781df2eac47910f058f7538c5db556ae5357',
    },
    {
      name: 'number edge values',
      payload: { float: 1.5, int: 2, neg: -3, zero: 0 },
      canonicalJson: '{"float":1.5,"int":2,"neg":-3,"zero":0}',
      sha256: '9c82d6ade85b3c27db3a8ef6abf869827787cb57b9a0020259c0eaf419112d84',
    },
    {
      name: 'integer-like keys follow ECMAScript numeric order before string keys',
      payload: { '10': 1, '2': 2, b: 3, a: 4 },
      canonicalJson: '{"2":2,"10":1,"a":4,"b":3}',
      sha256: '7543b7a213cf287c79e4849e5a311ab968c64743d90c3300c6269f9c9875265b',
    },
    {
      name: 'negative zero, large exponent, and max safe integer numbers',
      payload: { negZero: -0, exp: 1e21, maxSafe: 9007199254740991 },
      canonicalJson: '{"exp":1e+21,"maxSafe":9007199254740991,"negZero":0}',
      sha256: '89dd7928d7f08ddb26f57c5e41f073186098eb038cf139da0a6a541bc7712620',
    },
    {
      name: 'lone surrogate escaped well-formed and valid surrogate pair preserved',
      payload: { lone: '\uD83D', pair: '\uD83D\uDE00' },
      canonicalJson: '{"lone":"\\ud83d","pair":"\ud83d\ude00"}',
      sha256: '43e2a26acb97a0881ffa8febb95aca4c83da9310d6fd76e8fd7ab9c48d39ceaa',
    },
  ];
