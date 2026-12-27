// Jest stub for asset imports (see moduleNameMapper). It must stay CommonJS:
// Jest does not transform this file. The ReactComponent member covers the
// `import { ReactComponent as X } from '*.svg'` pattern used by the logo
// components; a test that needs real SVG internals should jest.mock the file.
module.exports = {
  __esModule: true,
  default: 'test-file-stub',
  ReactComponent: () => null,
};
