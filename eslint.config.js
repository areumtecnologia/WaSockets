module.exports = [
  {
    ignores: [
      'lib/VoIP/assets/**',
      'lib/WAM/constants.js'
    ]
  },
  {
    files: ['lib/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs'
    },
    plugins: {
      '@typescript-eslint': {
        rules: {
          'no-explicit-any': {
            create() {
              return {};
            }
          }
        }
      }
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'off'
    },
    rules: {
      'no-const-assign': 'error',
      'no-dupe-args': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-negation': 'error',
      'valid-typeof': 'error'
    }
  }
];
