import globals from 'globals';

export default [
  { ignores: ['node_modules/**', 'test/fixtures/**'] },
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-undef': 'error',
      eqeqeq: ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'warn',
    },
  },
  {
    files: ['public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, state: 'writable', api: 'readonly', esc: 'readonly', fmtBytes: 'readonly', app: 'readonly', renderToolsUi: 'readonly', renderAccountUi: 'readonly', passkeyLogin: 'readonly', passkeyRegister: 'readonly', renderFeaturesUi: 'readonly', say: 'readonly', toast: 'readonly', ask: 'readonly', askText: 'readonly', setupTabs: 'readonly', t: 'readonly' } },
    rules: { 'no-unused-vars': 'off' },
  },
];
