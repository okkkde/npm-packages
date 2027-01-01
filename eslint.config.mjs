import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = dirname(fileURLToPath(import.meta.url));

const forbiddenDirectivePattern =
  /^\s*(?:eslint-disable(?:-next-line|-line)?|eslint-enable|@ts-ignore|@ts-expect-error|@ts-nocheck)\b/;

const forbiddenCommentsPlugin = {
  rules: {
    'no-forbidden-comments': {
      meta: {
        type: 'problem',
        docs: {
          description: '禁止使用 lint 关闭注释与 TypeScript 抑制注释',
        },
        schema: [],
        messages: {
          forbidden: '禁止使用注释指令 "{{directive}}" 绕过类型或 ESLint 检查。',
        },
      },
      create(context) {
        return {
          Program() {
            const comments = context.sourceCode.getAllComments();
            for (const comment of comments) {
              const lines = comment.value.split(/\r?\n/);
              for (const rawLine of lines) {
                const cleaned = rawLine.replace(/^\s*\*+/, '');
                const match = forbiddenDirectivePattern.exec(cleaned);
                if (match) {
                  context.report({
                    loc: comment.loc,
                    messageId: 'forbidden',
                    data: { directive: match[0].trim() },
                  });
                }
              }
            }
          },
        };
      },
    },
  },
};

const strictTypeScriptRules = {
  '@typescript-eslint/no-explicit-any': ['error', { fixToUnknown: false, ignoreRestArgs: false }],
  '@typescript-eslint/no-non-null-assertion': 'error',
  '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
  '@typescript-eslint/no-non-null-asserted-nullish-coalescing': 'error',
  '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
  '@typescript-eslint/ban-ts-comment': [
    'error',
    {
      'ts-ignore': true,
      'ts-expect-error': true,
      'ts-nocheck': true,
      'ts-check': false,
      minimumDescriptionLength: 0,
    },
  ],
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-call': 'error',
  '@typescript-eslint/no-unsafe-member-access': 'error',
  '@typescript-eslint/no-unsafe-return': 'error',
  '@typescript-eslint/no-unsafe-argument': 'error',
  '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
  'no-restricted-syntax': [
    'error',
    {
      selector: 'TSAsExpression',
      message: '禁止使用 as 或 as const 类型断言；请改用类型守卫、判别联合、泛型或 satisfies。',
    },
    {
      selector: 'TSTypeAssertion',
      message: '禁止使用 <Type>value 角括号类型断言；请改用类型守卫或显式类型设计。',
    },
    {
      selector: 'PropertyDefinition[definite=true]',
      message: '禁止使用字段确定赋值断言 field!: Type；请改用正确初始化或可选类型。',
    },
    {
      selector: 'VariableDeclarator[definite=true]',
      message: '禁止使用变量确定赋值断言 let x!: Type；请改用显式初始化或空值分支。',
    },
  ],
};

function createTypeScriptConfig(name, files, ignores, projectPath, extraGlobals) {
  return {
    name,
    files,
    ignores,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: projectPath,
        tsconfigRootDir: rootDir,
      },
      globals: extraGlobals,
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      local: forbiddenCommentsPlugin,
    },
    rules: {
      ...strictTypeScriptRules,
      'local/no-forbidden-comments': 'error',
    },
  };
}

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.build-tmp/**',
      '**/coverage/**',
      '**/test-results/**',
      '**/playwright-report/**',
      'openspec/**',
    ],
  },
  {
    linterOptions: {
      noInlineConfig: true,
    },
  },
  {
    name: 'js-scripts-and-configs',
    files: [
      'eslint.config.mjs',
      'scripts/**/*.{js,mjs,cjs}',
      'packages/use-server-time/**/*.{js,mjs,cjs}',
      'tests/use-server-time/**/*.{js,mjs,cjs}',
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    plugins: {
      local: forbiddenCommentsPlugin,
    },
    rules: {
      'local/no-forbidden-comments': 'error',
    },
  },
  createTypeScriptConfig(
    'ts-core',
    ['packages/use-server-time/src/core/**/*.{ts,tsx,mts,cts}'],
    [],
    './packages/use-server-time/tsconfig.core.json',
    {},
  ),
  createTypeScriptConfig(
    'ts-miniprogram',
    ['packages/use-server-time/src/miniprogram/**/*.{ts,tsx,mts,cts}'],
    [],
    './packages/use-server-time/tsconfig.miniprogram.json',
    {},
  ),
  createTypeScriptConfig(
    'ts-web',
    ['packages/use-server-time/src/**/*.{ts,tsx,mts,cts}'],
    ['packages/use-server-time/src/core/**/*', 'packages/use-server-time/src/miniprogram/**/*'],
    './packages/use-server-time/tsconfig.web.json',
    { ...globals.browser },
  ),
  createTypeScriptConfig(
    'ts-tests-and-root-config',
    ['tests/use-server-time/**/*.{ts,tsx,mts,cts}', 'vitest.config.mts'],
    [],
    './tests/use-server-time/tsconfig.json',
    { ...globals.node, ...globals.browser },
  ),
  eslintConfigPrettier,
];
