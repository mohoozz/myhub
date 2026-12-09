import tsParser from '@typescript-eslint/parser'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import reactHooks from 'eslint-plugin-react-hooks'

const NODE_BUILTINS = [
  'fs',
  'fs/promises',
  'path',
  'os',
  'child_process',
  'net',
  'http',
  'https',
  'crypto',
  'stream',
  'util',
  'zlib',
  'module',
  'worker_threads'
]

export default [
  {
    ignores: ['out/**', 'node_modules/**', 'dist/**', 'release/**', 'prototype/**', 'resources/**', 'coverage/**']
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } }
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      'react-hooks': reactHooks
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  },
  {
    // 分层铁律：renderer 不得引入 Node 模块 / electron 主进程能力
    files: ['src/renderer/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...NODE_BUILTINS.map((name) => ({ name, message: 'renderer 只能通过 window.myhub 访问主进程能力' })),
            { name: 'electron', message: 'renderer 不得直接使用 electron' },
            { name: 'react-dom/server', message: 'renderer 不使用 SSR' }
          ],
          patterns: [
            { group: ['node:*', '@main/*'], message: 'renderer 不得引入 Node 模块或主进程代码' }
          ]
        }
      ]
    }
  },
  {
    // 分层铁律：main 不得引入 React / DOM
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'react', message: 'main 进程不得引入 React' },
            { name: 'react-dom', message: 'main 进程不得引入 React' },
            { name: '@renderer/*', message: 'main 不得引入渲染层代码' }
          ],
          patterns: [{ group: ['@renderer/*'], message: 'main 不得引入渲染层代码' }]
        }
      ]
    }
  }
]
