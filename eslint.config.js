import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import prettierConfig from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', '.tools/'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
  // Core modules must never depend on React, UI, or app layers.
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react-dom', 'react/*', 'react-dom/*'],
              message: 'src/core modules must not import React.',
            },
            {
              group: [
                '**/ui/**',
                '**/app/**',
                '../ui/**',
                '../app/**',
                '../../ui/**',
                '../../app/**',
              ],
              message: 'src/core modules must not import from src/ui or src/app.',
            },
          ],
        },
      ],
    },
  },
  // Timing engine is 100% pure TypeScript with zero browser globals or I/O module imports.
  {
    files: ['src/core/timing/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react-dom', 'react/*', 'react-dom/*'],
              message: 'src/core/timing must not import React.',
            },
            {
              group: [
                '**/ui/**',
                '**/app/**',
                '../ui/**',
                '../app/**',
                '../../ui/**',
                '../../app/**',
              ],
              message: 'src/core/timing must not import from src/ui or src/app.',
            },
            {
              group: [
                '**/core/midi/**',
                '**/core/clock/**',
                '**/core/storage/**',
                '../midi/**',
                '../clock/**',
                '../storage/**',
              ],
              message: 'src/core/timing must not depend on midi, clock, or storage I/O modules.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        'window',
        'document',
        'navigator',
        'AudioContext',
        'indexedDB',
        'localStorage',
      ],
    },
  },
  // Notation core is 100% pure TypeScript matching src/core/timing purity rules
  // (types only from src/core/clock, zero midi/storage/browser globals).
  {
    files: ['src/core/notation/**/*.ts'],
    rules: {
      'no-restricted-imports': 'off',
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react-dom', 'react/*', 'react-dom/*'],
              message: 'src/core/notation must not import React.',
            },
            {
              group: [
                '**/ui/**',
                '**/app/**',
                '../ui/**',
                '../app/**',
                '../../ui/**',
                '../../app/**',
              ],
              message: 'src/core/notation must not import from src/ui or src/app.',
            },
            {
              group: [
                '**/core/midi',
                '**/core/midi/**',
                '../midi',
                '../midi/**',
                '**/core/storage',
                '**/core/storage/**',
                '../storage',
                '../storage/**',
              ],
              message: 'src/core/notation must not depend on midi or storage I/O modules.',
            },
            {
              group: ['**/core/clock', '**/core/clock/**', '../clock', '../clock/**'],
              allowTypeImports: true,
              message:
                'src/core/notation may only import types (e.g., TimeSignature) from src/core/clock.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        'window',
        'document',
        'navigator',
        'AudioContext',
        'indexedDB',
        'localStorage',
      ],
    },
  },
  // Kit profile layer must stay decoupled from clock, timing, and storage.
  {
    files: ['src/core/kit/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react-dom', 'react/*', 'react-dom/*'],
              message: 'src/core/kit must not import React.',
            },
            {
              group: [
                '**/ui/**',
                '**/app/**',
                '../ui/**',
                '../app/**',
                '../../ui/**',
                '../../app/**',
              ],
              message: 'src/core/kit must not import from src/ui or src/app.',
            },
            {
              group: [
                '**/core/clock/**',
                '**/core/timing/**',
                '**/core/storage/**',
                '../clock/**',
                '../timing/**',
                '../storage/**',
              ],
              message: 'src/core/kit must not depend on clock, timing, or storage modules.',
            },
          ],
        },
      ],
    },
  },
  // UI components must consume src/app hooks/controllers rather than concrete I/O adapters.
  {
    files: ['src/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/core/midi/webMidiTransport*',
                '**/core/storage/indexedDb*',
                '**/core/clock/webAudioClock*',
                '**/core/clock/midiClock*',
                '**/core/audio/drumSynth*',
              ],
              message:
                'src/ui must not import concrete I/O adapters directly; go through src/app/ hooks and public type exports.',
            },
          ],
        },
      ],
    },
  },
  prettierConfig,
);
