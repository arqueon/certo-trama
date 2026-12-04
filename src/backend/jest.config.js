/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/jest.setup.js'],
  testMatch: ['**/__tests__/**/*.test.ts', '**/__tests__/**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/', '/build/'],
  // jose and @digitalbazaar/vc-bitstring-status-list (plus its ESM-only
  // dependencies @digitalbazaar/* and base64url-universal) ship ESM-only;
  // Jest's module system can't load raw `export` syntax from node_modules
  // by default, so let babel-jest transpile these.
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
    '^.+\\.jsx?$': 'babel-jest',
  },
  // cborg (used by ecdsa-sd-2023) only declares an "import" export condition,
  // which Jest's CommonJS resolver does not use.
  moduleNameMapper: { '^cborg$': '<rootDir>/node_modules/cborg/cborg.js' },
  transformIgnorePatterns: ['node_modules/(?!(jose|@digitalcredentials|@digitalbazaar|@interop|base64url-universal|base58-universal|klona|cborg|jsonld-document-loader|did-context|credentials-context|ed25519-signature-2020-context|x25519-key-agreement-2020-context|@scure/base)/)'],
}
