module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testTimeout: 30000,
  moduleNameMapper: { '^@pontera/shared$': '<rootDir>/../../packages/shared/src/index.ts' },
  globalSetup: '<rootDir>/test/global-setup.ts',
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      tsconfig: {
        module: 'commonjs', moduleResolution: 'node', ignoreDeprecations: '6.0', esModuleInterop: true,
        resolveJsonModule: true, strict: true, target: 'ES2022', experimentalDecorators: true,
        emitDecoratorMetadata: true, types: ['node', 'jest'], skipLibCheck: true,
      },
    }],
  },
};
