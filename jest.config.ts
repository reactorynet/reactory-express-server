
import type { 
  JestConfigWithTsJest, 
  TsJestTransformerOptions 
} from 'ts-jest'

// This config is the unit pass. Suites that need live infrastructure are listed
// in test/integrationSuites.js, ignored below, and run by
// jest.integration.config.ts (`yarn test:integration`) instead.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const integrationSuites = require('./test/integrationSuites');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { existsSync } = require('fs');

// src/modules/index.ts imports the generated module index statically (Bun
// needs it in the static import graph). The index is written at server
// startup, so a fresh checkout or CI has none; resolve it to an empty list.
const generatedModuleIndexMapper: Record<string, string> =
  existsSync(`${__dirname}/src/modules/__index.ts`)
    ? {}
    : { '^\\./__index$': '<rootDir>/test/setup/emptyModuleIndex.ts' };

export default async (): Promise<JestConfigWithTsJest> => {

  const transformerOptions: TsJestTransformerOptions = {
     diagnostics: false,
     isolatedModules: true,
     babelConfig: {
       presets: [
         ['@babel/react', { modules: false }],
         ['@babel/preset-env', {
           modules: false,
           useBuiltIns: "usage",
           corejs: '3',
           targets: {
             node: 'current',
           },
         }],
         ['@babel/preset-typescript',
           {
             isTSX: true,
             allowNamespaces: true,
             allExtensions: true,
           }
         ],
         [
           '@babel/preset-flow',
         ]
       ],
       plugins: [

         /**
          * used to resolve modules
          */
         ['module-resolver', {
           root: './src',
           alias: {
             '@reactory/server-core': './src',
             '@reactory/server-modules': './src/modules'
           }
         }],

         ['@babel/plugin-transform-typescript', {
           isTSX: true,
           allowNamespaces: true,
           allExtensions: true,
         }],
         ['@babel/plugin-proposal-decorators', { legacy: true }],
         ['@babel/plugin-proposal-class-properties', { loose: true }],

         // stage 0
         '@babel/plugin-proposal-function-bind',
         '@babel/plugin-proposal-export-default-from',
         '@babel/plugin-proposal-json-strings',

         // Stage 2
         '@babel/plugin-proposal-function-sent',
         '@babel/plugin-proposal-export-namespace-from',
         '@babel/plugin-proposal-numeric-separator',
         '@babel/plugin-proposal-throw-expressions',

         // Stage 3
         '@babel/plugin-transform-classes',
         '@babel/plugin-syntax-dynamic-import',
         '@babel/plugin-syntax-import-meta',
         '@babel/plugin-transform-object-set-prototype-of-to-assign',
         '@babel/plugin-transform-arrow-functions',
         '@babel/plugin-transform-flow-strip-types'

       ],
       ignore: ['node_modules/**/*'],
       include: ['src/**/*', 'node_modules/@reactorynet/reactory-core/**/*']
     },     
  };

  const config: JestConfigWithTsJest = {
    verbose: true,
    preset: 'ts-jest',
    roots: ['src', 'test'],
    displayName: 'reactory-server',
    modulePaths: ['<rootDir>/src'],
    testEnvironment: 'node',
    detectOpenHandles: true,
    transform: {
      '^.+\\.[jt]sx?$': [
        'ts-jest', transformerOptions,
      ],
    },   
    moduleNameMapper: {
      '^@reactory/server-core/(.*)$': '<rootDir>/src/$1',
      '^@reactory/server-modules/(.*)$': '<rootDir>/src/modules/$1',
      '^test/(.*)$': '<rootDir>/test/$1',
      ...generatedModuleIndexMapper,
    },
    // Jest's default testMatch collects everything under __tests__/, including
    // files that are not test suites. `support/` holds shared fixtures and
    // `manual/` holds scripts meant to be run by hand, so both are excluded —
    // otherwise they are reported as suites that "must contain at least one
    // test". `testUtils.ts` is the same thing at file granularity: shared mock
    // builders that several suites import.
    testPathIgnorePatterns: [
      '/node_modules/',
      '/__tests__/support/',
      '/__tests__/manual/',
      '/__tests__/helpers/',
      '/__tests__/testUtils\\.ts$',
      // Hand-run smoke scripts that live beside the suites (no test blocks).
      '/__tests__/smoke[^/]*\\.ts$',
      // Integration suites: they need live infrastructure and run separately
      // (jest.integration.config.ts). Categorised, not quarantined.
      ...integrationSuites.integrationIgnorePatterns(),
    ],
    setupFilesAfterEnv: ['<rootDir>/test/setup/init.ts'],
    // Coverage configuration
    collectCoverage: false, // Enable with --coverage flag
    collectCoverageFrom: [
      'src/**/*.{ts,tsx}',
      '!src/**/*.d.ts',
      '!src/**/__tests__/**',
      '!src/**/node_modules/**',
    ],
    coverageDirectory: 'coverage',
    coverageReporters: ['text', 'lcov', 'html', 'json'],
    coverageThreshold: {
      global: {
        branches: 70,
        functions: 70,
        lines: 70,
        statements: 70,
      },
      // Authentication module specific thresholds
      './src/authentication/**/*.ts': {
        branches: 80,
        functions: 80,
        lines: 80,
        statements: 80,
      },
    },
  };

  return config;
};
