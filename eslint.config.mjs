import antfu from '@antfu/eslint-config'

export default antfu(
  {
    rules: {
      'node/prefer-global/process': ['error', 'always'],
      'pnpm/yaml-enforce-settings': 'off',
    },
  },
  {
    files: ['src/index.ts'],
    rules: { 'no-console': 'off' },
  },
)
