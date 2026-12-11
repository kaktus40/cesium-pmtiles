import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
// Official Vitest ESLint plugin (namespace `vitest/`). Replaces the
// unmaintained `eslint-plugin-vitest`, whose last release caps its
// peer range at eslint ^8||^9 and so blocks the eslint 10 upgrade.
// Pinned to ~1.5.x: @vitest/eslint-plugin >= 1.6 requires
// typescript >= 6 as a peer, while this repo stays on typescript 5.x;
// 1.5.x accepts eslint >= 8.57 (incl. 10) and typescript >= 5.
import eslintPluginVitest from '@vitest/eslint-plugin';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    files: ['**/*.{ts,mjs,js}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    // Type-checked rules for TypeScript source files only
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/strict-boolean-expressions': 'off',
      '@typescript-eslint/await-thenable': 'warn',
      '@typescript-eslint/no-floating-promises': 'warn',
    },
  },
  {
    // Vitest test files — relax strictness for mocks/fakes
    files: ['tests/**/*.ts'],
    plugins: {
      vitest: eslintPluginVitest,
    },
    rules: {
      'vitest/no-focused-tests': 'error',
      'vitest/expect-expect': ['error', { assertFunctionNames: ['expect'] }],
      '@typescript-eslint/no-explicit-any': 'warn',
      // Mirror the src rule: a leading underscore marks intentionally
      // unused mock parameters (e.g. `vi.fn(async (_url, _fetcher) => …)`).
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // `coverage/` holds generated v8 HTML reports — never lint them.
    ignores: ['dist/', 'node_modules/', 'coverage/', 'eslint.config.mjs'],
  },
);
