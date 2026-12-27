module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      tsconfig: { module: 'commonjs', esModuleInterop: true, resolveJsonModule: true, strict: true, target: 'ES2022', ignoreDeprecations: '6.0', moduleResolution: 'node', types: ['node', 'jest'] },
    }],
  },
};
