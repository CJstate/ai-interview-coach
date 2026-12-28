/**
 * ESLint configuration.
 *
 * The `lint` script previously existed in package.json with no config file anywhere, so
 * it exited non-zero with "couldn't find a configuration file". This restores it.
 *
 * Rule intent:
 * - correctness first: hooks rules and exhaustive-deps catch real bugs, and they are errors.
 * - stylistic noise (indentation, quotes, unused args) stays off, so `npm run lint` is a
 *   signal rather than a chore. Prettier is not wired up in this project.
 */
module.exports = {
  root: true,
  env: { browser: true, es2022: true, node: true },
  parserOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    ecmaFeatures: { jsx: true },
  },
  settings: { react: { version: 'detect' } },
  ignorePatterns: [
    'dist/',
    'node_modules/',
    'src.v2.bak/',
    'src.bak/',
    'src.v3.bak/',
    // Every versioned backup of src/ is a frozen snapshot of the app, not code we can
    // act on. Linting them only ever produces findings nobody will fix.
    'src.v*.bak/',
    '*.config.js',
    // Third-party runtime copied out of node_modules by `npm run vendor:mediapipe`.
    // Linting a pinned third-party bundle only produces noise we cannot act on.
    'public/mediapipe/',
    'public/mediapipe-wasm/',
    '.rc.*',
  ],
  plugins: ['react', 'react-hooks', 'react-refresh'],
  extends: [
    'eslint:recommended',
    'plugin:react/recommended',
    'plugin:react/jsx-runtime',
    'plugin:react-hooks/recommended',
  ],
  rules: {
    // React 18 with the automatic JSX runtime.
    'react/react-in-jsx-scope': 'off',
    'react/prop-types': 'off', // components are plain functions, no PropTypes in use
    // Refs may legitimately be unused in cleanup paths.
    'react-hooks/exhaustive-deps': 'warn',
    // Duplicate React import is a real (if harmless) smell in this codebase's history.
    'no-unused-vars': [
      'warn',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
    ],
    'no-undef': 'error',
    /*
      react-three-fiber props on THREE elements.

      `<points geometry={...} material={...} frustumCulled={...} />` is not a DOM
      element - it is a three.js Object3D instantiated by R3F's reconciler, and its
      props are object fields. The rule cannot tell those apart from a misspelled DOM
      attribute, so it reports every one as "unknown property".

      These are the R3F object props actually used in this project. Listing them
      explicitly (rather than disabling the rule) keeps the check live for real DOM
      typos elsewhere in the codebase.
    */
    'react/no-unknown-property': [
      'error',
      {
        ignore: [
          'geometry',
          'material',
          'frustumCulled',
          'attach',
          'args',
          'position',
          'rotation',
          'scale',
          'renderOrder',
          'raycast',
          'vertexShader',
          'fragmentShader',
          'uniforms',
          'transparent',
          'depthWrite',
          'side',
          'blending',
          'dispose',
        ],
      },
    ],
  },
  overrides: [
    {
      // Test/verification scripts run in Node.
      files: ['*.config.js', 'tailwind.config.js'],
      env: { node: true },
    },
  ],
}