import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'coverage/', 'e2e-output/', 'crm/data/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-control-regex': 'off', // validate-lead strips control characters on purpose
    },
  },
  {
    // Google Apps Script: global functions called by triggers, and Google service globals.
    files: ['apps-script/**/*.gs'],
    languageOptions: {
      sourceType: 'script',
      globals: {
        SpreadsheetApp: 'readonly',
        PropertiesService: 'readonly',
        UrlFetchApp: 'readonly',
        LockService: 'readonly',
        ScriptApp: 'readonly',
        console: 'readonly',
      },
    },
    rules: { 'no-unused-vars': 'off' },
  },
  prettier,
];
